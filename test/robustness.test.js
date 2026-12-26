// Robustness regressions for v0.4.2: .github retention, workspace root packing,
// missing attachment placeholder refs (image/offload safe), vanished files on export,
// upload retry & concurrent import dedupe, repeatable streaming download, compact tool output.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createTransferService } from '../lib/service.js';
import { writeZipFile } from '../lib/zip.js';
import { normalizeEventSeqs, replaceUnresolvedAttachments } from '../lib/core.js';
import { apply as applyHost } from '../index.js';

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

function makeMockHost() {
  const sessions = new Map();
  const workspaces = [];
  const attStore = new Map(); // attachmentId -> { kind, data, ref }
  const tools = new Map();
  const routes = [];
  const stats = { listCalls: 0 };

  attStore.set('sha256:img-src', { kind: 'image', data: PNG_1PX, ref: { attachmentId: 'sha256:img-src', mediaType: 'image/png', width: 1, height: 1, bytes: PNG_1PX.length } });

  function defaultEvents(id, cwd, withImage = false) {
    const content = [{ type: 'text', text: 'hello ' + id }];
    if (withImage) content.push({ type: 'image', attachment: { attachmentId: 'sha256:img-src', mediaType: 'image/png', width: 1, height: 1, bytes: PNG_1PX.length } });
    return [
      { type: 'turn/start', seq: 0, time: 1700000000000, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 1700000000001, surfaceOp: 'append', data: { turn: 1, content, role: 'user', id: 'm-' + id, source: { kind: 'user' } } },
      { type: 'session/title', seq: 2, time: 1700000000002, data: { title: `会话-${id}` } },
      { type: 'turn/end', seq: 3, time: 1700000000003, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
  }

  function addSession(id, meta = {}, events) {
    const header = {
      version: 4, id, createdAt: meta.createdAt || 1700000000000, cwd: meta.cwd || 'D:/ws-a', isSeeded: false,
      ...(meta.origin ? { origin: meta.origin } : {}),
      ...(meta.parentSession ? { parentSession: meta.parentSession } : {}),
      ...(meta.delegationDepth !== undefined ? { delegationDepth: meta.delegationDepth } : {}),
    };
    const evs = events || defaultEvents(id, header.cwd);
    sessions.set(id, { header, events: evs });
    return { header, events: evs };
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { return fn(); },
    get(name) { return this[name]; },
    sessionPersistence: {
      async list() { stats.listCalls++; await new Promise((r) => setTimeout(r, 15)); return [...sessions.values()].map((s) => ({ header: s.header, sizeBytes: 100 })); },
      async stat(id) { return sessions.get(String(id))?.header; },
      async flush() {},
    },
    sessionData: {
      async open(id) {
        const s = sessions.get(String(id));
        if (!s) throw new Error('not found ' + id);
        return { header: s.header, readEvents: async (off = 0) => s.events.slice(off) };
      },
      async create(id, meta, opts = {}) {
        if (sessions.has(id)) throw new Error('exists ' + id);
        const header = { version: 4, id, ...meta };
        const entry = { header, events: structuredClone(opts.seed || []) };
        sessions.set(id, entry);
        return { header, flush: async () => {}, close: async () => {} };
      },
    },
    workspaceRegistry: {
      list: () => workspaces.map((w) => ({ id: w.id, path: w.path, title: w.title })),
      async resolveByPath(p) { const k = path.resolve(p).toLowerCase(); return workspaces.find((w) => path.resolve(w.path).toLowerCase() === k); },
      async create(p, title) {
        const w = { id: 'w' + (workspaces.length + 1), path: path.resolve(p), title, attached: [], attachSession: async (sid) => { w.attached.push(sid); } };
        workspaces.push(w);
        return w;
      },
    },
    attachments: {
      async readImage(ref) {
        const a = attStore.get(ref?.attachmentId);
        if (!a || a.kind !== 'image') throw new Error('ATTACHMENT_NOT_FOUND');
        return { ref: a.ref, data: a.data };
      },
      async readFileStream(ref) {
        const a = attStore.get(ref?.attachmentId);
        if (!a || a.kind !== 'file') throw new Error('ATTACHMENT_NOT_FOUND');
        const b = a.data;
        return (async function* () { yield b; })();
      },
      async saveImage(input) {
        const h = crypto.createHash('sha256').update(input.data).digest('hex');
        const ref = { attachmentId: `sha256:${h}`, mediaType: 'image/png', bytes: input.data.length, width: 1, height: 1 };
        attStore.set(ref.attachmentId, { kind: 'image', data: Buffer.from(input.data), ref });
        return ref;
      },
      async saveFile(input) {
        const h = crypto.createHash('sha256').update(input.data).digest('hex');
        const ref = { attachmentId: `sha256:${h}`, bytes: input.data.length, name: input.name || 'file.bin' };
        attStore.set(ref.attachmentId, { kind: 'file', data: Buffer.from(input.data), ref });
        return ref;
      },
    },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    inject(names, cb) {
      if (names.includes('webServer')) cb({ effect: (fn) => fn(), webServer: { register(r) { routes.push(r); return () => {}; } } });
      if (names.includes('tools')) cb(ctx);
      return { dispose() {} };
    },
  };
  return { ctx, sessions, workspaces, attStore, tools, routes, stats, addSession };
}

async function serveRoutes(routes) {
  const server = http.createServer((req, res) => {
    const r = routes.find((rt) => (req.url || '').startsWith(rt.path));
    if (!r) { res.writeHead(404); res.end(); return; }
    r.handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function listAllFiles(dir) {
  const out = [];
  async function w(d, rel) {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await w(path.join(d, e.name), r);
      else out.push(r);
    }
  }
  await w(dir, '');
  return out.sort();
}

test('v0.4.2 workspace export keeps .github and packs from workspace root when session cwd is a subdir', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-r-ws-'));
  try {
    const wsRoot = path.join(tmp, 'repo');
    await fs.mkdir(path.join(wsRoot, '.github', 'workflows'), { recursive: true });
    await fs.mkdir(path.join(wsRoot, 'src'), { recursive: true });
    await fs.writeFile(path.join(wsRoot, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    await fs.writeFile(path.join(wsRoot, 'README.md'), 'root readme');
    await fs.writeFile(path.join(wsRoot, 'src', 'app.js'), 'console.log(1)');
    const src = makeMockHost();
    src.addSession('s-sub', { cwd: path.join(wsRoot, 'src') }); // session cwd is a subdirectory of the workspace
    src.ctx.workspaceRegistry.list = () => [{ id: 'w1', path: wsRoot, title: 'repo' }];

    const zipPath = path.join(tmp, 'w.zip');
    await createTransferService(src.ctx).exportPackage({ workspacePaths: [wsRoot], includeWorkspaceFiles: true, outPath: zipPath });

    const dst = makeMockHost();
    const target = path.join(tmp, 'restored');
    const r = await createTransferService(dst.ctx).importPackageFile(zipPath, { targetPath: target });
    assert.equal(r.importedSessions.length, 1);
    assert.equal(r.sessionFailures.length, 0);
    const files = await listAllFiles(target);
    assert.ok(files.includes('.github/workflows/ci.yml'), `.github/workflows/ci.yml missing: ${files.join(',')}`);
    assert.ok(files.includes('README.md'));
    assert.ok(files.includes('src/app.js'));
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test('v0.4.2 writeZipFile skips vanishing workspace files and export records them instead of aborting', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-r-skip-'));
  try {
    const skipped = [];
    await writeZipFile([
      { name: 'ok.txt', data: 'hello' },
      { name: 'gone.txt', filePath: path.join(tmp, 'missing.txt'), onSkip: (i) => skipped.push(i) },
    ], path.join(tmp, 'a.zip'));
    assert.equal(skipped.length, 1);

    const ws = path.join(tmp, 'ws');
    await fs.mkdir(ws, { recursive: true });
    for (let i = 0; i < 800; i++) await fs.writeFile(path.join(ws, `f${String(i).padStart(4, '0')}.txt`), 'x');
    const h = makeMockHost();
    h.addSession('s1', { cwd: ws });
    const svc = createTransferService(h.ctx);
    const exportP = svc.exportPackage({ workspacePaths: [ws], includeWorkspaceFiles: true, outPath: path.join(tmp, 'ws.zip') });
    for (let ms = 1; ms < 120; ms += 2) setTimeout(() => fs.rm(path.join(ws, 'f0000.txt'), { force: true }), ms);
    const res = await exportP; // must not throw
    assert.ok(res.summary.workspaceFileCount < 800, 'skipped file should be reflected in workspaceFileCount');
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test('v0.4.2 unresolved attachment placeholders keep image block types (image/offload safe)', () => {
  const events = [
    { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'a' }, { type: 'image', attachment: { attachmentId: 'sha256:missing', mediaType: 'image/png' } }] } },
    { type: 'image/offload', seq: 1, time: 2, data: { targets: [{ seq: 0, imageIndexes: [0] }] } },
  ];
  const ph = { attachmentId: 'sha256:placeholder', mediaType: 'image/png', width: 1, height: 1, bytes: 70 };
  const out = replaceUnresolvedAttachments(events, new Map(), { image: ph });
  assert.equal(out.replacedCount, 1);
  const block = out.events[0].data.content[1];
  assert.equal(block.type, 'image', 'image block type must stay image so later image/offload finds index 0');
  assert.equal(block.attachment.attachmentId, 'sha256:placeholder');
  assert.equal(out.events.length, 2);
});

test('v0.4.2 import without attachments or with partial attachment failure never leaves dead refs', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-r-att-'));
  try {
    for (const mode of ['no-import', 'partial']) {
      const src = makeMockHost();
      // two images: img-src (present) and img-missing (absent on source disk -> export error too)
      const id = 's-' + mode;
      const evs = src.defaultEvents ? src.defaultEvents() : null;
      src.addSession(id, { cwd: 'D:/w' });
      const entry = src.sessions.get(id);
      entry.events = [
        { type: 'turn/start', seq: 0, time: 1700000000000, data: { turn: 1 } },
        { type: 'user/message', seq: 1, time: 1700000000001, surfaceOp: 'append', data: { turn: 1, role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }, { type: 'image', attachment: { attachmentId: 'sha256:img-src', mediaType: 'image/png', width: 1, height: 1, bytes: PNG_1PX.length } }, { type: 'image', attachment: { attachmentId: 'sha256:img-gone', mediaType: 'image/png', width: 1, height: 1, bytes: 100 } }] } },
      ];
      const zp = path.join(tmp, mode + '.zip');
      await createTransferService(src.ctx).exportPackage({ sessionIds: [id], outPath: zp });

      const dst = makeMockHost();
      if (mode === 'partial') {
        // Make target's saveImage fail for source image bytes? Keep all succeed except img-gone already failed export -> missing on import
      }
      const r = await createTransferService(dst.ctx).importPackageFile(zp, { targetPath: path.join(tmp, mode + '-out'), includeAttachments: mode !== 'no-import' });
      assert.equal(r.importedSessions.length, 1);
      const impEv = dst.sessions.get(r.importedSessions[0].newId).events;
      const blocks = impEv[1].data.content.filter((b) => b.type === 'image');
      assert.equal(blocks.length, 2, 'image block count preserved');
      for (const b of blocks) {
        // Must resolve locally on target (either original imported or placeholder ref saved on target)
        const ref = await dst.ctx.attachments.readImage(b.attachment);
        assert.ok(ref.data.length > 0);
      }
    }
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test('v0.4.2 normalizeEventSeqs remaps developer headerSeq and image/offload targets', () => {
  const out = normalizeEventSeqs([
    { type: 'request/header', seq: 10, time: 1, data: {} },
    { type: 'developer/message', seq: 20, time: 2, data: { headerSeq: 10 }, surfaceOp: 'append' },
    { type: 'image/offload', seq: 30, time: 3, data: { targets: [{ seq: 20, imageIndexes: [0] }] } },
  ]);
  assert.equal(out[1].data.headerSeq, 0);
  assert.equal(out[2].data.targets[0].seq, 1);
});

test('v0.4.2 HTTP upload retry after failed import, double-submit guard, and repeatable streaming download', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-r-http-'));
  const h = makeMockHost();
  h.addSession('s-http', { cwd: 'D:/ws-http' });
  applyHost(h.ctx);
  const { server, base } = await serveRoutes(h.routes);
  try {
    const exp = await fetch(`${base}/session-transfer/api/export`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionIds: ['s-http'] }) }).then((r) => r.json());
    assert.equal(exp.ok, true);
    const d1 = await fetch(`${base}${exp.value.downloadUrl}`);
    assert.equal(d1.status, 200);
    const zipBuf = Buffer.from(await d1.arrayBuffer());
    assert.ok(zipBuf.length > 100);
    const d2 = await fetch(`${base}${exp.value.downloadUrl}`);
    assert.equal(d2.status, 200, 'second download within TTL must succeed');
    assert.deepEqual(Buffer.from(await d2.arrayBuffer()), zipBuf, 'repeat download bytes identical');
    const up = await fetch(`${base}/session-transfer/api/inspect`, { method: 'POST', body: zipBuf }).then((r) => r.json());
    const token = up.value.uploadToken;
    const fileAsDir = path.join(tmp, 'regular-file');
    await fs.writeFile(fileAsDir, 'x');
    const bad = await fetch(`${base}/session-transfer/api/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadToken: token, targetPath: fileAsDir }) }).then((r) => r.json());
    assert.equal(bad.ok, false);
    const retry = await fetch(`${base}/session-transfer/api/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadToken: token, targetPath: path.join(tmp, 'valid-dir') }) }).then((r) => r.json());
    assert.equal(retry.ok, true, 'retry after fixing targetPath must succeed: ' + retry.error);

    // Concurrent duplicate import on a fresh token -> only one succeeds
    const up2 = await fetch(`${base}/session-transfer/api/inspect`, { method: 'POST', body: zipBuf }).then((r) => r.json());
    const t2 = up2.value.uploadToken;
    const [a, b] = await Promise.all([
      fetch(`${base}/session-transfer/api/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadToken: t2, targetPath: path.join(tmp, 'c1') }) }).then((r) => r.json()),
      fetch(`${base}/session-transfer/api/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uploadToken: t2, targetPath: path.join(tmp, 'c2') }) }).then((r) => r.json()),
    ]);
    assert.equal([a, b].filter((x) => x.ok).length, 1, 'concurrent double import must import only once');
    assert.equal(h.sessions.size, 3, '1 original + 2 imported (one per successful import), no duplicate batch');
  } finally { server.close(); await fs.rm(tmp, { recursive: true, force: true }); }
});

