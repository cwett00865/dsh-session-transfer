// Context-bound export/import engine. Uses official DSH services via ctx.get(...) with graceful fallbacks.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ARCHIVE_KIND,
  ARCHIVE_VERSION,
  isExcludedDirName,
  collectAttachmentRefs,
  rewriteAttachments,
  rewriteSessionIds,
  normalizeEventSeqs,
  validateArchiveRelPath,
  isInsideDir,
  formatSize,
  safeFileStem,
  toPortablePath,
  mapLimit,
} from './core.js';
import { listZip, writeZipFile } from './zip.js';

const DEFAULT_LIMITS = {
  maxWorkspaceFileBytes: 16 * 1024 * 1024, // 16 MiB per file
  maxWorkspaceTotalBytes: 512 * 1024 * 1024, // 512 MiB total workspace payload
  maxWorkspaceFiles: 20000,
};

export function createTransferService(ctx, log) {
  const logger = log || ctx.logger || { info() {}, warn() {}, error() {} };

  async function readSessionSnapshot(id) {
    const sd = ctx.get('sessionData');
    const sp = ctx.get('sessionPersistence');
    if (sd && typeof sd.open === 'function') {
      const data = await sd.open(id, { mode: 'read' });
      const events = await data.readEvents(0);
      return { header: data.header, events };
    }
    if (sp && typeof sp.open === 'function') {
      const handle = await sp.open(id, 'read');
      try {
        const res = await handle.read(0);
        return { header: handle.header, events: res.events };
      } finally {
        await handle.close().catch(() => {});
      }
    }
    throw new Error('当前环境没有可用的会话存储服务（sessionData / sessionPersistence）');
  }

  async function sessionTitleOf(id, events) {
    try {
      const sq = ctx.get('sessionQuery');
      if (sq && typeof sq.readTitle === 'function') {
        const t = await sq.readTitle(id);
        if (t && typeof t.title === 'string' && t.title.trim()) return t.title.trim();
        if (typeof t === 'string' && t.trim()) return t.trim();
      }
    } catch {}
    for (const ev of events || []) {
      if (ev?.type === 'user/message') {
        const c = ev.data?.content || ev.data?.message?.content;
        if (Array.isArray(c)) {
          const text = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ').trim();
          if (text) return text.slice(0, 40);
        }
      }
    }
    return '';
  }

  async function listSessionsForPicker() {
    let raw = [];
    const sq = ctx.get('sessionQuery');
    const sp = ctx.get('sessionPersistence');
    if (sq && typeof sq.listSessions === 'function') {
      raw = await sq.listSessions();
    } else if (sp && typeof sp.list === 'function') {
      const snaps = await sp.list();
      raw = snaps.map((s) => ({ header: s.header, persisted: true, live: false, sizeBytes: s.sizeBytes }));
    }
    const items = await mapLimit(raw, 12, async (r) => {
      const h = r.header || r;
      if (!h || !h.id) return null;
      const title = await sessionTitleOf(h.id, []);
      return {
        id: String(h.id),
        title: title || String(h.id).slice(0, 24),
        cwd: h.cwd || '',
        createdAt: h.createdAt || 0,
        origin: h.origin || null,
        parentSession: h.parentSession || null,
        agentPreset: h.agentPreset || null,
        live: Boolean(r.live),
        sizeBytes: typeof r.sizeBytes === 'number' ? r.sizeBytes : null,
      };
    });
    return items.filter(Boolean).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  async function exportPackage(options = {}) {
    const ids = Array.from(new Set((options.sessionIds || []).map(String).filter(Boolean)));
    if (ids.length === 0) throw new Error('请至少选择一个要导出的对话');
    const includeAttachments = options.includeAttachments !== false;
    const includeWorkspaceFiles = Boolean(options.includeWorkspaceFiles);
    const limits = {
      maxWorkspaceFileBytes: options.maxWorkspaceFileBytes || DEFAULT_LIMITS.maxWorkspaceFileBytes,
      maxWorkspaceTotalBytes: options.maxWorkspaceTotalBytes || DEFAULT_LIMITS.maxWorkspaceTotalBytes,
      maxWorkspaceFiles: options.maxWorkspaceFiles || DEFAULT_LIMITS.maxWorkspaceFiles,
    };
    const signal = options.signal;

    try { await ctx.get('sessionPersistence')?.flush?.(); } catch (err) { logger.warn?.('flush before export failed: ' + (err?.message || err)); }

    const sessions = [];
    const skippedSessions = [];
    for (const id of ids) {
      signal?.throwIfAborted?.();
      try {
        const { header, events } = await readSessionSnapshot(id);
        const title = await sessionTitleOf(id, events);
        sessions.push({ id, header, events, title });
      } catch (err) {
        skippedSessions.push({ id, error: String(err?.message || err) });
      }
    }
    if (sessions.length === 0) {
      throw new Error('所选对话均无法读取：' + skippedSessions.map((s) => `${s.id}（${s.error}）`).join('；'));
    }

    // Unique workspaces by exact cwd string, preserving order of appearance.
    const workspacePaths = [];
    for (const s of sessions) {
      const cwd = s.header?.cwd || '';
      if (cwd && !workspacePaths.includes(cwd)) workspacePaths.push(cwd);
    }
    const workspaces = workspacePaths.map((p, index) => ({ index, path: p }));

    // 1) Attachments
    const refMap = collectAttachmentRefs(sessions.flatMap((s) => s.events));
    const attachments = [];
    const attachmentErrors = [];
    const attachmentBuffers = new Map(); // entry name -> Buffer
    let imageBytesSkipped = 0;

    if (includeAttachments && refMap.size > 0) {
      const attSvc = ctx.get('attachments');
      if (!attSvc) {
        attachmentErrors.push({ error: '当前环境未挂载附件服务（attachments），未打包附件文件' });
      } else {
        await mapLimit(Array.from(refMap.entries()), 4, async ([attId, info]) => {
          try {
            let buf = null;
            let mediaType = info.mediaType;
            let name = info.name;
            if (info.kind === 'image' && typeof attSvc.readImage === 'function') {
              const out = await attSvc.readImage(info.ref);
              buf = Buffer.from(out.data);
              mediaType = out.ref?.mediaType || mediaType || 'image/png';
              name = name || out.ref?.name;
            } else if (typeof attSvc.readFileStream === 'function') {
              const chunks = [];
              for await (const chunk of attSvc.readFileStream(info.ref)) chunks.push(Buffer.from(chunk));
              buf = Buffer.concat(chunks);
            } else {
              throw new Error('附件服务不支持流读取');
            }
            const idx = String(attachments.length).padStart(4, '0');
            const stem = safeFileStem(name || `${attId.slice(0, 12)}.${info.kind === 'image' ? 'png' : 'bin'}`, 'bin');
            const entry = `attachments/${idx}-${stem}`;
            attachments.push({ id: attId, kind: info.kind, mediaType, name: name || null, bytes: buf.length, entry });
            attachmentBuffers.set(entry, buf);
          } catch (err) {
            imageBytesSkipped++;
            attachmentErrors.push({ id: attId, name: info.name || null, error: String(err?.message || err) });
          }
        });
      }
    }

    // 2) Workspace files (optional, never follow symlinks, skip build/dependency dirs)
    const wsFiles = [];
    const wsSkipped = [];
    const wsFileEntries = []; // { name, filePath }
    let wsTotalBytes = 0;
    let wsTruncated = false;

    if (includeWorkspaceFiles) {
      for (const w of workspaces) {
        if (signal?.aborted || wsTruncated) break;
        if (!existsSync(w.path)) {
          wsSkipped.push({ path: w.path, reason: '源工作区目录在本机不存在' });
          continue;
        }
        await walkDir(w.path, '', w.index, w.path);
      }
    }

    async function walkDir(rootAbs, relDir, wsIndex, origWsPath) {
      if (wsTruncated || signal?.aborted) return;
      const absDir = path.join(rootAbs, relDir);
      let dirents;
      try {
        dirents = await fs.readdir(absDir, { withFileTypes: true });
      } catch (err) {
        wsSkipped.push({ path: absDir, reason: '目录读取失败：' + (err?.message || err) });
        return;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        if (wsTruncated || signal?.aborted) return;
        const relChild = relDir ? `${relDir}/${d.name}` : d.name;
        const absChild = path.join(rootAbs, relChild);
        if (d.isSymbolicLink()) continue; // never follow symlinks/junctions out of workspace
        if (d.isDirectory()) {
          if (isExcludedDirName(d.name)) continue;
          await walkDir(rootAbs, relChild, wsIndex, origWsPath);
        } else if (d.isFile()) {
          if (wsFiles.length >= limits.maxWorkspaceFiles) { wsTruncated = true; break; }
          let st;
          try { st = await fs.stat(absChild); } catch { continue; }
          if (st.size > limits.maxWorkspaceFileBytes) {
            wsSkipped.push({ path: relChild, size: st.size, reason: `单文件超过 ${formatSize(limits.maxWorkspaceFileBytes)} 上限` });
            continue;
          }
          if (wsTotalBytes + st.size > limits.maxWorkspaceTotalBytes) {
            wsTruncated = true;
            wsSkipped.push({ path: relChild, size: st.size, reason: `工作区文件总大小达到 ${formatSize(limits.maxWorkspaceTotalBytes)} 上限` });
            break;
          }
          const posixRel = validateArchiveRelPath(toPortablePath(rootAbs, absChild));
          const entry = `workspace/${wsIndex}/${posixRel}`;
          wsTotalBytes += st.size;
          wsFiles.push({ workspace: wsIndex, origPath: origWsPath, path: posixRel, entry, bytes: st.size });
          wsFileEntries.push({ name: entry, filePath: absChild });
        }
      }
    }

    // 3) Manifest & ZIP entries
    const firstTitle = safeFileStem(sessions[0].title, '对话');
    const downloadName = sanitizeDownloadName(
      sessions.length === 1 ? `${firstTitle}-迁移包.zip` : `${firstTitle}等${sessions.length}个对话-迁移包.zip`,
    );
    const manifestSessions = sessions.map((s, i) => ({
      id: s.id,
      file: `sessions/${i}.json`,
      title: s.title || null,
      cwd: s.header?.cwd || '',
      createdAt: s.header?.createdAt || Date.now(),
      eventCount: s.events.length,
      agentPreset: s.header?.agentPreset || null,
    }));

    const manifest = {
      kind: ARCHIVE_KIND,
      formatVersion: ARCHIVE_VERSION,
      exportedAt: new Date().toISOString(),
      options: { includeAttachments, includeWorkspaceFiles },
      sessions: manifestSessions,
      workspaces,
      attachments,
      attachmentErrors: attachmentErrors.length,
      workspaceFiles: { files: wsFiles, skippedCount: wsSkipped.length, skippedSample: wsSkipped.slice(0, 50), totalBytes: wsTotalBytes, truncated: wsTruncated },
    };

    const zipEntries = [
      { name: 'manifest.json', data: JSON.stringify(manifest, null, 2), compress: true },
      ...sessions.map((s, i) => ({
        name: `sessions/${i}.json`,
        data: JSON.stringify({ id: s.id, events: s.events }),
        compress: true,
      })),
    ];
    for (const [entry, buf] of attachmentBuffers) {
      const isImg = /\.(png|jpg|jpeg|webp|gif)$/i.test(entry);
      zipEntries.push({ name: entry, data: buf, compress: !isImg });
    }
    zipEntries.push(...wsFileEntries);

    const fallbackDir = path.join(os.tmpdir(), 'dsh-session-transfer');
    let outPath = options.outPath ? path.resolve(options.outPath) : path.join(fallbackDir, `${Date.now()}-${downloadName}`);
    if (!outPath.toLowerCase().endsWith('.zip')) outPath += '.zip';

    const written = await writeZipFile(zipEntries, outPath);
    logger.info?.(`exported ${sessions.length} session(s) -> ${written.filePath} (${formatSize(written.sizeBytes)})`);

    return {
      filePath: written.filePath,
      downloadName,
      sizeBytes: written.sizeBytes,
      summary: {
        sessionCount: sessions.length,
        sessionTitles: sessions.map((s) => s.title || s.id),
        skippedSessions,
        eventCount: sessions.reduce((acc, s) => acc + s.events.length, 0),
        attachmentCount: attachments.length,
        attachmentErrors,
        workspaceFileCount: wsFiles.length,
        workspaceTotalBytes: wsTotalBytes,
        workspaceSkippedCount: wsSkipped.length,
        workspaceSkippedSample: wsSkipped.slice(0, 20),
        workspaceTruncated: wsTruncated,
        excludedDirsNote: includeWorkspaceFiles ? '已自动排除 .git、node_modules、构建产物与软链接' : undefined,
      },
    };
  }

  function parseArchive(zipBuffer, limits) {
    if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) throw new Error('迁移包为空');
    const entries = listZip(zipBuffer, limits);
    const byName = new Map();
    for (const e of entries) {
      if (byName.has(e.name)) throw new Error(`迁移包内存在重复条目：${e.name}`);
      byName.set(e.name, e);
    }
    const mf = byName.get('manifest.json');
    if (!mf) throw new Error('这不是对话迁移包（缺少 manifest.json）');
    let manifest;
    try { manifest = JSON.parse(mf.read().toString('utf8')); } catch (err) { throw new Error('manifest.json 解析失败：' + err.message); }
    if (manifest.kind !== ARCHIVE_KIND) throw new Error(`不支持的归档类型：${manifest.kind || '未知'}（期望 ${ARCHIVE_KIND}）`);
    if (manifest.formatVersion !== ARCHIVE_VERSION) {
      throw new Error(`不支持的迁移包版本：${manifest.formatVersion}（本插件支持版本 ${ARCHIVE_VERSION}）`);
    }
    if (!Array.isArray(manifest.sessions) || manifest.sessions.length === 0) throw new Error('迁移包内没有可导入的对话');
    return { entries, byName, manifest };
  }

  function inspectPackage(zipBuffer) {
    const { byName, manifest } = parseArchive(zipBuffer);
    const wsByIndex = new Map((manifest.workspaces || []).map((w) => [w.index, w.path]));
    const sessions = manifest.sessions.map((s, i) => ({
      index: i,
      id: s.id,
      title: s.title || `对话 ${i + 1}`,
      cwd: s.cwd || '',
      eventCount: s.eventCount || 0,
      hasLogEntry: byName.has(s.file || `sessions/${i}.json`),
    }));
    const cwdList = Array.from(new Set(sessions.map((s) => s.cwd)));
    return {
      kind: manifest.kind,
      formatVersion: manifest.formatVersion,
      exportedAt: manifest.exportedAt,
      options: manifest.options || {},
      sessions,
      sourceCwds: cwdList,
      workspaces: wsByIndex.size ? (manifest.workspaces || []).map((w) => ({ index: w.index, path: w.path, existsLocally: existsSync(w.path) })) : cwdList.map((p, index) => ({ index, path: p, existsLocally: existsSync(p) })),
      attachmentCount: Array.isArray(manifest.attachments) ? manifest.attachments.length : 0,
      attachmentBytes: (manifest.attachments || []).reduce((a, b) => a + (b.bytes || 0), 0),
      workspaceFileCount: manifest.workspaceFiles?.files?.length || 0,
      workspaceTotalBytes: manifest.workspaceFiles?.totalBytes || 0,
      workspaceTruncated: Boolean(manifest.workspaceFiles?.truncated),
    };
  }

  async function allocateSessionId() {
    const sp = ctx.get('sessionPersistence');
    for (let i = 0; i < 10; i++) {
      const id = 'session-' + crypto.randomUUID();
      try {
        const st = sp && typeof sp.stat === 'function' ? await sp.stat(id) : undefined;
        if (!st) return id;
      } catch { return id; }
    }
    return 'session-' + crypto.randomUUID().replace(/-/g, '') + Date.now().toString(36);
  }

  async function ensureWorkspace(destCwd) {
    const wr = ctx.get('workspaceRegistry');
    if (!wr || !destCwd) return null;
    try {
      let ws = typeof wr.resolveByPath === 'function' ? await wr.resolveByPath(destCwd) : undefined;
      if (!ws) ws = await wr.create(destCwd, path.basename(destCwd) || destCwd);
      return ws || null;
    } catch (err) {
      logger.warn?.(`workspaceRegistry ensure failed for ${destCwd}: ${err?.message || err}`);
      return null;
    }
  }

  async function resolveAttachmentRefs(manifest, byName, attIdMap, failures) {
    const attSvc = ctx.get('attachments');
    const list = Array.isArray(manifest.attachments) ? manifest.attachments : [];
    if (list.length === 0) return 0;
    if (!attSvc) {
      for (const a of list) failures.push({ id: a.id, name: a.name, error: '目标环境未挂载附件服务' });
      return 0;
    }
    let okCount = 0;
    await mapLimit(list, 4, async (a) => {
      try {
        const e = byName.get(a.entry);
        if (!e) throw new Error(`归档内缺少附件数据：${a.entry}`);
        const buf = e.read();
        let newRef;
        if (a.kind === 'image') {
          if (typeof attSvc.saveImage !== 'function') throw new Error('目标附件服务不支持保存图片');
          newRef = await attSvc.saveImage({ data: buf, mediaType: a.mediaType || 'image/png', ...(a.name ? { name: a.name } : {}) });
        } else {
          if (typeof attSvc.saveFile !== 'function') throw new Error('目标附件服务不支持保存文件');
          newRef = await attSvc.saveFile({ data: buf, ...(a.name ? { name: a.name } : {}) });
        }
        attIdMap.set(a.id, newRef);
        okCount++;
      } catch (err) {
        failures.push({ id: a.id, name: a.name, error: String(err?.message || err) });
      }
    });
    return okCount;
  }

  async function extractWorkspaceFiles(manifest, byName, resolveTargetForCwd, conflictPolicy, opts) {
    const files = manifest.workspaceFiles?.files || [];
    let imported = 0;
    let skipped = 0;
    let renamed = 0;
    const errors = [];
    if (opts.includeWorkspaceFiles === false || files.length === 0) return { imported, skipped, renamed, errors };

    for (const wf of files) {
      opts.signal?.throwIfAborted?.();
      try {
        const targetRoot = path.resolve(resolveTargetForCwd(wf.origPath || ''));
        const rel = validateArchiveRelPath(wf.path);
        const dest = path.resolve(targetRoot, rel);
        if (!isInsideDir(targetRoot, dest) || dest === targetRoot) throw new Error('目标路径越出工作区');
        // Symlink ancestor guard
        const rootResolved = path.resolve(targetRoot);
        let cur = rootResolved;
        const parts = path.relative(rootResolved, path.dirname(dest)).split(path.sep).filter(Boolean);
        for (const p of parts) {
          cur = path.join(cur, p);
          try {
            const st = await fs.lstat(cur);
            if (st.isSymbolicLink()) throw new Error(`父目录为符号链接，已跳过：${rel}`);
          } catch (err) {
            if (err.code !== 'ENOENT') throw err;
          }
        }
        const entry = byName.get(wf.entry);
        if (!entry) throw new Error(`归档内缺少文件数据：${wf.entry}`);
        const buf = entry.read();
        await fs.mkdir(path.dirname(dest), { recursive: true });

        if (conflictPolicy === 'overwrite') {
          await fs.writeFile(dest, buf);
          imported++;
          continue;
        }
        if (conflictPolicy === 'skip') {
          if (existsSync(dest)) { skipped++; continue; }
          await writeExclusive(dest, buf, false);
          imported++;
          continue;
        }
        // Default 'rename': non-destructive on collision
        let finalDest = dest;
        let attempt = 0;
        while (true) {
          try {
            await writeExclusive(finalDest, buf, true);
            if (finalDest !== dest) renamed++;
            imported++;
            break;
          } catch (err) {
            if (err && err.code === 'EEXIST') {
              attempt++;
              if (attempt > 5000) throw new Error('同名文件过多，无法自动重命名');
              finalDest = withSuffix(dest, attempt);
            } else throw err;
          }
        }
      } catch (err) {
        skipped++;
        errors.push({ path: wf.path, error: String(err?.message || err) });
      }
    }
    return { imported, skipped, renamed, errors };
  }

  async function importPackage(zipBuffer, options = {}) {
    const { byName, manifest } = parseArchive(zipBuffer);
    if (!options.targetPath || typeof options.targetPath !== 'string') {
      throw new Error('请指定导入到本机哪个工作区目录（targetPath）');
    }
    const baseTarget = path.resolve(options.targetPath);
    await fs.mkdir(baseTarget, { recursive: true });
    const st = await fs.stat(baseTarget);
    if (!st.isDirectory()) throw new Error(`目标路径不是文件夹：${baseTarget}`);

    const overrides = options.workspaceTargets && typeof options.workspaceTargets === 'object' ? options.workspaceTargets : {};
    const wsByIndex = new Map((manifest.workspaces || []).map((w) => [w.index, w.path]));

    const resolveTargetForCwd = (origCwd) => {
      const raw = (origCwd && overrides[origCwd]) ? overrides[origCwd] : baseTarget;
      return path.resolve(raw);
    };
    // Pre-create all target directories that will be used.
    const allTargetDirs = new Set([baseTarget]);
    for (const s of manifest.sessions) allTargetDirs.add(resolveTargetForCwd(s.cwd || ''));
    for (const k of Object.keys(overrides)) if (overrides[k]) allTargetDirs.add(path.resolve(overrides[k]));
    for (const d of allTargetDirs) await fs.mkdir(d, { recursive: true });

    const conflictPolicy = ['rename', 'skip', 'overwrite'].includes(options.conflictPolicy) ? options.conflictPolicy : 'rename';

    const wsResult = await extractWorkspaceFiles(manifest, byName, resolveTargetForCwd, conflictPolicy, options);
    const attIdMap = new Map();
    const attachmentFailures = [];
    const attachmentsImported = options.includeAttachments === false ? 0 : await resolveAttachmentRefs(manifest, byName, attIdMap, attachmentFailures);

    const sd = ctx.get('sessionData');
    if (!sd || typeof sd.create !== 'function') throw new Error('目标环境没有会话数据写入服务（sessionData）');

    const importedSessions = [];
    const sessionFailures = [];
    for (let i = 0; i < manifest.sessions.length; i++) {
      options.signal?.throwIfAborted?.();
      const s = manifest.sessions[i];
      let newId = null;
      try {
        const logEntry = byName.get(s.file || `sessions/${i}.json`);
        if (!logEntry) throw new Error(`迁移包缺少对话记录：${s.file}`);
        const payload = JSON.parse(logEntry.read().toString('utf8'));
        const srcEvents = Array.isArray(payload.events) ? payload.events : [];
        const newIdCandidate = await allocateSessionId();
        const destCwd = resolveTargetForCwd(s.cwd || '');

        // Preserve agentPreset only if target machine can resolve it.
        let preset;
        const presetSvc = ctx.get('agentPresets');
        if (s.agentPreset && presetSvc && typeof presetSvc.resolve === 'function') {
          try { await presetSvc.resolve(s.agentPreset); preset = s.agentPreset; } catch { preset = undefined; }
        }

        const meta = {
          cwd: destCwd,
          createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
          isSeeded: false,
          ...(preset ? { agentPreset: preset } : {}),
        };
        const idMap = new Map([[String(s.id), newIdCandidate]]);
        let events = normalizeEventSeqs(srcEvents);
        events = rewriteSessionIds(events, idMap);
        events = rewriteAttachments(events, attIdMap);

        const data = await sd.create(newIdCandidate, meta, { seed: events, inheritedEventCount: 0 });
        try {
          await data.flush();
          await data.close();
        } catch (err) {
          await data.close().catch(() => {});
          throw err;
        }
        newId = newIdCandidate;

        const ws = await ensureWorkspace(destCwd);
        if (ws && typeof ws.attachSession === 'function') {
          try { await ws.attachSession(newId); } catch (err) { logger.warn?.(`attachSession warning: ${err?.message || err}`); }
        }
        importedSessions.push({ oldId: s.id, newId, title: s.title || '', eventCount: events.length, cwd: destCwd });
      } catch (err) {
        const msg = String(err?.message || err);
        sessionFailures.push({ oldId: s.id, title: s.title || '', error: friendlyImportError(msg) });
      }
    }

    return {
      ok: importedSessions.length > 0,
      workspacePath: baseTarget,
      importedSessions,
      sessionFailures,
      attachmentsImported,
      attachmentFailures: attachmentFailures.slice(0, 50),
      attachmentFailureCount: attachmentFailures.length,
      workspaceFilesImported: wsResult.imported,
      workspaceFilesSkipped: wsResult.skipped,
      workspaceFilesRenamed: wsResult.renamed,
      workspaceFileErrors: wsResult.errors.slice(0, 30),
      warnings: buildImportWarnings(manifest, importedSessions.length, attachmentFailures.length),
    };
  }

  return { listSessionsForPicker, exportPackage, inspectPackage, importPackage };
}

