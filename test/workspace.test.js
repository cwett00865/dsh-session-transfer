// Service-level regression tests for "whole workspace" mode (listWorkspaces / export / inspect / import).
// Uses an in-memory mock of the DSH services; no real DSH instance or user data is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTransferService } from '../lib/service.js';

async function makeFixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dst-workspace-test-'));
  const wsA = path.join(root, 'alpha');
  const wsB = path.join(root, 'beta');
  await fsp.mkdir(path.join(wsA, 'src'), { recursive: true });
  await fsp.mkdir(path.join(wsA, 'node_modules', 'dep'), { recursive: true });
  await fsp.mkdir(path.join(wsA, '.git'), { recursive: true });
  await fsp.writeFile(path.join(wsA, 'README.md'), '# alpha\n');
  await fsp.writeFile(path.join(wsA, 'src', 'hello.txt'), 'hello alpha');
  await fsp.writeFile(path.join(wsA, 'node_modules', 'dep', 'index.js'), 'ignored');
  await fsp.writeFile(path.join(wsA, '.git', 'HEAD'), 'ignored');
  await fsp.mkdir(wsB, { recursive: true });
  await fsp.writeFile(path.join(wsB, 'note.md'), 'beta note');

  const snapshots = [
    { header: { id: 's-a1', cwd: wsA, createdAt: 1000 }, sizeBytes: 10 },
    { header: { id: 's-a2', cwd: wsA, createdAt: 2000 }, sizeBytes: 10 },
    { header: { id: 's-b1', cwd: wsB, createdAt: 3000 }, sizeBytes: 10 },
  ];
  const eventsById = {
    's-a1': [
      { seq: 0, type: 'session/title', data: { title: 'Alpha 一号对话' } },
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } },
    ],
    's-a2': [{ seq: 0, type: 'session/title', data: { title: 'Alpha 二号对话' } }],
    's-b1': [{ seq: 0, type: 'session/title', data: { title: 'Beta 对话' } }],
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
        const header = snapshots.find((s) => s.header.id === id).header;
        return { header, readEvents: async () => eventsById[id] };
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
  return { root, wsA, wsB, services, ctx, created, attached, snapshots };
}

