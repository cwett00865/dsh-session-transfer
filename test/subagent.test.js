// Regression tests for subagent hierarchy preservation (v0.4.0).
// Uses an in-memory mock of the DSH services; no real DSH instance or user data is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTransferService } from '../lib/service.js';
import { writeZipFile } from '../lib/zip.js';
import { isAuxiliarySession } from '../lib/core.js';

async function makeFixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dst-subagent-test-'));
  const wsA = path.join(root, 'alpha');
  const wsB = path.join(root, 'beta');
  await fsp.mkdir(wsA, { recursive: true });
  await fsp.mkdir(wsB, { recursive: true });

  const snapshots = [
    { header: { id: 'parent-1', cwd: wsA, createdAt: 1000, isSeeded: false, delegationDepth: 0 }, sizeBytes: 10 },
    { header: { id: 'child-1', cwd: wsA, createdAt: 2000, isSeeded: false, parentSession: 'parent-1', origin: 'subagent', delegationDepth: 1 }, sizeBytes: 10 },
    { header: { id: 'grandchild-1', cwd: wsA, createdAt: 3000, isSeeded: false, parentSession: 'child-1', origin: 'subagent', delegationDepth: 2 }, sizeBytes: 10 },
    { header: { id: 'other-root', cwd: wsB, createdAt: 4000, isSeeded: false, delegationDepth: 0 }, sizeBytes: 10 },
    { header: { id: 'orphan-1', cwd: wsB, createdAt: 5000, isSeeded: false, parentSession: 'missing-parent', origin: 'subagent', delegationDepth: 1 }, sizeBytes: 10 },
  ];
  const eventsById = {
    'parent-1': [
      { seq: 0, type: 'session/title', data: { title: '主对话' } },
      { seq: 1, type: 'subagent/catalog', data: { version: 3, childId: 'child-1', mode: 'continuable', name: 'logic-audit' } },
      { seq: 2, type: 'subagent-settled', data: { senderSessionId: 'child-1', status: 'completed' } },
    ],
    'child-1': [
      { seq: 0, type: 'session/title', data: { title: '子智能体一' } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent-1' }, content: [{ type: 'text', text: '审计后端' }] } },
    ],
    'grandchild-1': [
      { seq: 0, type: 'session/title', data: { title: '孙智能体' } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-1' }, content: [{ type: 'text', text: '复核' }] } },
      { seq: 2, type: 'custom/self', data: { selfSessionId: 'grandchild-1', note: 'unchanged' } },
    ],
    'other-root': [{ seq: 0, type: 'session/title', data: { title: 'Beta 主对话' } }],
    'orphan-1': [
      { seq: 0, type: 'session/title', data: { title: '失联的子智能体' } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'missing-parent' }, content: [{ type: 'text', text: '孤儿任务' }] } },
    ],
  };

  const created = [];
  const attached = [];
  const services = {
    sessionPersistence: {
      flush: async () => {},
      list: async () => snapshots,
      stat: async () => undefined,
    },
    sessionData: {
      open: async (id) => {
        const snap = snapshots.find((s) => s.header.id === id);
        if (!snap) throw new Error(`session not found: ${id}`);
        return { header: snap.header, readEvents: async () => eventsById[id] || [] };
      },
      create: async (id, meta, opts) => {
        created.push({ id, meta, events: opts.seed });
        return { flush: async () => {}, close: async () => {} };
      },
    },
    workspaceRegistry: {
      list: () => [
        { id: 'w-alpha', path: wsA, title: 'Alpha 工作区' },
        { id: 'w-beta', path: wsB, title: 'Beta 工作区' },
      ],
      resolveByPath: async () => ({ attachSession: async (id) => attached.push(id) }),
    },
  };
  const ctx = { get: (name) => services[name], logger: { info() {}, warn() {}, error() {} } };
  return { root, wsA, wsB, snapshots, eventsById, ctx, created, attached };
}