function friendlyImportError(msg) {
  if (/unknown|unrecognized|not surface-eligible|event type/i.test(msg)) {
    return `${msg}（可能是目标 DSH 版本较旧，不认识迁移包中的事件类型；请先升级目标机器的 DSH）`;
  }
  return msg;
}

function buildImportWarnings(manifest, importedCount, attFailCount) {
  const warnings = [];
  if (importedCount < manifest.sessions.length) warnings.push('部分对话导入失败，请查看失败详情');
  if (attFailCount > 0) warnings.push(`${attFailCount} 个图片/文件附件未能导入（对应消息的文字与工具记录不受影响）`);
  if (manifest.workspaceFiles?.truncated) warnings.push('导出时工作区文件达到大小上限，超大/构建产物目录未打包');
  return warnings;
}

function sanitizeDownloadName(name) {
  const cleaned = String(name || '迁移包.zip').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return cleaned.toLowerCase().endsWith('.zip') ? cleaned : `${cleaned}.zip`;
}

function withSuffix(filePath, n) {
  const ext = path.extname(filePath);
  const stem = filePath.slice(0, filePath.length - ext.length);
  return `${stem} (${n})${ext}`;
}

async function writeExclusive(dest, buf, exclusive) {
  await fs.writeFile(dest, buf, { flag: exclusive ? 'wx' : 'w' });
}