test('v0.4.2 session_import tool output is compact and picker listing coalesces concurrent scans', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-r-tool-'));
  try {
    const h = makeMockHost();
    h.addSession('root-s', { cwd: 'D:/ws-tool' });
    for (let i = 0; i < 15; i++) h.addSession(`sub-${i}`, { cwd: 'D:/ws-tool', origin: 'subagent', parentSession: 'root-s', delegationDepth: 1 });
    applyHost(h.ctx);
    const svc = createTransferService(h.ctx);
    const zp = path.join(tmp, 't.zip');
    await svc.exportPackage({ sessionIds: ['root-s'], includeSubagents: true, outPath: zp });

    const freshSvc = createTransferService(h.ctx);
    const before = h.stats.listCalls;
    await Promise.all([freshSvc.listSessionsForPicker(), freshSvc.listWorkspaces(), freshSvc.listSessionsForPicker()]);
    assert.equal(h.stats.listCalls - before, 1, 'concurrent listing should share one scan');

    const res = JSON.parse(await h.tools.get('session_import').execute({ file_path: zp, target_path: path.join(tmp, 'out') }, {}).then((r) => r.text));
    assert.equal(res.conversationCount, 1);
    assert.equal(res.subagentTotalCount, 15);
    assert.equal(res.importedConversations.length, 1);
    assert.ok(!res.importedSessions, 'hidden subagent detail list is not dumped to the model');
    assert.match(res.hint, /1 个独立新对话/);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test('v0.4.2 image/offload events are materialized only when target lacks the projection', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-r-off-'));
  try {
    const src = makeMockHost();
    src.addSession('s-off', { cwd: 'D:/w' });
    src.sessions.get('s-off').events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 2, surfaceOp: 'append', data: { turn: 1, role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'sha256:img-src', mediaType: 'image/png', width: 1, height: 1, bytes: PNG_1PX.length } }] } },
      { type: 'image/offload', seq: 2, time: 3, data: { targets: [{ seq: 1, imageIndexes: [0] }] } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const zp = path.join(tmp, 'off.zip');
    await createTransferService(src.ctx).exportPackage({ sessionIds: ['s-off'], outPath: zp });

    // Target WITH projection registered -> keep image/offload events untouched
    const dstKeep = makeMockHost();
    dstKeep.ctx.sessions = { messageProjections: [{ type: 'image/offload', project() { return new Map(); } }] };
    const r1 = await createTransferService(dstKeep.ctx).importPackageFile(zp, { targetPath: path.join(tmp, 'keep') });
    assert.equal(r1.importedSessions.length, 1);
    assert.ok(dstKeep.sessions.get(r1.importedSessions[0].newId).events.some((e) => e.type === 'image/offload'));

    // Target WITHOUT projection registered -> materialize offloaded:true and drop projection events
    const dstMat = makeMockHost();
    dstMat.ctx.sessions = { messageProjections: [] };
    const r2 = await createTransferService(dstMat.ctx).importPackageFile(zp, { targetPath: path.join(tmp, 'mat') });
    assert.equal(r2.importedSessions.length, 1);
    const evs = dstMat.sessions.get(r2.importedSessions[0].newId).events;
    assert.ok(!evs.some((e) => e.type === 'image/offload'));
    assert.equal(evs.find((e) => e.type === 'user/message').data.content[0].offloaded, true);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