test('exporting a parent conversation automatically bundles all descendant subagent sessions', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    // Sidebar/workspace listings must count only independent conversations; hidden subagents are reported separately.
    const listed = await svc.listWorkspaces();
    const alpha = listed.find((w) => w.path === fx.wsA);
    const beta = listed.find((w) => w.path === fx.wsB);
    assert.equal(alpha.sessionCount, 1);
    assert.equal(alpha.subagentCount, 2);
    assert.deepEqual(alpha.sessionIds, ['parent-1']);
    assert.equal(beta.sessionCount, 1);
    assert.equal(beta.subagentCount, 1);
    assert.deepEqual(beta.sessionIds, ['other-root']);
    const outPath = path.join(fx.root, 'parent.zip');
    const r = await svc.exportPackage({ sessionIds: ['parent-1'], includeAttachments: false, outPath });
    assert.equal(r.summary.mode, 'sessions');
    assert.equal(r.summary.sessionCount, 3);
    assert.deepEqual(r.summary.sessionTitles, ['主对话', '子智能体一', '孙智能体']);
    assert.equal(r.summary.subagentCount, 2);
    assert.equal(r.summary.autoIncludedSubagentCount, 2);
    assert.equal(r.summary.detachedSubagentCount, 0);

    const info = svc.inspectPackage(await fsp.readFile(r.filePath));
    assert.equal(info.sessions.length, 3);
    assert.equal(info.subagentCount, 2);
    assert.equal(info.detachedSubagentCount, 0);
    const byId = new Map(info.sessions.map((s) => [s.id, s]));
    assert.equal(byId.get('parent-1').parentSession, null);
    assert.equal(byId.get('parent-1').origin, null);
    assert.equal(byId.get('child-1').parentSession, 'parent-1');
    assert.equal(byId.get('child-1').origin, 'subagent');
    assert.equal(byId.get('child-1').delegationDepth, 1);
    assert.equal(byId.get('grandchild-1').parentSession, 'child-1');
    assert.equal(byId.get('grandchild-1').delegationDepth, 2);

    // Opt-out keeps the old "only exactly what was selected" behaviour.
    const single = await svc.exportPackage({ sessionIds: ['parent-1'], includeAttachments: false, includeSubagents: false, outPath: path.join(fx.root, 'single.zip') });
    assert.equal(single.summary.sessionCount, 1);
    assert.equal(single.summary.autoIncludedSubagentCount, 0);
    assert.equal(svc.inspectPackage(await fsp.readFile(single.filePath)).subagentCount, 0);

    // "Only independent conversations": a workspace export leaves out every subagent/side session.
    const onlyRoots = await svc.exportPackage({ workspacePaths: [fx.wsA], includeAttachments: false, includeSubagents: false, outPath: path.join(fx.root, 'roots-only.zip') });
    assert.equal(onlyRoots.summary.sessionCount, 1);
    assert.equal(onlyRoots.summary.subagentCount, 0);
    assert.equal(onlyRoots.summary.excludedSubagentCount, 0);
    assert.equal(onlyRoots.summary.includeSubagents, false);
    const rootsInfo = svc.inspectPackage(await fsp.readFile(onlyRoots.filePath));
    assert.equal(rootsInfo.subagentCount, 0);
    assert.equal(rootsInfo.conversationCount, 1);
    assert.deepEqual(rootsInfo.sessions.map((s) => s.id), ['parent-1']);

    // Explicitly selecting only a subagent while in roots-only mode is refused with a clear message.
    await assert.rejects(
      svc.exportPackage({ sessionIds: ['child-1'], includeAttachments: false, includeSubagents: false, outPath: path.join(fx.root, 'only-child.zip') }),
      /只导出独立对话/,
    );
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('auxiliary classification keeps rewind forks independent while side/subagent sessions stay hidden', () => {
  assert.equal(isAuxiliarySession({ origin: 'subagent', parentSession: 'p' }), true);
  assert.equal(isAuxiliarySession({ origin: 'side', parentSession: 'p' }), true);
  assert.equal(isAuxiliarySession({ parentSession: 'p' }), true);
  assert.equal(isAuxiliarySession({ origin: 'rewind', parentSession: 'p' }), false);
  assert.equal(isAuxiliarySession({ id: 'root' }), false);
});

test('importing a workspace package restores subagent hierarchy with fresh ids and rewrites cross-session references', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const outPath = path.join(fx.root, 'alpha.zip');
    const r = await svc.exportPackage({ workspacePaths: [fx.wsA], includeAttachments: false, outPath });
    assert.equal(r.summary.mode, 'workspace');
    assert.equal(r.summary.sessionCount, 3);
    assert.equal(r.summary.subagentCount, 2);
    const buf = await fsp.readFile(r.filePath);

    const target = path.join(fx.root, 'restored-alpha');
    const imp = await svc.importPackage(buf, { targetPath: target, includeAttachments: false });
    assert.equal(imp.ok, true);
    assert.equal(imp.importedSessions.length, 3);
    assert.equal(imp.sessionFailures.length, 0);
    assert.equal(imp.subagentLinkedCount, 2);
    assert.equal(imp.subagentPromotedCount, 0);
    assert.equal(imp.subagentDetachedCount, 0);
    assert.equal(imp.conversationCount, 1);
    assert.deepEqual(imp.warnings, []);

    const byOld = new Map(imp.importedSessions.map((s) => [s.oldId, s]));
    for (const s of imp.importedSessions) {
      assert.notEqual(s.newId, s.oldId);
      assert.equal(path.resolve(s.cwd), path.resolve(target));
    }
    assert.equal(byOld.get('parent-1').parentNewId, null);
    assert.equal(byOld.get('parent-1').isSubagent, false);
    assert.equal(byOld.get('parent-1').promotedToRoot, false);
    assert.equal(byOld.get('child-1').parentNewId, byOld.get('parent-1').newId);
    assert.equal(byOld.get('child-1').isSubagent, true);
    assert.equal(byOld.get('child-1').delegationDepth, 1);
    assert.equal(byOld.get('grandchild-1').parentNewId, byOld.get('child-1').newId);
    assert.equal(byOld.get('grandchild-1').delegationDepth, 2);

    const createdById = new Map(fx.created.map((c) => [c.id, c]));
    assert.equal(fx.created.length, 3);
    const newParent = byOld.get('parent-1').newId;
    const newChild = byOld.get('child-1').newId;
    const newGrand = byOld.get('grandchild-1').newId;
    assert.equal(new Set([newParent, newChild, newGrand]).size, 3);

    // Root session stays a plain root.
    const rootMeta = createdById.get(newParent).meta;
    assert.equal('parentSession' in rootMeta, false);
    assert.equal('origin' in rootMeta, false);
    assert.equal('delegationDepth' in rootMeta, false);
    // Child and grandchild are re-created as subagent sessions pointing at the NEW ids.
    const childMeta = createdById.get(newChild).meta;
    assert.equal(childMeta.parentSession, newParent);
    assert.equal(childMeta.origin, 'subagent');
    assert.equal(childMeta.delegationDepth, 1);
    const grandMeta = createdById.get(newGrand).meta;
    assert.equal(grandMeta.parentSession, newChild);
    assert.equal(grandMeta.origin, 'subagent');
    assert.equal(grandMeta.delegationDepth, 2);

    // Parent events: catalog childId + settled senderSessionId point at the new child id.
    const parentEvents = createdById.get(newParent).events;
    assert.equal(parentEvents[1].data.childId, newChild);
    assert.equal(parentEvents[2].data.senderSessionId, newChild);
    assert.equal(JSON.stringify(parentEvents).includes('child-1'), false);
    // Child relay message points at the new parent id.
    const childEvents = createdById.get(newChild).events;
    assert.equal(childEvents[1].data.source.senderSessionId, newParent);
    assert.equal(JSON.stringify(childEvents).includes('parent-1'), false);
    // Grandchild relay message points at the new child id; own id and unrelated strings are handled correctly.
    const grandEvents = createdById.get(newGrand).events;
    assert.equal(grandEvents[1].data.source.senderSessionId, newChild);
    assert.equal(grandEvents[2].data.selfSessionId, newGrand);
    assert.equal(grandEvents[2].data.note, 'unchanged');

    assert.equal(fx.attached.length, 3);
    assert.deepEqual([...fx.attached].sort(), [newParent, newChild, newGrand].sort());
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('subagent whose parent is not in the package stays a hidden subagent with its original depth', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const r = await svc.exportPackage({ sessionIds: ['orphan-1'], includeAttachments: false, outPath: path.join(fx.root, 'orphan.zip') });
    assert.equal(r.summary.sessionCount, 1);
    assert.equal(r.summary.subagentCount, 1);
    assert.equal(r.summary.detachedSubagentCount, 1);
    const info = svc.inspectPackage(await fsp.readFile(r.filePath));
    assert.equal(info.subagentCount, 1);
    assert.equal(info.detachedSubagentCount, 1);
    assert.equal(info.sessions[0].parentSession, 'missing-parent');
    assert.equal(info.sessions[0].origin, 'subagent');

    const target = path.join(fx.root, 'restored-beta');
    const imp = await svc.importPackage(await fsp.readFile(r.filePath), { targetPath: target, includeAttachments: false });
    assert.equal(imp.ok, true);
    assert.equal(imp.importedSessions.length, 1);
    assert.equal(imp.subagentLinkedCount, 0);
    assert.equal(imp.subagentDetachedCount, 1);
    assert.equal(imp.subagentPromotedCount, 0);
    assert.equal(imp.conversationCount, 0);
    assert.equal(imp.importedSessions[0].promotedToRoot, false);
    assert.equal(imp.importedSessions[0].isSubagent, true);
    assert.equal(imp.importedSessions[0].parentNewId, null);
    assert.equal(imp.importedSessions[0].delegationDepth, 1);
    assert.equal(imp.warnings.length, 1);
    assert.match(imp.warnings[0], /子智能体/);
    assert.match(imp.warnings[0], /隐藏/);
    assert.doesNotMatch(imp.warnings[0], /作为独立对话/);

    const c = fx.created[0];
    assert.equal(path.resolve(c.meta.cwd), path.resolve(target));
    assert.equal('parentSession' in c.meta, false);
    assert.equal(c.meta.origin, 'subagent');
    assert.equal(c.meta.delegationDepth, 1);
    // No mapping exists for a parent outside the package, so the stale reference is left untouched.
    assert.equal(c.events[1].data.source.senderSessionId, 'missing-parent');
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('exporting a subagent itself keeps its own descendants, original depths and hidden identity', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const r = await svc.exportPackage({ sessionIds: ['child-1'], includeAttachments: false, outPath: path.join(fx.root, 'child.zip') });
    assert.equal(r.summary.sessionCount, 2);
    assert.equal(r.summary.subagentCount, 2);
    assert.equal(r.summary.autoIncludedSubagentCount, 1);
    assert.equal(r.summary.detachedSubagentCount, 1);

    const imp = await svc.importPackage(await fsp.readFile(r.filePath), { targetPath: path.join(fx.root, 'restored-child'), includeAttachments: false });
    assert.equal(imp.importedSessions.length, 2);
    assert.equal(imp.subagentLinkedCount, 1);
    assert.equal(imp.subagentDetachedCount, 1);
    assert.equal(imp.subagentPromotedCount, 0);
    assert.equal(imp.conversationCount, 0);
    const byOld = new Map(imp.importedSessions.map((s) => [s.oldId, s]));
    assert.equal(byOld.get('child-1').promotedToRoot, false);
    assert.equal(byOld.get('child-1').isSubagent, true);
    assert.equal(byOld.get('child-1').parentNewId, null);
    assert.equal(byOld.get('child-1').delegationDepth, 1);
    assert.equal(byOld.get('grandchild-1').parentNewId, byOld.get('child-1').newId);
    assert.equal(byOld.get('grandchild-1').delegationDepth, 2);

    const createdById = new Map(fx.created.map((c) => [c.id, c]));
    const detached = createdById.get(byOld.get('child-1').newId);
    assert.equal('parentSession' in detached.meta, false);
    assert.equal(detached.meta.origin, 'subagent');
    assert.equal(detached.meta.delegationDepth, 1);
    const grand = createdById.get(byOld.get('grandchild-1').newId);
    assert.equal(grand.meta.parentSession, byOld.get('child-1').newId);
    assert.equal(grand.meta.origin, 'subagent');
    assert.equal(grand.meta.delegationDepth, 2);
    assert.equal(grand.events[1].data.source.senderSessionId, byOld.get('child-1').newId);
    assert.equal(imp.warnings.length, 1);
    assert.match(imp.warnings[0], /隐藏/);
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('legacy package without hierarchy fields still imports flat (backward compatible)', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const legacyManifest = {
      kind: 'dsh-session-transfer',
      formatVersion: 1,
      mode: 'sessions',
      exportedAt: new Date().toISOString(),
      options: { includeAttachments: false, includeWorkspaceFiles: false, workspaceMode: false },
      workspaceTargets: [],
      sessions: [{ id: 'child-1', file: 'sessions/0.json', title: '旧包里的子会话', cwd: fx.wsA, createdAt: 2000, eventCount: 2, agentPreset: null }],
      workspaces: [{ index: 0, path: fx.wsA }],
      attachments: [],
      attachmentErrors: 0,
      workspaceFiles: { files: [], skippedCount: 0, totalBytes: 0, truncated: false },
    };
    const zip = await writeZipFile([
      { name: 'manifest.json', data: JSON.stringify(legacyManifest), compress: true },
      { name: 'sessions/0.json', data: JSON.stringify({ id: 'child-1', events: fx.eventsById['child-1'] }), compress: true },
    ], path.join(fx.root, 'legacy.zip'));
    const buf = await fsp.readFile(zip.filePath);
    const info = svc.inspectPackage(buf);
    assert.equal(info.subagentCount, 0);
    assert.equal(info.detachedSubagentCount, 0);
    assert.equal(info.sessions[0].parentSession, null);

    const imp = await svc.importPackage(buf, { targetPath: path.join(fx.root, 'restored-legacy'), includeAttachments: false });
    assert.equal(imp.importedSessions.length, 1);
    assert.equal(imp.subagentLinkedCount, 0);
    assert.equal(imp.subagentPromotedCount, 0);
    assert.deepEqual(imp.warnings, []);
    const c = fx.created[0];
    assert.equal('parentSession' in c.meta, false);
    assert.equal('origin' in c.meta, false);
    assert.equal('delegationDepth' in c.meta, false);
    assert.equal(c.events[1].data.source.senderSessionId, 'parent-1');
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});
