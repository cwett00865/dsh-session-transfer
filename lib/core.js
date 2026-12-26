// Pure data helpers for conversation export/import (no DSH ctx dependencies -> easy to unit-test).
import path from 'node:path';

export const ARCHIVE_KIND = 'dsh-session-transfer';
export const ARCHIVE_VERSION = 1;

const EXCLUDED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.output',
  '.cache', '.parcel-cache', '.turbo', '.venv', 'venv', '__pycache__', 'target',
  '.idea', '.vs', 'coverage', '.pytest_cache', '.mypy_cache',
  '$RECYCLE.BIN', 'System Volume Information', '.DS_Store',
]);

export function isExcludedDirName(name) {
  // Exact match only: .github / .git-scripts etc. are real project directories and must be packed.
  return EXCLUDED_DIRS.has(name);
}

const INVALID_WIN_CHARS = /[<>:"|?*\x00-\x1f]/g;

export function sanitizeSegment(seg) {
  const cleaned = String(seg).replace(INVALID_WIN_CHARS, '_').replace(/[. ]+$/g, '');
  return cleaned || '_';
}

/**
 * Validate and normalize an archive-relative POSIX path for safe extraction under a target root.
 * Rejects absolute paths, drive letters, `..` traversal and NUL bytes.
 * Returns sanitized POSIX relative path (non-empty, no leading slash).
 */
export function safeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('空的相对路径');
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')) {
    throw new Error(`非法相对路径（不允许绝对路径或盘符）：${rel}`);
  }
  const parts = normalized.split('/');
  const clean = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error(`非法路径穿越（..）：${rel}`);
    clean.push(sanitizeSegment(part));
  }
  if (clean.length === 0) throw new Error(`路径为空：${rel}`);
  return clean.join('/');
}

/**
 * Recursively collect attachment references from session events.
 * Recognizes content block objects that carry an `attachment` object with `attachmentId`.
 * Returns Map<attachmentId, { kind: 'image'|'file', mediaType?, name?, bytes?, width?, height?, ref }>.
 */
export function collectAttachmentRefs(events) {
  const found = new Map();
  const seen = new WeakSet();
  function visit(node, blockType) {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    const t = typeof node.type === 'string' ? node.type : blockType;
    if (node.attachment && typeof node.attachment === 'object' && typeof node.attachment.attachmentId === 'string') {
      const att = node.attachment;
      const kind = t === 'image' ? 'image' : (t === 'file' ? 'file' : (typeof att.mediaType === 'string' && att.mediaType.startsWith('image/') ? 'image' : 'file'));
      if (!found.has(att.attachmentId)) {
        found.set(att.attachmentId, {
          kind,
          mediaType: att.mediaType,
          name: att.name,
          bytes: att.bytes,
          width: att.width,
          height: att.height,
          ref: att,
        });
      }
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, t);
    } else {
      for (const [k, v] of Object.entries(node)) {
        if (k === 'attachment') continue;
        visit(v, t);
      }
    }
  }
  visit(events, undefined);
  return found;
}

/**
 * Deep-clone events replacing `attachment` objects by attachmentId via map.
 * Non-replaced refs stay intact; sibling fields on blocks (e.g. `offloaded`) are preserved.
 */
/**
 * Replace known attachment refs with target refs via refMap, and replace any remaining
 * attachment ref that could NOT be resolved on this machine with a valid local 1x1 placeholder
 * ref (`placeholderRefs = { image, file }`). Keeping the block type ('image' vs 'text') and array
 * position intact preserves image/offload targets, contentIndex and surface rewrite invariants.
 * Returns { events, replacedCount, keptCount }.
 */
export function replaceUnresolvedAttachments(value, refMap, placeholderRefs = {}) {
  let replacedCount = 0;
  let keptCount = 0;
  function walk(node) {
    if (Array.isArray(node)) return node.map((v) => walk(v));
    if (node && typeof node === 'object') {
      if (node.attachment && typeof node.attachment === 'object' && typeof node.attachment.attachmentId === 'string') {
        const id = node.attachment.attachmentId;
        if (refMap.has(id)) {
          const out = {};
          for (const [k, v] of Object.entries(node)) out[k] = k === 'attachment' ? refMap.get(id) : walk(v);
          return out;
        }
        const att = node.attachment;
        const isImg = node.type === 'image' || (typeof att.mediaType === 'string' && att.mediaType.startsWith('image/'));
        const ph = isImg ? placeholderRefs.image : placeholderRefs.file;
        if (ph) {
          replacedCount++;
          const out = {};
          for (const [k, v] of Object.entries(node)) out[k] = k === 'attachment' ? ph : walk(v);
          return out;
        }
        keptCount++;
      }
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  }
  const events = walk(value);
  return { events, replacedCount, keptCount };
}

/**
 * Materialize plugin-dependent `image/offload` projections directly into message blocks
 * (`offloaded: true`) and remove the projection events, for target profiles that do not
 * register the image-offload message projection. Run normalizeEventSeqs afterwards.
 */
export function materializeImageOffload(events) {
  const list = Array.isArray(events) ? events : [];
  if (!list.some((e) => e?.type === 'image/offload')) return list;
  const clone = list.filter((e) => e?.type !== 'image/offload').map((e) => structuredClone(e));
  const bySeq = new Map();
  for (const ev of clone) if (ev && typeof ev.seq === 'number') bySeq.set(ev.seq, ev);
  for (const src of list) {
    if (src?.type !== 'image/offload') continue;
    const targets = src.data?.targets || [];
    for (const t of targets) {
      const targetEv = bySeq.get(t.seq);
      if (!targetEv || (targetEv.type !== 'user/message' && targetEv.type !== 'tool/result')) continue;
      const msg = targetEv.type === 'user/message' ? targetEv.data : targetEv.data?.message;
      if (!msg || !Array.isArray(msg.content)) continue;
      const indexes = t.imageIndexes || [];
      let imageIndex = 0;
      for (let i = 0; i < msg.content.length && indexes.length; i++) {
        const b = msg.content[i];
        if (b && b.type === 'image') {
          if (indexes.includes(imageIndex)) msg.content[i] = { ...b, offloaded: true };
          imageIndex++;
        }
      }
    }
  }
  return clone;
}

export function rewriteAttachments(value, refMap) {
  function walk(node) {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (k === 'attachment' && v && typeof v === 'object' && typeof v.attachmentId === 'string' && refMap.has(v.attachmentId)) {
          out[k] = refMap.get(v.attachmentId);
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return node;
  }
  return walk(value);
}

/**
 * Deep-clone replacing exact string occurrences equal to an old session id.
 * Only exact whole-string matches are replaced (never substrings).
 */
export function rewriteSessionIds(value, idMap) {
  if (typeof value === 'string') return idMap.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => rewriteSessionIds(v, idMap));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = rewriteSessionIds(v, idMap);
    return out;
  }
  return value;
}

