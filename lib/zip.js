// Minimal zero-dependency ZIP32 reader/writer (Node built-ins only).
// Uses standard PKZIP local headers, central directory and deflate/store methods,
// UTF-8 filenames (general purpose flag bit 11). Sufficient for portable migration archives < 4 GiB.
import fs from 'node:fs/promises';
import fsSync, { createReadStream } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const deflateRawAsync = promisify(zlib.deflateRaw);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d = new Date()) {
  const year = Math.max(1980, d.getFullYear());
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { date: date & 0xffff, time: time & 0xffff };
}

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const UTF8_FLAG = 0x0800;

export const DEFAULT_ZIP_LIMITS = {
  maxEntries: 50000,
  maxEntryBytes: 512 * 1024 * 1024, // 512 MiB per entry after inflate
  maxTotalBytes: 8 * 1024 * 1024 * 1024, // 8 GiB total inflated per archive
};

/**
 * Parse central directory and return lazy entries. Never writes to disk.
 * @param {Buffer} buf
 * @param {Partial<typeof DEFAULT_ZIP_LIMITS>} limits
 */
function readFullSync(fd, buffer, offset, length, position) {
  let done = 0;
  while (done < length) {
    const n = fsSync.readSync(fd, buffer, offset + done, length - done, position + done);
    if (!n) throw new Error('ZIP 读取文件失败（提前结束）');
    done += n;
  }
}

export function listZip(buf, limits = {}) {
  if (!Buffer.isBuffer(buf)) throw new Error('ZIP input must be a Buffer');
  const opts = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const eocd = findEocd(buf, buf.length);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const count = validateEocd(buf, eocd, buf.length, opts);
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP 中央目录越界（文件可能已损坏或被截断）');
  return parseCentralEntries(buf.subarray(cdOffset, cdOffset + cdSize), 0, buf.length, count, opts, (dest, posInFile, len) => {
    buf.copy(dest, 0, posInFile, posInFile + len);
  });
}

/**
 * Open a ZIP archive directly from disk with an fd. Entries decompress on demand
 * into a fresh Buffer and are NOT retained in memory, so multi-GB packages can be
 * inspected and imported without loading the whole archive into RAM.
 * Caller MUST call close() when done. Entry objects have the same shape as listZip().
 */
export function openZipFile(filePath, limits = {}) {
  const opts = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const fd = fsSync.openSync(filePath, 'r');
  try {
    const fileSize = fsSync.fstatSync(fd).size;
    const tailLen = Math.min(fileSize, 65557);
    if (tailLen < 22) throw new Error('不是有效的 ZIP 文件（文件过小）');
    const tail = Buffer.alloc(tailLen);
    readFullSync(fd, tail, 0, tailLen, fileSize - tailLen);
    const eocdRel = findEocd(tail, tailLen);
    const count = validateEocd(tail, eocdRel, tailLen, opts);
    const cdOffset = tail.readUInt32LE(eocdRel + 16);
    const cdSize = tail.readUInt32LE(eocdRel + 12);
    if (cdOffset + cdSize > fileSize || cdSize > 512 * 1024 * 1024) throw new Error('ZIP 中央目录越界（文件可能已损坏或被截断）');
    const cdBuf = Buffer.alloc(cdSize);
    readFullSync(fd, cdBuf, 0, cdSize, cdOffset);
    const entries = parseCentralEntries(cdBuf, cdOffset, fileSize, count, opts, (dest, posInFile, len) => {
      readFullSync(fd, dest, 0, len, posInFile);
    });
    let closed = false;
    return {
      entries,
      close() {
        if (closed) return;
        closed = true;
        try { fsSync.closeSync(fd); } catch {}
      },
    };
  } catch (err) {
    try { fsSync.closeSync(fd); } catch {}
    throw err;
  }
}

function findEocd(buf, length) {
  const minEnd = Math.max(0, length - 65557);
  for (let i = length - 22; i >= minEnd; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new Error('不是有效的 ZIP 文件（找不到中央目录结尾）');
}

function validateEocd(buf, eocd, bufLen, opts) {
  const disk = buf.readUInt16LE(eocd + 4);
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdOffset === 0xffffffff || count === 0xffff) {
    throw new Error('暂不支持多卷或 ZIP64 分卷归档');
  }
  if (count > opts.maxEntries) throw new Error(`ZIP 条目过多（${count} > ${opts.maxEntries}）`);
  return count;
}