test('listWorkspaces groups sessions by cwd and counts them', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const list = await svc.listWorkspaces();
    assert.equal(list.length, 2);
    assert.equal(list[0].path, fx.wsA);
    assert.equal(list[0].title, 'Alpha 工作区');
    assert.equal(list[0].sessionCount, 2);
    assert.deepEqual([...list[0].sessionIds].sort(), ['s-a1', 's-a2']);
    assert.equal(list[0].registered, true);
    assert.equal(list[1].sessionCount, 1);
    assert.deepEqual(list[1].sessionIds, ['s-b1']);
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('exportPackage with workspacePaths packs all sessions + workspace files; import restores them into a new directory', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const outPath = path.join(fx.root, 'pkg.zip');
    const result = await svc.exportPackage({
      workspacePaths: [fx.wsA],
      includeAttachments: false,
      includeWorkspaceFiles: true,
      outPath,
    });
    assert.equal(result.summary.mode, 'workspace');
    assert.equal(result.summary.sessionCount, 2);
    assert.deepEqual(result.summary.sessionTitles.sort(), ['Alpha 一号对话', 'Alpha 二号对话'].sort());
    assert.ok(result.downloadName.includes('工作区迁移包'), result.downloadName);
    assert.deepEqual(result.summary.workspaceTargets, [{ path: path.resolve(fx.wsA), title: 'alpha' }]);
    // workspace files: README.md + src/hello.txt only (.git / node_modules excluded)
    assert.equal(result.summary.workspaceFileCount, 2);

    const buf = await fsp.readFile(outPath);
    const info = svc.inspectPackage(buf);
    assert.equal(info.mode, 'workspace');
    assert.deepEqual(info.workspacePaths, [path.resolve(fx.wsA)]);
    assert.equal(info.sessions.length, 2);
    assert.equal(info.workspaceFileCount, 2);
    assert.equal(info.workspaceTargets[0].title, 'alpha');

    // Restore into a brand-new directory on "another machine" (same mock, different target path).
    const target = path.join(fx.root, 'restored-alpha');
    const imported = await svc.importPackage(buf, { targetPath: target, includeAttachments: false, includeWorkspaceFiles: true });
    assert.equal(imported.ok, true);
    assert.equal(imported.mode, 'workspace');
    assert.equal(imported.importedSessions.length, 2);
    assert.equal(imported.sessionFailures.length, 0);
    assert.equal(imported.workspaceFilesImported, 2);
    assert.equal(imported.workspaceFilesSkipped, 0);
    for (const s of imported.importedSessions) {
      assert.notEqual(s.newId, s.oldId);
      assert.equal(path.resolve(s.cwd), path.resolve(target));
    }
    assert.equal(await fsp.readFile(path.join(target, 'README.md'), 'utf8'), '# alpha\n');
    assert.equal(await fsp.readFile(path.join(target, 'src', 'hello.txt'), 'utf8'), 'hello alpha');
    assert.equal(fs.existsSync(path.join(target, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(target, '.git')), false);
    // New sessions were created with cwd = restored workspace, and attached to the registry workspace.
    assert.equal(fx.created.length, 2);
    for (const c of fx.created) assert.equal(path.resolve(c.meta.cwd), path.resolve(target));
    assert.equal(fx.attached.length, 2);
    // Non-destructive: exporting again and restoring into the same target must not overwrite the changed file.
    await fsp.writeFile(path.join(target, 'README.md'), 'locally edited');
    const second = await svc.importPackage(buf, { targetPath: target, includeAttachments: false, includeWorkspaceFiles: true });
    assert.equal(second.workspaceFilesImported, 2);
    assert.equal(second.workspaceFilesRenamed, 2);
    assert.equal(await fsp.readFile(path.join(target, 'README.md'), 'utf8'), 'locally edited');
    assert.equal(await fsp.readFile(path.join(target, 'README (1).md'), 'utf8'), '# alpha\n');
    assert.equal(await fsp.readFile(path.join(target, 'src', 'hello (1).txt'), 'utf8'), 'hello alpha');
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('explicit session export still works and is labelled sessions mode; empty workspace export is rejected', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const result = await svc.exportPackage({ sessionIds: ['s-b1'], includeAttachments: false, outPath: path.join(fx.root, 'one.zip') });
    assert.equal(result.summary.mode, 'sessions');
    assert.equal(result.summary.sessionCount, 1);
    assert.deepEqual(result.summary.workspaceTargets, []);
    const info = svc.inspectPackage(await fsp.readFile(result.filePath));
    assert.equal(info.mode, 'sessions');
    assert.deepEqual(info.workspacePaths, []);
    await assert.rejects(
      () => svc.exportPackage({ workspacePaths: [path.join(fx.root, 'no-such-workspace')], includeWorkspaceFiles: false }),
      /工作区里没有可导出的对话/,
    );
    await assert.rejects(() => svc.exportPackage({}), /请至少选择一个/);
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('workspace package can be merged into an EXISTING local workspace without recreating it or overwriting local files', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const outPath = path.join(fx.root, 'pkg.zip');
    await svc.exportPackage({ workspacePaths: [fx.wsA], includeAttachments: false, includeWorkspaceFiles: true, outPath });
    const buf = await fsp.readFile(outPath);

    // The destination workspace already exists on this machine with its own files and one conversation.
    await fsp.writeFile(path.join(fx.wsB, 'README.md'), 'beta readme');
    const imported = await svc.importPackage(buf, {
      targetPath: fx.wsB,
      includeAttachments: false,
      includeWorkspaceFiles: true,
      conflictPolicy: 'skip',
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.mode, 'workspace');
    assert.equal(imported.importedSessions.length, 2);
    assert.equal(imported.sessionFailures.length, 0);
    // The registry workspace at wsB is reused (resolveByPath), not recreated.
    assert.deepEqual(imported.workspacePaths.map((p) => path.resolve(p)), [path.resolve(fx.wsB)]);
    for (const s of imported.importedSessions) assert.equal(path.resolve(s.cwd), path.resolve(fx.wsB));
    assert.equal(fx.created.length, 2);
    for (const c of fx.created) assert.equal(path.resolve(c.meta.cwd), path.resolve(fx.wsB));
    assert.equal(fx.attached.length, 2);
    // Workspace files: existing local files are untouched; only new files are added.
    assert.equal(await fsp.readFile(path.join(fx.wsB, 'README.md'), 'utf8'), 'beta readme');
    assert.equal(await fsp.readFile(path.join(fx.wsB, 'note.md'), 'utf8'), 'beta note');
    assert.equal(await fsp.readFile(path.join(fx.wsB, 'src', 'hello.txt'), 'utf8'), 'hello alpha');
    assert.equal(fs.existsSync(path.join(fx.wsB, 'README (1).md')), false);
    assert.equal(imported.workspaceFilesImported, 1);
    assert.equal(imported.workspaceFilesSkipped, 1);
    assert.equal(imported.workspaceFilesRenamed, 0);
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});

test('ordinary single-conversation package can also be imported into a chosen existing workspace', async () => {
  const fx = await makeFixture();
  try {
    const svc = createTransferService(fx.ctx);
    const result = await svc.exportPackage({ sessionIds: ['s-b1'], includeAttachments: false, outPath: path.join(fx.root, 'one.zip') });
    const buf = await fsp.readFile(result.filePath);
    const info = svc.inspectPackage(buf);
    assert.equal(info.mode, 'sessions');
    // User picks the existing Alpha workspace as the destination for this conversation.
    const imported = await svc.importPackage(buf, { targetPath: fx.wsA, includeAttachments: false, conflictPolicy: 'skip' });
    assert.equal(imported.ok, true);
    assert.equal(imported.mode, 'sessions');
    assert.equal(imported.importedSessions.length, 1);
    assert.equal(path.resolve(imported.importedSessions[0].cwd), path.resolve(fx.wsA));
    assert.equal(fx.attached.length, 1);
    assert.equal(fx.created[0].meta.cwd, path.resolve(fx.wsA));
    assert.ok(fx.created[0].events.some((e) => e.type === 'session/title' && e.data && e.data.title === 'Beta 对话'));
    // Existing files in the chosen workspace are never touched by a conversation-only import.
    assert.equal(await fsp.readFile(path.join(fx.wsA, 'README.md'), 'utf8'), '# alpha\n');
    assert.equal(await fsp.readFile(path.join(fx.wsA, 'src', 'hello.txt'), 'utf8'), 'hello alpha');
    assert.deepEqual(imported.workspacePaths.map((p) => path.resolve(p)), [path.resolve(fx.wsA)]);
  } finally {
    await fsp.rm(fx.root, { recursive: true, force: true });
  }
});