/**
 * True for auxiliary sessions that DSH hides from the normal sidebar:
 * subagent runs and side conversations. Rewind children stay visible as forks.
 * Accepts either a picker item ({origin,parentSession}) or a raw header.
 * Legacy manifests without an origin but with a parent link are treated as subagents.
 */
export function isAuxiliarySession(session) {
  if (!session || typeof session !== 'object') return false;
  const origin = session.origin ?? session.header?.origin;
  if (origin === 'subagent' || origin === 'side') return true;
  if (origin) return false;
  return Boolean(session.parentSession ?? session.header?.parentSession);
}

/**
 * Given selected session ids and a header-only listing (`{id, parentSession}`),
 * return every descendant (children, grandchildren, ...) not already selected,
 * in breadth-first order. Cycles and duplicate ids are tolerated.
 */
export function expandDescendantSessionIds(selectedIds, allSessions) {
  const childrenByParent = new Map();
  for (const s of Array.isArray(allSessions) ? allSessions : []) {
    if (!s || !s.id || !s.parentSession) continue;
    const parent = String(s.parentSession);
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(String(s.id));
  }
  const seen = new Set((selectedIds || []).map(String));
  const queue = [...seen];
  const added = [];
  for (let qi = 0; qi < queue.length; qi++) {
    for (const child of childrenByParent.get(queue[qi]) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      added.push(child);
      queue.push(child);
    }
  }
  return added;
}

export function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function safeFileStem(name, fallback = 'conversation') {
  const s = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[. ]+$/g, '');
  return s || fallback;
}

export function toPortablePath(targetRoot, absFilePath) {
  const rel = path.relative(targetRoot, absFilePath);
  return rel.split(path.sep).join('/');
}

export function isInsideDir(rootDir, candidateAbs) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidateAbs));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Strictly validate archive-relative path without renaming characters.
 * Rejects absolute paths, drive letters, `..` and NUL; normalizes `\` to `/`.
 */
export function validateArchiveRelPath(rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new Error('空路径');
  const n = rel.replace(/\\/g, '/');
  if (n.startsWith('/') || n.startsWith('//') || /^[A-Za-z]:/.test(n) || n.includes('\0')) {
    throw new Error(`非法归档路径：${rel}`);
  }
  const parts = n.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) {
    throw new Error(`路径穿越或非法段：${rel}`);
  }
  return parts.join('/');
}

/**
 * Ensure event `seq` values are 0..n-1 contiguous while remapping internal seq references.
 * Identity fast-path when already contiguous.
 */
export function normalizeEventSeqs(events) {
  const list = Array.isArray(events) ? events : [];
  let already = true;
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.seq !== i) { already = false; break; }
  }
  if (already) return list;
  const seqMap = new Map();
  list.forEach((ev, i) => { if (ev && typeof ev.seq === 'number') seqMap.set(ev.seq, i); });
  const remap = (v) => (typeof v === 'number' && seqMap.has(v) ? seqMap.get(v) : v);
  return list.map((ev, i) => {
    const next = { ...ev, seq: i };
    if (Array.isArray(ev.sourceEventSeqs)) next.sourceEventSeqs = ev.sourceEventSeqs.map(remap);
    if (ev.surfaceOp && typeof ev.surfaceOp === 'object') {
      next.surfaceOp = { ...ev.surfaceOp, startSeq: remap(ev.surfaceOp.startSeq), endSeq: remap(ev.surfaceOp.endSeq) };
    }
    if (ev.data && typeof ev.data === 'object') {
      if (ev.type === 'developer/message' && typeof ev.data.headerSeq === 'number' && seqMap.has(ev.data.headerSeq)) {
        next.data = { ...ev.data, headerSeq: seqMap.get(ev.data.headerSeq) };
      }
      if (ev.type === 'image/offload' && Array.isArray(ev.data.targets)) {
        next.data = { ...next.data, targets: ev.data.targets.map((t) => (t && typeof t.seq === 'number' ? { ...t, seq: remap(t.seq) } : t)) };
      }
    }
    return next;
  });
}

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, () => worker());
  await Promise.all(workers);
  return results;
}
