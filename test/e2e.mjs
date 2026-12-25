// End-to-end cross-machine simulation using two isolated DSH web instances (homeA -> homeB).
// Run: node test/e2e.mjs   (uses ELECTRON_RUN_AS_NODE=1 on DeepSeek Harness.exe to run bundled dsh CLI)
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(__dirname, '..');
const fixtureDir = path.join(__dirname, 'e2e-fixture');

const ELECTRON_EXE = process.env.DSH_ELECTRON_EXE || 'D:\\DSH\\DSH\\DeepSeek Harness.exe';
const DSH_BIN = process.env.DSH_BIN || 'D:\\DSH\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js';
const NODE_DIR = process.env.NODE_DIR || 'D:\\DSH\\home\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin';
const PNPM_MJS = process.env.PNPM_MJS || 'D:\\DSH\\home\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\pnpm\\bin\\pnpm.mjs';

const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dst-e2e-'));
const binDir = path.join(runRoot, 'bin');
await fs.mkdir(binDir, { recursive: true });
await fs.writeFile(path.join(binDir, 'pnpm.cmd'), `@echo off\r\n"${path.join(NODE_DIR, 'node.exe')}" "${PNPM_MJS}" %*\r\n`);

const baseEnv = {
  ...process.env,
  PATH: `${binDir};${NODE_DIR};${process.env.PATH || ''}`,
};

function runDshCli(dshHome, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(ELECTRON_EXE, [DSH_BIN, ...args], {
      env: { ...baseEnv, DSH_HOME: dshHome, ELECTRON_RUN_AS_NODE: '1' },
      cwd: runRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('exit', (code) => code === 0 ? resolve(out + err) : reject(new Error(`dsh ${args.join(' ')} exited ${code}:\n${out}\n${err}`)));
  });
}

import fsSync from 'node:fs';
const children = [];
const authState = new Map(); // port -> { logPath, cookie }
async function startWeb(dshHome, port, logPath) {
  const logFd = fsSync.openSync(logPath, 'w');
  const child = spawn(ELECTRON_EXE, [DSH_BIN, 'web', '--port', String(port), '--host', '127.0.0.1', '--no-open'], {
    env: { ...baseEnv, DSH_HOME: dshHome, ELECTRON_RUN_AS_NODE: '1' },
    cwd: runRoot,
    stdio: ['ignore', logFd, logFd],
  });
  fsSync.closeSync(logFd);
  authState.set(port, { logPath, cookie: '' });
  children.push(child);
  return child;
}

async function refreshAuth(port) {
  const st = authState.get(port);
  if (!st) return false;
  let log = '';
  try { log = await fs.readFile(st.logPath, 'utf8'); } catch { return false; }
  const m = log.match(/\?token=([A-Za-z0-9_-]+)/);
  if (!m) return false;
  const res = await fetch(`http://127.0.0.1:${port}/?token=${m[1]}`, { redirect: 'manual' });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  if (setCookies.length) {
    st.cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    return true;
  }
  return false;
}

async function stopAll() {
  for (const c of children) {
    if (c.exitCode !== null) continue;
    try { spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
  await new Promise((r) => setTimeout(r, 800));
}
process.on('SIGINT', async () => { await stopAll(); process.exit(1); });

async function http(port, method, p, body, isBinary = false, retried = false) {
  const st = authState.get(port);
  const headers = { origin: `http://127.0.0.1:${port}` };
  if (st?.cookie) headers.cookie = st.cookie;
  let payload;
  if (isBinary) { headers['content-type'] = 'application/zip'; payload = body; }
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  let res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: payload });
  if (res.status === 401 && !retried) {
    await res.arrayBuffer().catch(() => {});
    if (await refreshAuth(port)) return http(port, method, p, body, isBinary, true);
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const j = await res.json();
    if (!res.ok) throw new Error(`${method} ${p} -> HTTP ${res.status}: ${JSON.stringify(j).slice(0, 500)}`);
    return j;
  }
  return { httpStatus: res.status, buf: Buffer.from(await res.arrayBuffer()), headers: Object.fromEntries(res.headers) };
}

async function waitReady(port, timeoutMs = 120000) {
  const start = Date.now();
  let lastErr = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await http(port, 'GET', '/dst-fixture/ping');
      if (r.ok) return r;
      lastErr = JSON.stringify(r);
    } catch (e) { lastErr = String(e?.message || e); }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`server on ${port} not ready in ${timeoutMs}ms: ${lastErr}`);
}

