// dsh-session-transfer — host plugin entry.
// Exposes HTTP API for the Web UI (mounted lazily when `webServer` is present) and
// agent tools `session_export` / `session_import` (when `tools` is present).
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTransferService } from './lib/service.js';
import { formatSize, isInsideDir } from './lib/core.js';

export const API_PREFIX = '/session-transfer/api';
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB archive cap

export function apply(ctx) {
  const logger = ctx.logger || console;
  const service = createTransferService(ctx, logger);

  const tempRoot = path.join(os.tmpdir(), 'dsh-session-transfer', 'runtime');
  const downloads = new Map(); // token -> { filePath, downloadName, expiresAt }
  const uploads = new Map(); // token -> { filePath, expiresAt }
  const inflightImports = new Set(); // uploadToken currently importing (dedupe double submits)

  function isOwnTempFile(filePath) {
    const p = path.resolve(filePath);
    return isInsideDir(path.resolve(tempRoot), p) || isInsideDir(path.resolve(os.tmpdir(), 'dsh-session-transfer'), p);
  }

  function pruneMaps() {
    const now = Date.now();
    for (const [k, v] of downloads) if (v.expiresAt < now) {
      downloads.delete(k);
      if (isOwnTempFile(v.filePath)) fs.rm(v.filePath, { force: true }).catch(() => {});
    }
    for (const [k, v] of uploads) if (v.expiresAt < now && !inflightImports.has(k)) {
      uploads.delete(k);
      fs.rm(v.filePath, { force: true }).catch(() => {});
    }
  }

  // Best-effort cleanup of orphaned temp archives left by past process exits/restarts (> 24h old).
  async function cleanupStaleTempFiles() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const dir of [path.join(tempRoot, 'uploads'), path.join(os.tmpdir(), 'dsh-session-transfer')]) {
      let names = [];
      try { names = await fs.readdir(dir); } catch { continue; }
      for (const name of names) {
        if (name.endsWith('.json') || name.startsWith('.')) continue;
        const full = path.join(dir, name);
        try {
          const st = await fs.stat(full);
          if (st.isFile() && st.mtimeMs < cutoff && !name.endsWith('.log')) await fs.rm(full, { force: true });
        } catch {}
      }
    }
  }
  cleanupStaleTempFiles().catch(() => {});
  const pruneTimer = setInterval(pruneMaps, 5 * 60 * 1000);
  pruneTimer.unref?.();

  function admits(req) {
    try {
      if (typeof ctx.get !== 'function') return true;
      const connection = ctx.get('connection');
      if (!connection || typeof connection.requestRejection !== 'function') return true;
      return connection.requestRejection(req) === undefined;
    } catch {
      return false;
    }
  }

  const route = {
    kind: 'prefix',
    path: API_PREFIX,
    async handler(req, res) {
      try {
        if (!admits(req)) return writeJson(res, 403, { ok: false, error: 'forbidden' });
        const url = new URL(req.url || '/', 'http://dsh.internal');
        const idx = url.pathname.indexOf(API_PREFIX);
        const action = idx >= 0 ? url.pathname.slice(idx + API_PREFIX.length).replace(/^\/+/, '') : '';

        if (action === 'sessions' && (req.method === 'GET' || req.method === 'POST')) {
          const list = await service.listSessionsForPicker();
          return writeJson(res, 200, { ok: true, value: { sessions: list, apiV: 2 } });
        }

        if (action === 'workspaces' && (req.method === 'GET' || req.method === 'POST')) {
          const workspaces = await service.listWorkspaces();
          return writeJson(res, 200, { ok: true, value: { workspaces, apiV: 2 } });
        }

        if (action === 'export' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const workspacePaths = Array.isArray(body.workspacePaths) ? body.workspacePaths : (body.workspacePath ? [body.workspacePath] : []);
          const ctrl = new AbortController();
          const onClose = () => { if (!res.writableEnded) ctrl.abort(); };
          res.on('close', onClose);
          let result;
          try {
            result = await service.exportPackage({
              sessionIds: Array.isArray(body.sessionIds) ? body.sessionIds : (body.sessionId ? [body.sessionId] : []),
              workspacePaths,
              includeAttachments: body.includeAttachments !== false,
              includeWorkspaceFiles: body.includeWorkspaceFiles === undefined ? workspacePaths.length > 0 : Boolean(body.includeWorkspaceFiles),
              includeSubagents: body.includeSubagents !== false,
              signal: ctrl.signal,
            });
          } finally {
            res.off('close', onClose);
          }
          pruneMaps();
          const token = crypto.randomUUID();
          downloads.set(token, { filePath: result.filePath, downloadName: result.downloadName, expiresAt: Date.now() + 30 * 60 * 1000 });
          return writeJson(res, 200, {
            ok: true,
            value: {
              ...result,
              downloadUrl: `${API_PREFIX}/download?token=${encodeURIComponent(token)}`,
            },
          });
        }

        if (action === 'inspect' && req.method === 'POST') {
          const declared = Number(req.headers?.['content-length'] || 0);
          if (declared && declared > MAX_UPLOAD_BYTES) throw new Error(`迁移包过大（超过 ${formatSize(MAX_UPLOAD_BYTES)}）`);
          const dir = path.join(tempRoot, 'uploads');
          await fs.mkdir(dir, { recursive: true });
          pruneMaps();
          const token = crypto.randomUUID();
          const filePath = path.join(dir, `${token}.zip`);
          const handle = await fs.open(filePath, 'w');
          let total = 0;
          try {
            for await (const chunk of req) {
              total += chunk.length;
              if (total > MAX_UPLOAD_BYTES) throw new Error(`迁移包过大（超过 ${formatSize(MAX_UPLOAD_BYTES)}）`);
              await handle.write(chunk);
            }
          } catch (err) {
            await handle.close().catch(() => {});
            await fs.rm(filePath, { force: true }).catch(() => {});
            throw err;
          }
          await handle.close();
          if (!total) { await fs.rm(filePath, { force: true }).catch(() => {}); throw new Error('上传的迁移包为空'); }
          const info = service.inspectPackageFile(filePath);
          uploads.set(token, { filePath, expiresAt: Date.now() + 60 * 60 * 1000 });
          return writeJson(res, 200, { ok: true, value: { uploadToken: token, info } });
        }

        if (action === 'import' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const uploadToken = String(body.uploadToken || '');
          const staged = uploads.get(uploadToken);
          if (!staged || !isOwnTempFile(staged.filePath)) {
            return writeJson(res, 400, { ok: false, error: '上传的迁移包已失效，请重新选择文件上传' });
          }
          if (staged.expiresAt < Date.now()) {
            uploads.delete(uploadToken);
            fs.rm(staged.filePath, { force: true }).catch(() => {});
            return writeJson(res, 400, { ok: false, error: '上传的迁移包已过期（有效期 60 分钟），请重新选择文件上传' });
          }
          if (inflightImports.has(uploadToken)) {
            return writeJson(res, 200, { ok: false, error: '该迁移包正在导入中，请勿重复提交' });
          }
          inflightImports.add(uploadToken);
          const ctrl = new AbortController();
          const onClose = () => { if (!res.writableEnded) ctrl.abort(); };
          res.on('close', onClose);
          try {
            const result = await service.importPackageFile(staged.filePath, {
              targetPath: body.targetPath,
              includeAttachments: body.includeAttachments !== false,
              includeWorkspaceFiles: body.includeWorkspaceFiles !== false,
              conflictPolicy: body.conflictPolicy || 'rename',
              workspaceTargets: body.workspaceTargets && typeof body.workspaceTargets === 'object' ? body.workspaceTargets : undefined,
              signal: ctrl.signal,
            });
            // Consume the staged upload only when at least one session was imported or the
            // import started and was interrupted. A clean 0-session failure keeps the upload
            // so the user can fix targetPath / options and retry without re-uploading.
            const keepForRetry = result.importedSessions.length === 0 && !result.aborted;
            if (!keepForRetry) {
              uploads.delete(uploadToken);
              fs.rm(staged.filePath, { force: true }).catch(() => {});
            } else {
              staged.expiresAt = Date.now() + 60 * 60 * 1000;
            }
            const errText = result.ok ? undefined : (keepForRetry
              ? `${firstFailureText(result)}（可修改目标目录或选项后直接重试，无需重新上传）`
              : firstFailureText(result));
            return writeJson(res, 200, { ok: result.ok, value: result, error: errText });
          } finally {
            inflightImports.delete(uploadToken);
            res.off('close', onClose);
          }
        }

        if (action === 'download' && (req.method === 'GET' || req.method === 'HEAD')) {
          const token = url.searchParams.get('token') || '';
          const item = downloads.get(token);
          if (!item || item.expiresAt < Date.now()) return writeJson(res, 404, { ok: false, error: '下载链接已过期，请重新导出' });
          if (!isOwnTempFile(item.filePath)) return writeJson(res, 403, { ok: false, error: '非法文件位置' });
          let st;
          try { st = await fs.stat(item.filePath); } catch { return writeJson(res, 404, { ok: false, error: '下载文件已不存在，请重新导出' }); }
          const asciiName = item.downloadName.replace(/[^\x20-\x7e]/g, '_');
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': String(st.size),
            'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(item.downloadName)}`,
            'Cache-Control': 'no-store',
          });
          if (req.method === 'HEAD') { res.end(); return; }
          // Stream from disk instead of readFile into memory; keep token valid until TTL
          // so re-downloading or browser resume does not 404. Expiry cleanup removes the file.
          const stream = createReadStream(item.filePath);
          stream.on('error', () => { try { res.destroy(); } catch {} });
          stream.pipe(res);
          return;
        }

        return writeJson(res, 404, { ok: false, error: `未知接口：${req.method} ${action}` });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn?.(`[dsh-session-transfer] api error: ${msg}`);
        return writeJson(res, 200, { ok: false, error: msg });
      }
    },
  };

  // Mount HTTP routes when webServer is available (never blocks headless profiles).
  if (typeof ctx.inject === 'function') {
    ctx.effect(() => {
      const fiber = ctx.inject(['webServer'], (webCtx) => {
        webCtx.effect(() => webCtx.webServer.register(route), 'dsh-session-transfer: http routes');
        logger.info?.(`[dsh-session-transfer] HTTP API ready at ${API_PREFIX}/*`);
      });
      return () => { try { fiber?.dispose?.(); } catch {} };
    }, 'dsh-session-transfer: webServer mount');
  } else {
    const ws = ctx.get?.('webServer');
    if (ws && typeof ws.register === 'function') ctx.effect(() => ws.register(route), 'dsh-session-transfer: http routes');
  }

  // Register model tools when tools registry is available.
  if (typeof ctx.inject === 'function') {
    ctx.effect(() => {
      const fiber = ctx.inject(['tools'], (toolCtx) => {
        registerModelTools(toolCtx, service, ctx);
      });
      return () => { try { fiber?.dispose?.(); } catch {} };
    }, 'dsh-session-transfer: tools mount');
  } else {
    const t = ctx.get?.('tools');
    if (t && typeof t.register === 'function') registerModelTools(ctx, service, ctx);
  }

  ctx.effect(() => () => {
    clearInterval(pruneTimer);
    for (const [, v] of uploads) fs.rm(v.filePath, { force: true }).catch(() => {});
    for (const [, v] of downloads) if (isOwnTempFile(v.filePath)) fs.rm(v.filePath, { force: true }).catch(() => {});
    uploads.clear();
    downloads.clear();
  }, 'dsh-session-transfer: temp cleanup');
}

