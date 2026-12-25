import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeZipFile, listZip } from '../lib/zip.js';

test('zip writer + listZip round-trip compressed and stored entries with unicode names', async () => {
  const tmp = path.join(os.tmpdir(), `dst-ziptest-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(tmp, { recursive: true });
  try {
    const out = path.join(tmp, 'sample.zip');
    const big = Buffer.alloc(200 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i % 7;
    const raw = Buffer.from('raw-uncompressed-bytes'.repeat(50));
    const written = await writeZipFile([
      { name: 'manifest.json', data: JSON.stringify({ title: '中文标题 ✓', n: 42 }), compress: true },
      { name: 'attachments/0000-pic.png', data: big, compress: false },
      { name: 'workspace/hello.txt', data: raw, compress: true },
    ], out);
    assert.equal(written.filePath, out);
    assert.ok(written.sizeBytes > 0);

    const zipBuf = await fs.readFile(out);
    const entries = listZip(zipBuf);
    assert.deepEqual(entries.map((e) => e.name).sort(), ['attachments/0000-pic.png', 'manifest.json', 'workspace/hello.txt']);
    const byName = new Map(entries.map((e) => [e.name, e]));
    assert.equal(JSON.parse(byName.get('manifest.json').read().toString('utf8')).title, '中文标题 ✓');
    assert.ok(big.equals(byName.get('attachments/0000-pic.png').read()));
    assert.ok(raw.equals(byName.get('workspace/hello.txt').read()));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('listZip rejects zip-bombs exceeding entry/total limits', async () => {
  const tmp = path.join(os.tmpdir(), `dst-ziplimit-${Date.now()}`);
  await fs.mkdir(tmp, { recursive: true });
  try {
    const out = path.join(tmp, 'bomb.zip');
    await writeZipFile([{ name: 'big.txt', data: Buffer.alloc(2 * 1024 * 1024, 65), compress: true }], out);
    const zipBuf = await fs.readFile(out);
    assert.throws(() => listZip(zipBuf, { maxEntryBytes: 1024 }), /limit|大小|字节|too|exceed/i);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