let failed = false;
try {
  console.log('[e2e] run root:', runRoot);
  const homeA = path.join(runRoot, 'homeA');
  const homeB = path.join(runRoot, 'homeB');
  console.log('[e2e] installing plugin + fixture into isolated profiles...');
  await runDshCli(homeA, ['plugin', '--profile', 'web', 'add', `link:${pluginDir}`, `link:${fixtureDir}`]);
  await runDshCli(homeB, ['plugin', '--profile', 'web', 'add', `link:${pluginDir}`, `link:${fixtureDir}`]);
  console.log('[e2e] profile installation done');

  // Pick free ports
  const net = await import('node:net');
  const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const portA = await freePort();
  const portB = await freePort();
  await startWeb(homeA, portA, path.join(runRoot, 'homeA.server.log'));
  await startWeb(homeB, portB, path.join(runRoot, 'homeB.server.log'));

  const [pingA, pingB] = await Promise.all([waitReady(portA), waitReady(portB)]);
  console.log('[e2e] both instances ready');
  console.log('[e2e] machine A tools registered:', pingA.tools, 'machine B tools registered:', pingB.tools);
  assert.equal(pingA.tools.session_export, true, 'session_export tool registered on A');
  assert.equal(pingA.tools.session_import, true, 'session_import tool registered on A');
  assert.equal(pingB.tools.session_export, true, 'session_export tool registered on B');
  assert.equal(pingB.tools.session_import, true, 'session_import tool registered on B');

  // Check client bundle wired into web boot graph
  await refreshAuth(portA);
  const htmlRes = await fetch(`http://127.0.0.1:${portA}/`, { headers: { cookie: authState.get(portA).cookie } });
  const html = await htmlRes.text();
  const clientListed = html.includes('dsh-session-transfer');
  console.log('[e2e] client plugin referenced in web boot HTML:', clientListed);
  assert.equal(clientListed, true, 'dsh-session-transfer client bundle should be in index HTML boot data');
  if (clientListed) {
    try {
      const idx = html.indexOf('dsh-session-transfer');
      console.log('[e2e] boot HTML snippet:', html.slice(Math.max(0, idx - 80), idx + 180));
      const urlMatch = html.slice(Math.max(0, idx - 250), idx + 250).match(/\/[a-zA-Z0-9_\-./]*client[a-zA-Z0-9_\-./]*\.js[a-zA-Z0-9_?=&-]*/);
      if (urlMatch) {
        const jsRes = await fetch(new URL(urlMatch[0], `http://127.0.0.1:${portA}/`), { headers: { cookie: authState.get(portA).cookie } });
        const jsText = await jsRes.text();
        console.log('[e2e] client bundle fetched:', jsRes.status, jsText.length, 'chars, has title:', jsText.includes('对话迁移'));
      }
    } catch (e) {
      console.log('[e2e] client asset fetch non-blocking error:', String(e?.message || e));
    }
  }

  // Seed machine A
  const seedRes = await http(portA, 'POST', '/dst-fixture/seed', { baseDir: path.join(runRoot, 'seed') });
  assert.equal(seedRes.ok, true);
  const { s1Id, s2Id, wsA, wsB, expected } = seedRes.value;
  console.log('[e2e] seeded sessions on A:', s1Id, s2Id);

  // Picker list on A
  const listRes = await http(portA, 'GET', '/session-transfer/api/sessions');
  assert.equal(listRes.ok, true);
  const listed1 = listRes.value.sessions.find((s) => s.id === s1Id);
  const listed2 = listRes.value.sessions.find((s) => s.id === s2Id);
  assert.ok(listed1 && listed2, 'seeded sessions appear in picker list');
  assert.equal(listed1.title, '迁移测试主对话');
  console.log('[e2e] picker titles OK:', listed1.title, '/', listed2.title);

  // Export on A
  const expRes = await http(portA, 'POST', '/session-transfer/api/export', {
    sessionIds: [s1Id, s2Id], includeAttachments: true, includeWorkspaceFiles: true,
  });
  assert.equal(expRes.ok, true, 'export ok: ' + JSON.stringify(expRes));
  console.log('[e2e] export summary:', JSON.stringify(expRes.value.summary));
  assert.equal(expRes.value.summary.attachmentCount, 2, 'both image and file attachments packed');
  const dl = await http(portA, 'GET', new URL(expRes.value.downloadUrl, `http://127.0.0.1:${portA}`).pathname + new URL(expRes.value.downloadUrl, `http://127.0.0.1:${portA}`).search);
  assert.equal(dl.httpStatus, 200);
  assert.ok(dl.buf.length > 0);
  const zipPath = path.join(runRoot, 'transfer.zip');
  await fs.writeFile(zipPath, dl.buf);
  console.log('[e2e] ZIP downloaded to test machine B:', dl.buf.length, 'bytes');

  // Inspect on B
  const insRes = await http(portB, 'POST', '/session-transfer/api/inspect', dl.buf, true);
  assert.equal(insRes.ok, true, 'inspect ok: ' + JSON.stringify(insRes));
  assert.equal(insRes.value.info.sessions.length, 2);
  assert.deepEqual(insRes.value.info.sourceCwds, [wsA, wsB], 'sourceCwds is array of source cwd strings');
  console.log('[e2e] inspect on B OK:', { sessions: insRes.value.info.sessions.map((s) => s.title), attachments: insRes.value.info.attachmentCount, wsFiles: insRes.value.info.workspaceFileCount });

  // Import on B (per-workspace target mapping + conflict policy rename)
  const destMain = path.join(runRoot, 'dest-main');
  const destB = path.join(runRoot, 'dest-b');
  await fs.mkdir(destMain, { recursive: true });
  await fs.writeFile(path.join(destMain, 'hello.txt'), 'PRE-EXISTING-FILE-SHOULD-SURVIVE'); // tests conflict rename in root? file is src/hello.txt — also precreate src/hello.txt
  await fs.mkdir(path.join(destMain, 'src'), { recursive: true });
  await fs.writeFile(path.join(destMain, 'src', 'hello.txt'), 'PRE-EXISTING-SRC-HELLO');

  const impRes = await http(portB, 'POST', '/session-transfer/api/import', {
    uploadToken: insRes.value.uploadToken,
    targetPath: destMain,
    workspaceTargets: { [wsB]: destB },
    includeAttachments: true,
    includeWorkspaceFiles: true,
    conflictPolicy: 'rename',
  });
  assert.equal(impRes.ok, true, 'import ok: ' + JSON.stringify(impRes));
  const imp = impRes.value;
  console.log('[e2e] import result:', JSON.stringify(imp, null, 2));
  assert.equal(imp.importedSessions.length, 2, 'both sessions imported');
  assert.equal(imp.sessionFailures.length, 0);
  assert.equal(imp.attachmentsImported, 2, 'both attachments imported to B');
  assert.ok(imp.importedSessions.every((s) => s.newId !== s1Id && s.newId !== s2Id), 'fresh session IDs allocated');

  // Verify on B via official sessionData.open + attachments reads
  const in1 = imp.importedSessions.find((s) => s.oldId === s1Id);
  const in2 = imp.importedSessions.find((s) => s.oldId === s2Id);
  const v1 = (await http(portB, 'POST', '/dst-fixture/verify', { sessionId: in1.newId })).value;
  const v2 = (await http(portB, 'POST', '/dst-fixture/verify', { sessionId: in2.newId })).value;

  assert.equal(v1.eventCount, expected.eventCount1, 'session 1 event count preserved');
  assert.equal(v2.eventCount, expected.eventCount2, 'session 2 event count preserved');
  assert.equal(v1.titles.includes('迁移测试主对话'), true, 'session 1 title event preserved');
  assert.equal(v1.imgSha, expected.imgSha, 'image bytes identical after roundtrip via attachments service');
  assert.equal(v1.fileSha, expected.fileSha, 'file attachment bytes identical after roundtrip');
  assert.equal(path.resolve(v1.header.cwd).toLowerCase(), path.resolve(destMain).toLowerCase(), 'session 1 cwd rebound to target');
  assert.equal(path.resolve(v2.header.cwd).toLowerCase(), path.resolve(destB).toLowerCase(), 'session 2 cwd rebound to per-workspace override');
  assert.equal(v1.wsExists && v1.wsHasSession, true, 'workspaceRegistry on B links session 1 to target workspace');
  assert.equal(v2.wsExists && v2.wsHasSession, true, 'workspaceRegistry on B links session 2 to target workspace');

  // Workspace files on disk
  const mainHello = await fs.readFile(path.join(destMain, 'src', 'hello.txt'), 'utf8');
  const renamedFiles = (await fs.readdir(path.join(destMain, 'src'))).filter((f) => f.startsWith('hello'));
  assert.ok(renamedFiles.some((f) => f !== 'hello.txt'), 'conflicting src/hello.txt renamed non-destructively: ' + renamedFiles.join(', '));
  assert.equal(mainHello, 'PRE-EXISTING-SRC-HELLO', 'existing file content untouched under rename policy');
  const bNote = await fs.readFile(path.join(destB, 'docs', 'note.md'), 'utf8');
  assert.ok(bNote.includes('BETA-NOTE'));
  assert.equal(existsSync(path.join(destMain, 'node_modules', 'junk.js')), false, 'node_modules excluded');
  assert.equal(existsSync(path.join(destMain, '.git', 'config')), false, '.git excluded');

  // Imported sessions also appear in picker list immediately (no restart needed)
  const listB = await http(portB, 'GET', '/session-transfer/api/sessions');
  assert.ok(listB.value.sessions.some((s) => s.id === in1.newId), 'imported session immediately visible in sessionQuery list');

  // Error handling checks on B: invalid upload rejected gracefully
  const badInspect = await http(portB, 'POST', '/session-transfer/api/inspect', Buffer.from('not a zip'), true);
  assert.equal(badInspect.ok, false, 'invalid zip returns structured ok:false');

  console.log('\n[e2e] ALL ASSERTIONS PASSED ✔');
} catch (err) {
  failed = true;
  console.error('\n[e2e] FAILED:', err?.stack || err);
  for (const name of ['homeA.server.log', 'homeB.server.log']) {
    try {
      const txt = await fs.readFile(path.join(runRoot, name), 'utf8');
      const lines = txt.split('\n').filter((l) => /session-transfer|fixture|error|Error|warn/i.test(l));
      console.error(`--- ${name} (filtered tail) ---\n` + lines.slice(-40).join('\n'));
    } catch {}
  }
} finally {
  await stopAll();
}
process.exit(failed ? 1 : 0);