function registerModelTools(toolCtx, service, rootCtx) {
  const textOutput = () => ({
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  });

  const reg = (def) => {
    try {
      toolCtx.effect(() => toolCtx.tools.register(def), `dsh-session-transfer: tool ${def.name}`);
    } catch (err) {
      toolCtx.logger?.warn?.(`tool ${def.name} register failed: ${err?.message || err}`);
    }
  };

  reg({
    name: 'session_export',
    description: 'Export one or more DSH conversations into a portable ZIP migration package (with images/attachments, optional workspace files, and optionally the subagent hierarchy). Use it when the user wants to share or move a conversation to another machine. Omit session_id to export the current session. Pass workspace_path (or workspace_paths) to export an entire workspace: every independent conversation in that workspace plus its files, producing a whole-workspace migration package. By default descendant subagent sessions are bundled automatically so parent/child structure is restored on import. Pass include_subagents=false to export ONLY independent/top-level conversations: subagent and side sessions are excluded entirely (recommended when subagents are not needed).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: 'Session ID to export. Omit for the current conversation.' },
        session_ids: { type: 'array', items: { type: 'string' }, description: 'Optional list of multiple session IDs to include in one package.' },
        workspace_path: { type: 'string', description: 'Local workspace directory path. When given, all conversations whose working directory is this workspace are exported as a whole-workspace migration package (workspace files included by default).' },
        workspace_paths: { type: 'array', items: { type: 'string' }, description: 'Optional list of multiple workspace directory paths to export together.' },
        include_subagents: { type: 'boolean', description: 'Default true: bundle descendant subagent sessions so the parent/child hierarchy is restored on import. Set false for "only independent conversations": exclude every subagent/side session from the package, even when exporting a whole workspace or when a subagent id was selected.' },
        include_attachments: { type: 'boolean', description: 'Include image/file attachments (default true).' },
        include_workspace_files: { type: 'boolean', description: 'Also pack non-dependency workspace files (excludes .git, node_modules, build dirs; default false for plain session export, true for workspace export).' },
        output_dir: { type: 'string', description: 'Optional folder to save the ZIP into (default: OS temp dir).' },
      },
    },
    output: textOutput(),
    async execute(args, exec) {
      try {
        const currentId = exec?.agent?.session?.id || exec?.agent?.id || exec?.sessionId;
        const wsPaths = Array.isArray(args?.workspace_paths) && args.workspace_paths.length
          ? args.workspace_paths.map(String).filter(Boolean)
          : (args?.workspace_path ? [String(args.workspace_path)] : []);
        const explicitIds = Array.isArray(args?.session_ids) && args.session_ids.length
          ? args.session_ids.map(String)
          : (args?.session_id ? [String(args.session_id)] : []);
        const ids = wsPaths.length
          ? explicitIds
          : (explicitIds.length ? explicitIds : [String(currentId || '')].filter(Boolean));
        if (!ids.length && !wsPaths.length) return { text: JSON.stringify({ ok: false, error: '未能确定要导出的会话 ID，请明确传入 session_id 或 workspace_path' }) };
        const outDir = args?.output_dir ? path.resolve(String(args.output_dir)) : undefined;
        if (outDir) await fs.mkdir(outDir, { recursive: true });
        const r = await service.exportPackage({
          sessionIds: ids,
          workspacePaths: wsPaths,
          includeSubagents: args?.include_subagents !== false,
          includeAttachments: args?.include_attachments !== false,
          includeWorkspaceFiles: args?.include_workspace_files === undefined ? wsPaths.length > 0 : Boolean(args?.include_workspace_files),
          outPath: outDir ? path.join(outDir, `session-transfer-${Date.now()}.zip`) : undefined,
          signal: exec?.signal,
        });
        return {
          text: JSON.stringify({
            ok: true,
            filePath: r.filePath,
            size: formatSize(r.sizeBytes),
            summary: r.summary,
            hint: `把这个 .zip 文件发到另一台电脑，在对方 DSH 的「对话迁移」面板导入即可；也可让对方运行 session_import 工具并传入 file_path。${wsPaths.length ? '这是一个工作区迁移包：对方导入时指定新的目标目录即可恢复整个工作区（全部独立对话 + 工作区文件）。' : ''}${args?.include_subagents === false ? '当前只导出独立对话：包内不含子智能体，summary.subagentCount 为 0。' : '子智能体会话及其父子层级会一并还原；summary.subagentCount 为随包导出的子智能体会话数。'}`,
          }, null, 2),
        };
      } catch (err) {
        return { text: JSON.stringify({ ok: false, error: String(err?.message || err) }) };
      }
    },
  });

  reg({
    name: 'session_import',
    description: 'Import a DSH conversation migration ZIP package or a whole-workspace migration package (created by session_export or the Session Transfer panel) into a local workspace on this machine. Sessions appear in the sidebar without restarting DSH and are never overwritten (fresh session IDs are assigned). Subagent sessions are re-linked to their imported parents with the new IDs, restoring the parent/child hierarchy. A subagent or side session whose parent is not in the package (or failed to import) keeps its hidden origin and original delegationDepth and is NEVER promoted to a visible top-level conversation; result.conversationCount counts only independent conversations, while result.subagentLinkedCount / result.subagentDetachedCount report linked and parentless hidden subagents. Pass target_path as the directory of an EXISTING local workspace to merge the imported sessions into it (the workspace is reused, not recreated; existing files are kept when conflict_policy is skip), or as a new directory to restore/create a workspace there. Call the workspaces API or inspect the sidebar to find existing workspace paths.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the migration .zip file on this machine.' },
        target_path: { type: 'string', description: 'Local directory path to bind imported conversations to. Pass an existing workspace path to merge into that workspace (reused, not recreated); a missing directory is created as a new workspace. Defaults to a new folder under current cwd.' },
        include_attachments: { type: 'boolean', description: 'Restore image/file attachments into this machine (default true).' },
        include_workspace_files: { type: 'boolean', description: 'Extract packed workspace files into target_path (default true).' },
        conflict_policy: { type: 'string', enum: ['rename', 'skip', 'overwrite'], description: 'What to do when extracted workspace files already exist (default: rename, never overwrite). Use skip when merging into an existing workspace to keep local files untouched and only add new ones.' },
      },
    },
    output: textOutput(),
    async execute(args, exec) {
      try {
        const filePath = String(args?.file_path || '').trim();
        if (!filePath) return { text: JSON.stringify({ ok: false, error: '缺少 file_path 参数' }) };
        const st = await fs.stat(filePath).catch(() => null);
        if (!st || !st.isFile()) return { text: JSON.stringify({ ok: false, error: `迁移包文件不存在：${filePath}` }) };
        let targetPath = args?.target_path ? path.resolve(String(args.target_path)) : '';
        if (!targetPath) {
          const baseCwd = exec?.agent?.session?.header?.cwd || process.cwd();
          const info = service.inspectPackageFile(filePath);
          const firstTitle = (info.sessions[0]?.title || 'imported').slice(0, 30);
          const stem = firstTitle.replace(/[\\/:*?"<>|]/g, '_');
          targetPath = path.join(baseCwd, `${stem}-导入`);
        }
        const result = await service.importPackageFile(filePath, {
          targetPath,
          includeAttachments: args?.include_attachments !== false,
          includeWorkspaceFiles: args?.include_workspace_files !== false,
          conflictPolicy: args?.conflict_policy || 'rename',
          signal: exec?.signal,
        });
        const sessions = rootCtx.get?.('sessions');
        if (sessions && typeof sessions.refresh === 'function') await sessions.refresh().catch(() => {});
        const visible = (result.importedSessions || []).filter((s) => !s.isSubagent);
        const subCount = (result.importedSessions || []).length - visible.length;
        const convCount = result.conversationCount ?? visible.length;
        const compact = {
          ok: result.ok,
          aborted: result.aborted || undefined,
          workspacePath: result.workspacePath,
          workspacePaths: result.workspacePaths,
          conversationCount: convCount,
          subagentTotalCount: subCount,
          subagentLinkedCount: result.subagentLinkedCount,
          subagentDetachedCount: result.subagentDetachedCount,
          importedConversations: visible.slice(0, 50).map((s) => ({ title: s.title, newId: s.newId, oldId: s.oldId, cwd: s.cwd, eventCount: s.eventCount })),
          moreConversations: Math.max(0, visible.length - 50),
          sessionFailureCount: (result.sessionFailures || []).length,
          sessionFailures: (result.sessionFailures || []).slice(0, 20),
          attachmentsImported: result.attachmentsImported,
          attachmentFailureCount: result.attachmentFailureCount,
          attachmentPlaceholders: result.attachmentPlaceholders,
          workspaceFilesImported: result.workspaceFilesImported,
          workspaceFilesSkipped: result.workspaceFilesSkipped,
          warnings: result.warnings,
          hint: convCount > 0
            ? `导入完成，已在左侧边栏对应工作区下生成 ${convCount} 个独立新对话（可刷新列表查看），点开即可继续对话。${subCount ? `另有 ${subCount} 条隐藏子智能体会话已随包还原，不会出现在对话列表。` : ''}`
            : (subCount ? `包内 ${subCount} 条子智能体会话已作为隐藏子智能体保存（父会话不在包内），没有可独立打开的新对话。` : '没有对话被成功导入，请查看 sessionFailures。'),
        };
        return { text: JSON.stringify(compact, null, 2) };
      } catch (err) {
        return { text: JSON.stringify({ ok: false, error: String(err?.message || err) }) };
      }
    },
  });
}

function writeJson(res, status, obj) {
  try {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    try { res.end(); } catch {}
  }
}

async function readJsonBody(req, limitBytes = 64 * 1024 * 1024) {
  const buf = await readBinaryBody(req, limitBytes);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

async function readBinaryBody(req, limitBytes) {
  const declared = Number(req.headers?.['content-length'] || 0);
  if (declared && declared > limitBytes) throw new Error(`请求体过大（超过 ${formatSize(limitBytes)}）`);
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw new Error(`请求体过大（超过 ${formatSize(limitBytes)}）`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

function firstFailureText(result) {
  const f = result.sessionFailures?.[0];
  return f ? `${f.title || f.oldId}：${f.error}` : '导入失败';
}
