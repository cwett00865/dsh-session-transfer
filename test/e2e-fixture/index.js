// Test-only fixture plugin for isolated DSH_HOME E2E runs. Never shipped in `files`.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// 1x1 red PNG
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function apply(ctx) {
  const logger = ctx.logger || console;

  async function seed(body) {
    const base = path.resolve(String(body.baseDir));
    const wsA = path.join(base, 'src-ws-a');
    const wsB = path.join(base, 'src-ws-b');
    await fs.mkdir(path.join(wsA, 'src'), { recursive: true });
    await fs.mkdir(path.join(wsA, 'node_modules'), { recursive: true });
    await fs.mkdir(path.join(wsA, '.git'), { recursive: true });
    await fs.mkdir(path.join(wsB, 'docs'), { recursive: true });
    await fs.writeFile(path.join(wsA, 'src', 'hello.txt'), 'HELLO-FROM-ALPHA-WORKSPACE');
    await fs.writeFile(path.join(wsA, 'node_modules', 'junk.js'), 'module.exports = 1;');
    await fs.writeFile(path.join(wsA, '.git', 'config'), '[core]\n');
    await fs.writeFile(path.join(wsB, 'docs', 'note.md'), '# BETA-NOTE\nsecond workspace file');

    const att = ctx.get('attachments');
    const imgRef = await att.saveImage({ data: PNG_1PX, mediaType: 'image/png', name: 'dot.png' });
    const fileBuf = Buffer.from('ATTACHMENT-FILE-PAYLOAD-中文内容-0123456789', 'utf8');
    const fileRef = await att.saveFile({ data: fileBuf, name: 'sample.txt' });

    const sd = ctx.get('sessionData');
    const wr = ctx.get('workspaceRegistry');

    const s1Id = 'src-' + crypto.randomUUID();
    const m1Id = crypto.randomUUID();
    const ev1 = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'user/message',
        data: {
          id: m1Id,
          role: 'user',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '迁移测试主对话：包含一张图片和一个文件附件' },
            { type: 'image', attachment: imgRef },
            { type: 'file', attachment: fileRef },
          ],
        },
        surfaceOp: 'append',
      },
      { type: 'session/title', data: { title: '迁移测试主对话', messageSeqs: [2], source: { kind: 'fallback' } } },
      {
        type: 'assistant/message',
        data: {
          message: {
            id: crypto.randomUUID(),
            role: 'assistant',
            source: { kind: 'model', provider: 'test', model: 'test-model' },
            content: [{ type: 'text', text: '已收到图片与文件，回复内容一二三。' }],
          },
          turn: 1,
          step: 1,
          stream: [],
        },
        surfaceOp: 'append',
      },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    // Assign contiguous seq & time; seq 0-based.
    const t0 = Date.now();
    ev1.forEach((e, i) => { e.seq = i; e.time = t0 + i; });
    const d1 = await sd.create(s1Id, { cwd: wsA }, { seed: ev1 });
    await d1.flush();
    await d1.close();

    const s2Id = 'src-' + crypto.randomUUID();
    const ev2 = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'user/message',
        data: {
          id: crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: '第二个工作区的子对话，引用父会话 ' + s1Id }],
        },
        surfaceOp: 'append',
      },
      { type: 'session/title', data: { title: '第二工作区对话', messageSeqs: [2], source: { kind: 'fallback' } } },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    ev2.forEach((e, i) => { e.seq = i; e.time = t0 + i; });
    // Note: deliberately no parentSession in header so imported session is top-level.
    const d2 = await sd.create(s2Id, { cwd: wsB }, { seed: ev2 });
    await d2.flush();
    await d2.close();

    for (const [cwd, sid] of [[wsA, s1Id], [wsB, s2Id]]) {
      try {
        const ws = (await wr.resolveByPath(cwd)) || await wr.create(cwd, path.basename(cwd));
        await ws.attachSession(sid);
      } catch (e) {
        logger.warn('fixture attachSession failed: ' + (e?.message || e));
      }
    }

    return {
      s1Id, s2Id, wsA, wsB,
      expected: {
        imgSha: sha256(PNG_1PX),
        fileSha: sha256(fileBuf),
        eventCount1: ev1.length,
        eventCount2: ev2.length,
      },
    };
  }

  async function verify(body) {
    const sid = String(body.sessionId || '');
    const sd = ctx.get('sessionData');
    const att = ctx.get('attachments');
    const data = await sd.open(sid, { mode: 'read' });
    const events = await data.readEvents(0);
    let imgSha = null;
    let fileSha = null;
    for (const e of events) {
      const content = e.data?.content || e.data?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b?.type === 'image' && b.attachment) {
          const out = await att.readImage(b.attachment);
          imgSha = sha256(Buffer.from(out.data));
        }
        if (b?.type === 'file' && b.attachment) {
          const chunks = [];
          for await (const c of att.readFileStream(b.attachment)) chunks.push(Buffer.from(c));
          fileSha = sha256(Buffer.concat(chunks));
        }
      }
    }
    let title = null;
    try { title = (await ctx.get('sessionQuery')?.readTitle?.(sid))?.title ?? null; } catch {}
    const wr = ctx.get('workspaceRegistry');
    const ws = data.header.cwd && typeof wr.resolveByPath === 'function' ? await wr.resolveByPath(data.header.cwd) : null;
    const wsHasSession = Boolean(ws && (ws.sessionIds || []).includes(sid));
    return {
      id: sid,
      header: data.header,
      eventCount: events.length,
      titles: events.filter((e) => e.type === 'session/title').map((e) => e.data?.title),
      title,
      imgSha,
      fileSha,
      wsExists: Boolean(ws),
      wsHasSession,
      parentSession: data.header.parentSession || null,
      origin: data.header.origin || null,
    };
  }

  ctx.effect(() => {
    const fiber = ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'prefix',
        path: '/dst-fixture',
        async handler(req, res) {
          const send = (code, obj) => {
            const b = Buffer.from(JSON.stringify(obj));
            res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(b.length) });
            res.end(b);
          };
          try {
            const u = new URL(req.url || '/', 'http://x');
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
            if (u.pathname.endsWith('/ping')) {
              const tools = ctx.get('tools');
              return send(200, {
                ok: true,
                tools: {
                  session_export: Boolean(tools?.get?.('session_export')),
                  session_import: Boolean(tools?.get?.('session_import')),
                },
                clientModule: (() => {
                  try {
                    const g = ctx.get('clientModules')?.graph?.();
                    const rows = g?.plugins || g?.rows || g?.modules || [];
                    return Array.isArray(rows)
                      ? rows.filter((r) => JSON.stringify(r).includes('session-transfer')).slice(0, 5)
                      : Object.keys(g || {});
                  } catch (e) { return String(e?.message || e); }
                })(),
              });
            }
            if (u.pathname.endsWith('/seed')) return send(200, { ok: true, value: await seed(body) });
            if (u.pathname.endsWith('/verify')) return send(200, { ok: true, value: await verify(body) });
            return send(404, { ok: false, error: 'not found' });
          } catch (err) {
            logger.warn('fixture error: ' + (err?.stack || err?.message || err));
            return send(500, { ok: false, error: String(err?.message || err), stack: String(err?.stack || '') });
          }
        },
      }), 'fixture route');
    });
    return () => { try { fiber?.dispose?.(); } catch {} };
  }, 'fixture mount');
}
