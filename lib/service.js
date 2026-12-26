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
  expandDescendantSessionIds,
  isAuxiliarySession,
  normalizeEventSeqs,
  replaceUnresolvedAttachments,
  materializeImageOffload,
  validateArchiveRelPath,
  isInsideDir,
  formatSize,
  safeFileStem,
  toPortablePath,
  mapLimit,
} from './core.js';
import { listZip, writeZipFile, openZipFile } from './zip.js';

const ONE_PIXEL_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const ALREADY_COMPRESSED_EXT = /\.(zip|7z|rar|gz|tgz|br|zst|xz|png|jpg|jpeg|webp|gif|mp4|webm|mov|mp3|ogg|wav)$/i;

const DEFAULT_LIMITS = {
  maxWorkspaceFileBytes: 16 * 1024 * 1024, // 16 MiB per file
  maxWorkspaceTotalBytes: 512 * 1024 * 1024, // 512 MiB total workspace payload
  maxWorkspaceFiles: 20000,
};

// Normalized comparison key for a workspace directory (case-insensitive on Windows, tolerant of slash style/trailing slash).
function dirKey(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  try { s = path.resolve(s); } catch {}
  s = s.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function isWithinDir(rootAbs, childAbs) {
  const r = dirKey(rootAbs);
  const c = dirKey(childAbs);
  return Boolean(r) && (c === r || c.startsWith(r + path.sep) || c.startsWith(r + '/'));
}

export function createTransferService(ctx, log) {
  const logger = log || ctx.logger || { info() {}, warn() {}, error() {} };
  let pickerCacheVal = null;
  let pickerCacheAt = 0;
  let pickerInflight = null;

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
    // Fast path: derive from already-loaded events (no extra full-log disk read).
    if (Array.isArray(events) && events.length) {
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
          return ev.data.title.trim();
        }
      }
      for (const ev of events) {
        if (ev?.type === 'user/message') {
          const c = ev.data?.content || ev.data?.message?.content;
          if (Array.isArray(c)) {
            const text = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ').trim();
            if (text) return text.slice(0, 40);
          }
        }
      }
    }
    try {
      const sq = ctx.get('sessionQuery');
      if (sq && typeof sq.readTitle === 'function') {
        const t = await sq.readTitle(id);
        if (t && typeof t.title === 'string' && t.title.trim()) return t.title.trim();
        if (typeof t === 'string' && t.trim()) return t.trim();
      }
    } catch {}
    return '';
  }

  async function listSessionsForPicker(options) {
    const force = options === true || Boolean(options && options.force);
    if (!force && pickerCacheVal && Date.now() - pickerCacheAt < 2000) return pickerCacheVal;
    if (!force && pickerInflight) return pickerInflight;
    const p = computeSessionsForPicker()
      .then((items) => { pickerCacheVal = items; pickerCacheAt = Date.now(); return items; })
      .finally(() => { if (pickerInflight === p) pickerInflight = null; });
    pickerInflight = p;
    return p;
  }

  async function computeSessionsForPicker() {
    const t0 = Date.now();
    const sp = ctx.get('sessionPersistence');
    const sq = ctx.get('sessionQuery');
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : undefined;

    // 1) Header-only listing (sessionPersistence.list memoizes headers; avoids replaying 270+ full logs).
    let raw = null;
    if (sp && typeof sp.list === 'function') {
      try {
        const snaps = await sp.list(signal ? { signal } : undefined);
        raw = (snaps || []).map((s) => ({ header: s.header, live: false, sizeBytes: s.sizeBytes }));
      } catch (err) {
        logger.warn?.(`[dsh-session-transfer] sessionPersistence.list failed: ${err?.message || err}`);
      }
    }
    if (!raw && sq && typeof sq.listSessions === 'function') {
      const recs = await sq.listSessions(signal);
      raw = (recs || []).map((r) => ({ header: r.header || r, live: Boolean(r.live), sizeBytes: r.sizeBytes ?? null }));
    }
    if (!raw) return [];

    // 2) Titles from persisted projection cache ONLY (never sessionQuery.readTitle which replays whole logs).
    const dshHome = process.env.DSH_HOME || '';
    const cacheDir = dshHome ? path.join(dshHome, 'storages', 'session_projcache', 'sessions') : '';
    const projected = await mapLimit(raw, 32, async (r) => {
      const h = r.header || r;
      if (!h || !h.id) return null;
      const id = String(h.id);
      let title = '';
      try {
        const spj = ctx.get('sessionProjections');
        if (spj && typeof spj.getProjectionsFromCache === 'function') {
          const snap = await spj.getProjectionsFromCache(h, ['title']);
          const v = snap?.values?.title ?? snap?.states?.title?.value;
          if (typeof v === 'string' && v.trim()) title = v.trim();
          else if (v && typeof v.title === 'string' && v.title.trim()) title = v.title.trim();
        }
      } catch {}
      if (!title && cacheDir) {
        try {
          const txt = await fs.readFile(path.join(cacheDir, `${id}.json`), 'utf8');
          const tval = JSON.parse(txt)?.record?.rows?.title?.val;
          if (typeof tval === 'string' && tval.trim()) title = tval.trim();
        } catch {}
      }
      return {
        id,
        title,
        cwd: h.cwd || '',
        createdAt: h.createdAt || 0,
        origin: h.origin || null,
        parentSession: h.parentSession || null,
        agentPreset: h.agentPreset || null,
        live: Boolean(r.live),
        sizeBytes: typeof r.sizeBytes === 'number' ? r.sizeBytes : null,
      };
    });
    // 3) For cache-miss sessions only (e.g. newly created sessions not yet checkpointed to disk),
    //    do a tightly time-bounded title lookup (per-item timeout 1.5s, max 4 concurrent, overall 5s budget).
    const missing = projected.filter((s) => s && !s.title);
    if (missing.length && sq && typeof sq.readTitle === 'function') {
      const deadline = Date.now() + 5000;
      await mapLimit(missing, 4, async (item) => {
        const remain = deadline - Date.now();
        if (remain <= 0) return;
        const budget = Math.min(1500, remain);
        try {
          const t = await Promise.race([
            sq.readTitle(item.id),
            new Promise((_, reject) => setTimeout(() => reject(new Error('title timeout')), budget)),
          ]);
          const str = typeof t === 'string' ? t : t?.title;
          if (typeof str === 'string' && str.trim()) item.title = str.trim();
        } catch {}
      });
    }
    for (const s of projected) if (s && !s.title) s.title = s.id.slice(0, 12);
    const items = projected.filter(Boolean).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    logger.info?.(`[dsh-session-transfer] picker listed ${items.length} sessions in ${Date.now() - t0}ms`);
    return items;
  }

  // List local workspaces (registry order first) with the sessions that belong to each one.
  async function listWorkspaces() {
    const sessions = await listSessionsForPicker();
    const reg = ctx.get('workspaceRegistry');
    let wsList = [];
    if (reg && typeof reg.list === 'function') {
      try { wsList = reg.list() || []; } catch (err) { logger.warn?.(`[dsh-session-transfer] workspaceRegistry.list failed: ${err?.message || err}`); }
    }
    const regItems = [];
    const seen = new Set();
    for (const w of wsList) {
      const p = String(w?.path || '');
      if (!p) continue;
      const k = dirKey(p);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      regItems.push({ k, p, id: String(w.id || ''), title: w.title || path.basename(p) || p, ids: [], subagentCount: 0 });
    }
    // Match each session to the most specific registered workspace containing its cwd.
    regItems.sort((a, b) => b.p.length - a.p.length);
    const byCwd = new Map();
    for (const s of sessions) {
      if (!s || !s.cwd) continue;
      const owner = regItems.find((w) => isWithinDir(w.p, s.cwd));
      let bucket;
      if (owner) bucket = owner;
      else {
        const k = dirKey(s.cwd);
        if (!k) continue;
        if (!byCwd.has(k)) byCwd.set(k, { path: s.cwd, ids: [], subagentCount: 0 });
        bucket = byCwd.get(k);
      }
      if (isAuxiliarySession(s)) bucket.subagentCount++;
      else bucket.ids.push(s.id);
    }
    const out = [];
    for (const item of regItems) {
      out.push({
        id: item.id,
        path: item.p,
        title: item.title,
        sessionCount: item.ids.length,
        sessionIds: item.ids,
        subagentCount: item.subagentCount,
        exists: existsSync(item.p),
        registered: true,
      });
    }
    const extra = [];
    for (const [, v] of byCwd) {
      extra.push({
        id: '',
        path: v.path,
        title: path.basename(v.path) || v.path,
        sessionCount: v.ids.length,
        sessionIds: v.ids,
        subagentCount: v.subagentCount,
        exists: existsSync(v.path),
        registered: false,
      });
    }
    extra.sort((a, b) => b.sessionCount - a.sessionCount);
    return out.concat(extra);
  }

  async function exportPackage(options = {}) {
    const explicitIds = Array.from(new Set((options.sessionIds || []).map(String).filter(Boolean)));
    const requestedWorkspaces = Array.from(new Set(
      (Array.isArray(options.workspacePaths) ? options.workspacePaths : (options.workspacePath ? [options.workspacePath] : []))
        .map((p) => String(p || '').trim()).filter(Boolean),
    ));
    if (explicitIds.length === 0 && requestedWorkspaces.length === 0) throw new Error('请至少选择一个要导出的对话或工作区');
    const includeAttachments = options.includeAttachments !== false;
    const includeWorkspaceFiles = Boolean(options.includeWorkspaceFiles);
    const includeSubagents = options.includeSubagents !== false;
    const limits = {
      maxWorkspaceFileBytes: options.maxWorkspaceFileBytes || DEFAULT_LIMITS.maxWorkspaceFileBytes,
      maxWorkspaceTotalBytes: options.maxWorkspaceTotalBytes || DEFAULT_LIMITS.maxWorkspaceTotalBytes,
      maxWorkspaceFiles: options.maxWorkspaceFiles || DEFAULT_LIMITS.maxWorkspaceFiles,
    };
    const signal = options.signal;

    try { await ctx.get('sessionPersistence')?.flush?.(); } catch (err) { logger.warn?.('flush before export failed: ' + (err?.message || err)); }

    // Whole-workspace mode: every session whose cwd is that workspace joins the package.
    let ids = explicitIds;
    let workspaceTargets = [];
    let picker = null;
    const getPicker = async () => {
      if (!picker) picker = await listSessionsForPicker();
      return picker;
    };
    if (requestedWorkspaces.length) {
      const reg = ctx.get('workspaceRegistry');
      let regPaths = [];
      try { regPaths = (reg && typeof reg.list === 'function') ? (reg.list() || []).map((w) => String(w?.path || '')) : []; } catch {}
      workspaceTargets = requestedWorkspaces.map((p) => {
        const k = dirKey(p);
        const canonical = regPaths.find((rp) => rp && dirKey(rp) === k) || p;
        const abs = path.resolve(canonical);
        return { path: abs, title: path.basename(abs) || abs };
      });
      const wsRoots = workspaceTargets.map((w) => w.path);
      const listed = await getPicker();
      // Workspace mode covers sessions running at the workspace root OR in its subdirectories.
      // "Only independent conversations": workspace mode skips hidden subagent/side sessions entirely.
      const wsIds = listed.filter((s) => s && s.cwd && wsRoots.some((r) => isWithinDir(r, s.cwd)) && (includeSubagents || !isAuxiliarySession(s))).map((s) => s.id);
      if (wsIds.length === 0 && explicitIds.length === 0) {
        throw new Error(`工作区里没有可导出的对话：${requestedWorkspaces.join('、')}`);
      }
      ids = Array.from(new Set([...explicitIds, ...wsIds]));
    }
    const workspaceMode = workspaceTargets.length > 0;

    // Subagent hierarchy: exporting a parent conversation automatically bundles all of its
    // subagent descendants (children, grandchildren, ...), even when only the parent was selected.
    let autoIncludedIds = [];
    if (includeSubagents) {
      const listed = await getPicker();
      if (listed.length) autoIncludedIds = expandDescendantSessionIds(ids, listed);
      if (autoIncludedIds.length) ids = Array.from(new Set([...ids, ...autoIncludedIds]));
    }

    let sessions = [];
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
    let excludedSubagentCount = 0;
    if (!includeSubagents) {
      const before = sessions.length;
      sessions = sessions.filter((s) => !isAuxiliarySession(s.header));
      excludedSubagentCount = before - sessions.length;
    }
    if (sessions.length === 0) {
      if (excludedSubagentCount > 0) throw new Error('所选会话都是子智能体；当前选择「只导出独立对话」，请改选独立对话，或取消该选项后再导出');
      throw new Error('所选对话均无法读取：' + skippedSessions.map((s) => `${s.id}（${s.error}）`).join('；'));
    }
    const autoIncludedSet = new Set(autoIncludedIds);
    const exportedIdSet = new Set(sessions.map((s) => String(s.id)));
    const subagentSessions = sessions.filter((s) => isAuxiliarySession(s.header));
    const subagentCount = subagentSessions.length;
    const autoIncludedSubagentCount = sessions.filter((s) => autoIncludedSet.has(String(s.id))).length;
    const detachedSubagentCount = subagentSessions.filter((s) => s.header?.parentSession && !exportedIdSet.has(String(s.header.parentSession))).length;

    // Unique workspaces by exact cwd string, preserving order of appearance.
    const workspacePaths = [];
    for (const s of sessions) {
      const cwd = s.header?.cwd || '';
      if (cwd && !workspacePaths.includes(cwd)) workspacePaths.push(cwd);
    }
    let workspaces;
    if (workspaceTargets.length > 0) {
      workspaces = workspaceTargets.map((w, index) => ({ index, path: w.path }));
      for (const p of workspacePaths) {
        if (!workspaces.some((w) => isWithinDir(w.path, p))) workspaces.push({ index: workspaces.length, path: p });
      }
    } else {
      workspaces = workspacePaths.map((p, index) => ({ index, path: p }));
    }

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
          const wfRecord = { workspace: wsIndex, origPath: origWsPath, path: posixRel, entry, bytes: st.size };
          wsFiles.push(wfRecord);
          wsFileEntries.push({
            name: entry,
            filePath: absChild,
            compress: !ALREADY_COMPRESSED_EXT.test(posixRel),
            onSkip: ({ error }) => {
              const idx = wsFiles.indexOf(wfRecord);
              if (idx >= 0) wsFiles.splice(idx, 1);
              wsTotalBytes = Math.max(0, wsTotalBytes - st.size);
              wsSkipped.push({ path: posixRel, size: st.size, reason: `打包读取文件失败，已跳过：${error}` });
            },
          });
        }
      }
    }

    // 3) Manifest & ZIP entries
    const firstTitle = safeFileStem(sessions[0].title, '对话');
    const firstWsName = workspaceMode ? safeFileStem(workspaceTargets[0].title, '工作区') : '';
    const downloadName = sanitizeDownloadName(
      workspaceMode
        ? (workspaceTargets.length === 1 ? `${firstWsName}-工作区迁移包.zip` : `${firstWsName}等${workspaceTargets.length}个工作区-迁移包.zip`)
        : (sessions.length === 1 ? `${firstTitle}-迁移包.zip` : `${firstTitle}等${sessions.length}个对话-迁移包.zip`),
    );
    const manifestSessions = sessions.map((s, i) => ({
      id: s.id,
      file: `sessions/${i}.json`,
      title: s.title || null,
      cwd: s.header?.cwd || '',
      createdAt: s.header?.createdAt || Date.now(),
      eventCount: s.events.length,
      agentPreset: s.header?.agentPreset || null,
      parentSession: s.header?.parentSession ? String(s.header.parentSession) : null,
      origin: s.header?.origin || null,
      delegationDepth: typeof s.header?.delegationDepth === 'number' ? s.header.delegationDepth : null,
    }));

    const manifest = {
      kind: ARCHIVE_KIND,
      formatVersion: ARCHIVE_VERSION,
      mode: workspaceMode ? 'workspace' : 'sessions',
      exportedAt: new Date().toISOString(),
      options: { includeAttachments, includeWorkspaceFiles, workspaceMode, includeSubagents },
      workspaceTargets,
      sessions: manifestSessions,
      workspaces,
      attachments,
      attachmentErrors: attachmentErrors.length,
      workspaceFiles: { files: wsFiles, skippedCount: wsSkipped.length, skippedSample: wsSkipped.slice(0, 50), totalBytes: wsTotalBytes, truncated: wsTruncated },
    };

    // Manifest goes LAST and is serialized lazily via dataFn so per-file skips that
    // happen during writeZipFile are reflected in workspaceFiles.files/skippedCount.
    const buildManifestJson = () => JSON.stringify({
      ...manifest,
      workspaceFiles: {
        files: wsFiles,
        skippedCount: wsSkipped.length,
        skippedSample: wsSkipped.slice(0, 50),
        totalBytes: wsTotalBytes,
        truncated: wsTruncated,
      },
    }, null, 2);
    const zipEntries = [
      ...sessions.map((s, i) => ({
        name: `sessions/${i}.json`,
        data: JSON.stringify({ id: s.id, events: s.events }),
        compress: true,
      })),
    ];
    for (const [entry, buf] of attachmentBuffers) {
      const isCompressed = ALREADY_COMPRESSED_EXT.test(entry);
      zipEntries.push({ name: entry, data: buf, compress: !isCompressed });
    }
    zipEntries.push(...wsFileEntries);
    zipEntries.push({ name: 'manifest.json', dataFn: buildManifestJson, compress: true });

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
        mode: workspaceMode ? 'workspace' : 'sessions',
        workspaceTargets,
        sessionCount: sessions.length,
        sessionTitles: sessions.map((s) => s.title || s.id),
        skippedSessions,
        eventCount: sessions.reduce((acc, s) => acc + s.events.length, 0),
        attachmentCount: attachments.length,
        attachmentErrors,
        subagentCount,
        conversationCount: sessions.length - subagentCount,
        excludedSubagentCount,
        includeSubagents,
        autoIncludedSubagentCount,
        detachedSubagentCount,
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
    return parseArchiveEntries(listZip(zipBuffer, limits));
  }

  function parseArchiveEntries(entries) {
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
    return inspectParsedPackage(parseArchive(zipBuffer));
  }

  function inspectPackageFile(filePath) {
    const opened = openZipFile(filePath);
    try {
      return inspectParsedPackage(parseArchiveEntries(opened.entries));
    } finally {
      opened.close();
    }
  }

  function inspectParsedPackage({ byName, manifest }) {
    const wsByIndex = new Map((manifest.workspaces || []).map((w) => [w.index, w.path]));
    const sessions = manifest.sessions.map((s, i) => ({
      index: i,
      id: s.id,
      title: s.title || `对话 ${i + 1}`,
      cwd: s.cwd || '',
      eventCount: s.eventCount || 0,
      hasLogEntry: byName.has(s.file || `sessions/${i}.json`),
      parentSession: s.parentSession ? String(s.parentSession) : null,
      origin: s.origin || null,
      delegationDepth: typeof s.delegationDepth === 'number' ? s.delegationDepth : null,
    }));
    const cwdList = Array.from(new Set(sessions.map((s) => s.cwd)));
    const manifestIds = new Set(manifest.sessions.map((s) => String(s.id)));
    const subagentSessions = manifest.sessions.filter((s) => isAuxiliarySession(s));
    const subagentCount = subagentSessions.length;
    const detachedSubagentCount = subagentSessions.filter((s) => !s.parentSession || !manifestIds.has(String(s.parentSession))).length;
    const conversationCount = manifest.sessions.length - subagentCount;
    const workspaceTargets = Array.isArray(manifest.workspaceTargets) ? manifest.workspaceTargets : [];
    return {
      kind: manifest.kind,
      formatVersion: manifest.formatVersion,
      mode: manifest.mode === 'workspace' ? 'workspace' : 'sessions',
      workspaceTargets,
      workspacePaths: workspaceTargets.map((w) => w.path),
      exportedAt: manifest.exportedAt,
      options: manifest.options || {},
      sessions,
      conversationCount,
      subagentCount,
      detachedSubagentCount,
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
    return runImportPackage(parseArchive(zipBuffer), options);
  }

  async function importPackageFile(filePath, options = {}) {
    const opened = openZipFile(filePath);
    try {
      return await runImportPackage(parseArchiveEntries(opened.entries), options);
    } finally {
      opened.close();
    }
  }

  async function runImportPackage({ byName, manifest }, options = {}) {
    if (!options.targetPath || typeof options.targetPath !== 'string') {
      throw new Error('请指定导入到本机哪个工作区目录（targetPath）');
    }
    const baseTarget = path.resolve(options.targetPath);
    await fs.mkdir(baseTarget, { recursive: true });
    const st = await fs.stat(baseTarget);
    if (!st.isDirectory()) throw new Error(`目标路径不是文件夹：${baseTarget}`);

    const overrides = options.workspaceTargets && typeof options.workspaceTargets === 'object' ? options.workspaceTargets : {};
    const wsByIndex = new Map((manifest.workspaces || []).map((w) => [w.index, w.path]));

    const sourceWsRoots = (manifest.mode === 'workspace' && Array.isArray(manifest.workspaceTargets))
      ? manifest.workspaceTargets.map((w) => String(w?.path || '')).filter(Boolean)
      : [];
    const overrideRoots = Object.keys(overrides).filter((k) => overrides[k]);
    const resolveTargetForCwd = (origCwd) => {
      if (origCwd && overrides[origCwd]) return path.resolve(String(overrides[origCwd]));
      if (origCwd && sourceWsRoots.length) {
        const candidates = Array.from(new Set([...sourceWsRoots, ...overrideRoots]))
          .filter((r) => isWithinDir(r, origCwd))
          .sort((a, b) => b.length - a.length);
        if (candidates.length) {
          const srcRoot = candidates[0];
          const destRoot = overrides[srcRoot] ? path.resolve(String(overrides[srcRoot])) : baseTarget;
          if (dirKey(origCwd) === dirKey(srcRoot)) return destRoot;
          const relSub = path.relative(path.resolve(srcRoot), path.resolve(origCwd));
          const candidate = path.resolve(destRoot, relSub);
          if (isInsideDir(destRoot, candidate)) return candidate;
        }
      }
      return baseTarget;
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
    const manifestSessions = manifest.sessions;
    const oldIdsInPackage = new Set();
    for (const s of manifestSessions) if (s && s.id) oldIdsInPackage.add(String(s.id));

    // A parent link is only meaningful when the parent is part of this package.
    const parentOldByIndex = manifestSessions.map((s) => {
      const pid = s && typeof s.parentSession === 'string' ? s.parentSession : '';
      if (!pid || !s.id || pid === String(s.id) || !oldIdsInPackage.has(pid)) return null;
      return pid;
    });
    const indexByOldId = new Map();
    manifestSessions.forEach((s, i) => {
      const id = s && s.id ? String(s.id) : '';
      if (id && !indexByOldId.has(id)) indexByOldId.set(id, i);
    });

    // Create parents before their children (stable for roots/siblings); malformed cycles are broken as roots.
    const order = [];
    const emitted = new Set();
    const pending = new Set(manifestSessions.map((_, i) => i));
    while (pending.size) {
      let progressed = false;
      for (const i of [...pending]) {
        const pid = parentOldByIndex[i];
        if (pid === null || emitted.has(indexByOldId.get(pid))) {
          order.push(i);
          pending.delete(i);
          emitted.add(i);
          progressed = true;
        }
      }
      if (!progressed) {
        for (const i of [...pending]) {
          parentOldByIndex[i] = null;
          order.push(i);
          pending.delete(i);
          emitted.add(i);
        }
      }
    }

    // Phase 1: allocate a fresh id for EVERY session up front, so cross-session references
    // (parent catalog childId, relay senderSessionId, ...) can be rewritten to the same new ids.
    const newIdByOld = new Map();
    const usedNewIds = new Set();
    for (const s of manifestSessions) {
      const oldId = s && s.id ? String(s.id) : '';
      if (!oldId || newIdByOld.has(oldId)) continue;
      let nid = await allocateSessionId();
      while (usedNewIds.has(nid)) nid = await allocateSessionId();
      usedNewIds.add(nid);
      newIdByOld.set(oldId, nid);
    }

    const importedNewByOld = new Map(); // oldId -> newId (successfully created only)
    const depthByOld = new Map(); // oldId -> effective delegationDepth of the imported session
    let subagentLinkedCount = 0;
    let subagentDetachedCount = 0;
    let attachmentPlaceholderCount = 0;
    let unresolvedAttachmentKeptCount = 0;
    const attSvcForPh = ctx.get('attachments');
    let placeholderRefs = (attSvcForPh && (typeof attSvcForPh.saveImage === 'function' || typeof attSvcForPh.saveFile === 'function'))
      ? { image: null, file: null } : false;
    async function ensurePlaceholderRefs() {
      if (placeholderRefs === false || placeholderRefs === null) return placeholderRefs || null;
      if (placeholderRefs !== false && placeholderRefs.image === null && !placeholderRefs.file) {
        // Build once, lazily, only when an unresolved attachment is actually encountered.
        const attSvc = ctx.get('attachments');
        try {
          if (typeof attSvc.saveImage === 'function') {
            placeholderRefs.image = await attSvc.saveImage({
              data: Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'),
              mediaType: 'image/png',
              name: 'attachment-missing.png',
            });
          }
        } catch { placeholderRefs.image = null; }
        try {
          if (typeof attSvc.saveFile === 'function') {
            placeholderRefs.file = await attSvc.saveFile({
              data: Buffer.from('This attachment was not restored during DSH session import.\n', 'utf8'),
              name: 'attachment-missing.txt',
            });
          }
        } catch { placeholderRefs.file = null; }
        if (!placeholderRefs.image && !placeholderRefs.file) placeholderRefs = false;
      }
      return placeholderRefs || null;
    }

    let abortedImport = false;
    const projSvc = ctx.get('sessions');
    const projList = Array.isArray(projSvc?.messageProjections) ? projSvc.messageProjections : null;
    const needsOffloadMaterialize = Boolean(projList) && !projList.some((p) => p && p.type === 'image/offload');

    for (const i of order) {
      if (options.signal?.aborted) { abortedImport = true; break; }
      const s = manifest.sessions[i];
      let newId = null;
      try {
        const oldId = s && s.id ? String(s.id) : '';
        const newIdCandidate = newIdByOld.get(oldId);
        if (!oldId || !newIdCandidate) throw new Error('迁移包中的会话缺少 id');
        const logEntry = byName.get(s.file || `sessions/${i}.json`);
        if (!logEntry) throw new Error(`迁移包缺少对话记录：${s.file}`);
        const payload = JSON.parse(logEntry.read().toString('utf8'));
        const srcEvents = Array.isArray(payload.events) ? payload.events : [];
        const destCwd = resolveTargetForCwd(s.cwd || '');

        // Preserve agentPreset only if target machine can resolve it.
        let preset;
        const presetSvc = ctx.get('agentPresets');
        if (s.agentPreset && presetSvc && typeof presetSvc.resolve === 'function') {
          try { await presetSvc.resolve(s.agentPreset); preset = s.agentPreset; } catch { preset = undefined; }
        }

        // A parent link is only written when the parent was really imported on this machine.
        // Auxiliary sessions (subagent / side) ALWAYS keep their hidden identity, even when
        // the parent is absent from the package or failed to import: they must never be
        // promoted to a visible top-level conversation. Rewind children keep their origin too.
        const parentOld = parentOldByIndex[i];
        const parentNew = parentOld ? (importedNewByOld.get(parentOld) || null) : null;
        const rawOrigin = typeof s.origin === 'string' ? s.origin : '';
        const sourceOrigin = (rawOrigin === 'subagent' || rawOrigin === 'side' || rawOrigin === 'rewind') ? rawOrigin : undefined;
        const legacyParentLink = !sourceOrigin && Boolean(s.parentSession);
        const sourceIsAuxiliary = sourceOrigin === 'subagent' || sourceOrigin === 'side' || legacyParentLink;
        const sourceDepth = (typeof s.delegationDepth === 'number' && Number.isSafeInteger(s.delegationDepth) && s.delegationDepth >= 0)
          ? s.delegationDepth : undefined;
        const meta = {
          cwd: destCwd,
          createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
          isSeeded: false,
          ...(preset ? { agentPreset: preset } : {}),
        };
        if (parentNew) meta.parentSession = parentNew;
        const effectiveOrigin = sourceOrigin || ((parentNew || legacyParentLink) && s.parentSession ? 'subagent' : undefined);
        if (effectiveOrigin) meta.origin = effectiveOrigin;
        const needsDepth = Boolean(effectiveOrigin) || Boolean(parentNew);
        if (needsDepth) {
          // Keep the original depth whenever the package recorded one; otherwise derive it
          // from the imported parent (or start detached auxiliary sessions at depth 1).
          meta.delegationDepth = sourceDepth !== undefined
            ? sourceDepth
            : ((parentNew ? (depthByOld.get(parentOld) || 0) : 0) + 1);
        }

        let events = normalizeEventSeqs(srcEvents);
        // Global map: rewrite references to any session in the package (own id, parent id, child ids).
        events = rewriteSessionIds(events, newIdByOld);
        const needed = collectAttachmentRefs(events);
        let hasMissing = false;
        for (const aid of needed.keys()) if (!attIdMap.has(aid)) { hasMissing = true; break; }
        const phRefs = hasMissing ? await ensurePlaceholderRefs() : null;
        const ra = replaceUnresolvedAttachments(events, attIdMap, phRefs || {});
        attachmentPlaceholderCount += ra.replacedCount;
        unresolvedAttachmentKeptCount += ra.keptCount;
        events = ra.events;
        if (needsOffloadMaterialize && events.some((e) => e && e.type === 'image/offload')) {
          events = normalizeEventSeqs(materializeImageOffload(events));
        }

        const data = await sd.create(newIdCandidate, meta, { seed: events, inheritedEventCount: 0 });
        try {
          await data.flush();
          await data.close();
        } catch (err) {
          await data.close().catch(() => {});
          throw err;
        }
        newId = newIdCandidate;
        importedNewByOld.set(oldId, newId);
        depthByOld.set(oldId, meta.delegationDepth || 0);
        const hiddenAuxiliary = sourceIsAuxiliary || effectiveOrigin === 'subagent' || effectiveOrigin === 'side';
        if (hiddenAuxiliary && parentNew) subagentLinkedCount++;
        else if (hiddenAuxiliary) subagentDetachedCount++;

        const ws = await ensureWorkspace(destCwd);
        if (ws && typeof ws.attachSession === 'function') {
          try { await ws.attachSession(newId); } catch (err) { logger.warn?.(`attachSession warning: ${err?.message || err}`); }
        }
        importedSessions.push({
          oldId: s.id,
          newId,
          title: s.title || '',
          eventCount: events.length,
          cwd: destCwd,
          parentOldId: parentOld || null,
          parentNewId: parentNew || null,
          isSubagent: hiddenAuxiliary,
          delegationDepth: meta.delegationDepth ?? 0,
          promotedToRoot: false,
        });
      } catch (err) {
        const msg = String(err?.message || err);
        sessionFailures.push({ oldId: s?.id, title: s?.title || '', error: friendlyImportError(msg) });
      }
    }

    pickerCacheVal = null;
    pickerCacheAt = 0;
    return {
      ok: importedSessions.length > 0,
      aborted: abortedImport || Boolean(options.signal?.aborted),
      mode: manifest.mode === 'workspace' ? 'workspace' : 'sessions',
      // Actual destination directories on this machine (may be existing workspaces chosen by the user, or new directories).
      workspacePaths: [...allTargetDirs],
      workspacePath: baseTarget,
      importedSessions,
      sessionFailures,
      subagentLinkedCount,
      subagentDetachedCount,
      subagentPromotedCount: 0,
      subagentTotalCount: subagentLinkedCount + subagentDetachedCount,
      conversationCount: importedSessions.filter((s) => !s.isSubagent).length,
      attachmentsImported,
      attachmentFailures: attachmentFailures.slice(0, 50),
      attachmentFailureCount: attachmentFailures.length,
      attachmentPlaceholders: attachmentPlaceholderCount,
      unresolvedAttachmentsKept: unresolvedAttachmentKeptCount,
      workspaceFilesImported: wsResult.imported,
      workspaceFilesSkipped: wsResult.skipped,
      workspaceFilesRenamed: wsResult.renamed,
      workspaceFileErrors: wsResult.errors.slice(0, 30),
      warnings: buildImportWarnings(manifest, importedSessions.length, attachmentFailures.length, subagentDetachedCount, attachmentPlaceholderCount),
    };
  }

  return { listSessionsForPicker, listWorkspaces, exportPackage, inspectPackage, inspectPackageFile, importPackage, importPackageFile };
}

function friendlyImportError(msg) {
  if (/unknown|unrecognized|not surface-eligible|event type/i.test(msg)) {
    return `${msg}（可能是目标 DSH 版本较旧，不认识迁移包中的事件类型；请先升级目标机器的 DSH）`;
  }
  return msg;
}

function buildImportWarnings(manifest, importedCount, attFailCount, detachedSubagentCount = 0, placeholderCount = 0) {
  const warnings = [];
  if (importedCount < manifest.sessions.length) warnings.push('部分对话导入失败，请查看失败详情');
  if (attFailCount > 0) warnings.push(`${attFailCount} 个图片/文件附件未能导入（对应消息的文字与工具记录不受影响）`);
  if (placeholderCount > 0) warnings.push(`有 ${placeholderCount} 处图片/文件附件未在本机恢复，已在对应消息中替换为占位文字，避免后续对话读取原图报错`);
  if (detachedSubagentCount > 0) warnings.push(`${detachedSubagentCount} 条子智能体会话的父会话不在包内或未能导入，已保留为隐藏的子智能体会话，不会出现在对话列表里`);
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