function parseCentralEntries(cdBuf, cdFileOffset, fileSize, count, opts, readAt) {
  const entries = [];
  let p = 0;
  let totalUncomp = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cdBuf.length || cdBuf.readUInt32LE(p) !== SIG_CENTRAL) {
      throw new Error(`ZIP 中央目录第 ${n} 项损坏`);
    }
    const flags = cdBuf.readUInt16LE(p + 8);
    const method = cdBuf.readUInt16LE(p + 10);
    const crc = cdBuf.readUInt32LE(p + 16);
    const compSize = cdBuf.readUInt32LE(p + 20);
    const size = cdBuf.readUInt32LE(p + 24);
    const nameLen = cdBuf.readUInt16LE(p + 28);
    const extraLen = cdBuf.readUInt16LE(p + 30);
    const commentLen = cdBuf.readUInt16LE(p + 32);
    const localOffset = cdBuf.readUInt32LE(p + 42);
    if (p + 46 + nameLen + extraLen + commentLen > cdBuf.length) throw new Error('ZIP 目录项长度越界');
    const name = cdBuf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 1) throw new Error(`不支持加密 ZIP 条目：${name}`);
    if (method !== 0 && method !== 8) throw new Error(`不支持的 ZIP 压缩方式 ${method}（${name}）`);
    if (size > opts.maxEntryBytes) throw new Error(`ZIP 条目过大：${name}（${size} 字节）`);
    totalUncomp += size;
    if (totalUncomp > opts.maxTotalBytes) throw new Error('ZIP 解压后总大小超出安全上限');
    if (localOffset + 30 > fileSize) throw new Error(`ZIP 本地文件头损坏：${name}`);
    const localHdr = Buffer.alloc(30);
    readAt(localHdr, localOffset, 30);
    if (localHdr.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`ZIP 本地文件头损坏：${name}`);
    const localNameLen = localHdr.readUInt16LE(26);
    const localExtraLen = localHdr.readUInt16LE(28);
    const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + compSize > fileSize) throw new Error(`ZIP 数据越界：${name}`);

    entries.push({
      name,
      isDir: name.endsWith('/'),
      size,
      compressedSize: compSize,
      method,
      crc,
      read() {
        const slice = Buffer.alloc(compSize);
        readAt(slice, dataOffset, compSize);
        const out = method === 0 ? slice : zlib.inflateRawSync(slice, { maxOutputLength: Math.max(1, size) });
        if (out.length !== size) throw new Error(`解压后大小不符：${name}`);
        if (crc32(out) !== crc) throw new Error(`CRC32 校验失败（数据损坏）：${name}`);
        return out;
      },
    });
  }
  return entries;
}

/**
 * Write a ZIP file from a list of entries: { name, data?: Buffer|string, filePath?: string, compress?: boolean }.
 * Streams to disk sequentially; returns summary. Existing output file is replaced atomically.
 */
export async function writeZipFile(entries, outPath, options = {}) {
  const absOut = path.resolve(outPath);
  await fs.mkdir(path.dirname(absOut), { recursive: true });
  const tmpOut = `${absOut}.tmp-${process.pid}-${Date.now()}`;
  const { date, time } = dosDateTime();
  const central = [];
  let offset = 0;
  let totalBytes = 0;
  let totalUncompressed = 0;

  const handle = await fs.open(tmpOut, 'w');
  try {
    for (const item of entries) {
      const name = String(item.name || '').replace(/\\/g, '/');
      if (!name || name.includes('\0')) throw new Error('非法 ZIP 条目名');
      let raw;
      let method;
      let body;
      try {
        raw = item.dataFn
          ? (() => { const d = item.dataFn(); return Buffer.isBuffer(d) ? d : Buffer.from(String(d ?? ''), 'utf8'); })()
          : (item.filePath ? await fs.readFile(item.filePath) : (Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8')));
        const compress = item.compress !== false && name.endsWith('/') === false;
        method = compress && raw.length > 0 ? 8 : 0;
        body = method === 8 ? await deflateRawAsync(raw, { level: 6 }) : raw;
      } catch (err) {
        const skipFn = item.onSkip || item.onError || options.onSkip;
        if (skipFn && item.filePath && !item.dataFn) {
          skipFn({ name, filePath: item.filePath, error: String(err?.message || err) });
          continue;
        }
        throw err;
      }
      const crc = crc32(raw);
      const nameBuf = Buffer.from(name, 'utf8');
      if (nameBuf.length > 0xffff) throw new Error(`文件名过长：${name.slice(0, 80)}`);

      const local = Buffer.alloc(30);
      local.writeUInt32LE(SIG_LOCAL, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(UTF8_FLAG, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(raw.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);

      await writeAll(handle, local, offset);
      await writeAll(handle, nameBuf, offset + local.length);
      await writeAll(handle, body, offset + local.length + nameBuf.length);

      central.push({ nameBuf, method, crc, compSize: body.length, size: raw.length, localOffset: offset });
      offset += local.length + nameBuf.length + body.length;
      totalBytes = offset;
      totalUncompressed += raw.length;
    }

    const cdStart = offset;
    for (const c of central) {
      const hdr = Buffer.alloc(46);
      hdr.writeUInt32LE(SIG_CENTRAL, 0);
      hdr.writeUInt16LE(20, 4);
      hdr.writeUInt16LE(20, 6);
      hdr.writeUInt16LE(UTF8_FLAG, 8);
      hdr.writeUInt16LE(c.method, 10);
      hdr.writeUInt16LE(time, 12);
      hdr.writeUInt16LE(date, 14);
      hdr.writeUInt32LE(c.crc, 16);
      hdr.writeUInt32LE(c.compSize, 20);
      hdr.writeUInt32LE(c.size, 24);
      hdr.writeUInt16LE(c.nameBuf.length, 28);
      hdr.writeUInt16LE(0, 30);
      hdr.writeUInt16LE(0, 32);
      hdr.writeUInt16LE(0, 34);
      hdr.writeUInt16LE(0, 36);
      hdr.writeUInt32LE(0, 38);
      hdr.writeUInt32LE(c.localOffset, 42);
      await writeAll(handle, hdr, offset);
      await writeAll(handle, c.nameBuf, offset + 46);
      offset += 46 + c.nameBuf.length;
    }
    const cdSize = offset - cdStart;
    if (central.length > 0xffff || offset >= 0xffffffff) throw new Error('归档过大，超出标准 ZIP32 容量上限');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    await writeAll(handle, eocd, offset);
    await handle.close();
    await fs.rename(tmpOut, absOut);
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }

  return { filePath: absOut, sizeBytes: totalBytes, entryCount: entries.length, uncompressedBytes: totalUncompressed };
}

async function writeAll(handle, buf, position) {
  let written = 0;
  while (written < buf.length) {
    const res = await handle.write(buf, written, buf.length - written, position + written);
    if (!res.bytesWritten) throw new Error('写入 ZIP 文件失败（0 字节）');
    written += res.bytesWritten;
  }
}
