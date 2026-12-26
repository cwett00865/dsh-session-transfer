// dsh-session-transfer — browser half (no JSX, no build step required)
window.__ModuleLoader__.load({
  id: 'dsh-session-transfer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const API = '/session-transfer/api';
    const PAGE_ID = 'session-transfer';
    const css = `
.dst-wrap{box-sizing:border-box;padding:28px 32px;max-width:980px;margin:0 auto;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;line-height:1.6;font-family:inherit;}
.dst-title{font-size:20px;font-weight:600;margin:0 0 6px;}
.dst-sub{color:var(--dsw-alias-label-secondary,#999);margin:0 0 20px;font-size:13px;}
.dst-card{background:var(--dsw-alias-bg-layer-1,#f6f6f7);border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));border-radius:12px;padding:18px 20px;margin-bottom:16px;}
.dst-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.dst-grow{flex:1;min-width:0;}
.dst-muted{color:var(--dsw-alias-label-secondary,#999);font-size:12px;}
.dst-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px;word-break:break-all;}
.dst-input{box-sizing:border-box;width:100%;padding:8px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));background:var(--dsw-alias-bg-layer-2,#f3f4f6);color:inherit;font-size:13px;outline:none;}
.dst-input:focus{border-color:var(--dsw-alias-brand-primary,#4f8cff);}
.dst-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:var(--dsw-alias-bg-layer-2,#f0f0f2);color:inherit;cursor:pointer;font-size:12.5px;font-weight:500;transition:opacity .15s,background .15s;white-space:nowrap;}
.dst-btn:hover:not(:disabled){opacity:.88;}
.dst-btn:disabled{opacity:.45;cursor:not-allowed;}
.dst-btn-pri{background:var(--dsw-alias-brand-primary,#4f8cff);border-color:transparent;color:var(--dsw-alias-bg-base,#fff);}
.dst-btn-sm{padding:4px 10px;font-size:12px;border-radius:6px;}
.dst-hdr-btn{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12));background:transparent;color:var(--dsw-alias-label-secondary,#bbb);font-size:12px;cursor:pointer;white-space:nowrap;}
.dst-hdr-btn:hover{background:rgba(128,128,128,.12);color:inherit;}
.dst-tabs{display:flex;gap:6px;margin-bottom:18px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));padding-bottom:10px;}
.dst-tab{padding:6px 14px;border-radius:8px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#999);cursor:pointer;font-size:13px;}
.dst-tab-on{background:var(--dsw-alias-bg-layer-2,#f0f0f2);color:inherit;font-weight:600;}
.dst-list{max-height:300px;overflow-y:auto;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));border-radius:10px;}
.dst-item{display:flex;align-items:flex-start;gap:10px;padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.06));cursor:pointer;}
.dst-item:last-child{border-bottom:none;}
.dst-item:hover{background:rgba(128,128,128,.07);}
.dst-check{width:15px;height:15px;margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary,#4f8cff);flex-shrink:0;}
.dst-err{color:var(--dsw-alias-state-error-primary,#d4380d);background:var(--dsw-alias-bg-layer-2,rgba(255,77,79,.08));border:1px solid var(--dsw-alias-border-l1,rgba(255,77,79,.35));padding:9px 12px;border-radius:8px;margin-top:10px;font-size:12.5px;}
.dst-ok{color:var(--dsw-alias-state-success-primary,#2b7a2b);background:var(--dsw-alias-bg-layer-2,rgba(82,196,26,.08));border:1px solid var(--dsw-alias-border-l1,rgba(82,196,26,.35));padding:10px 12px;border-radius:8px;margin-top:10px;font-size:12.5px;}
.dst-drop{border:1.5px dashed var(--dsw-alias-border-l2,rgba(255,255,255,.22));border-radius:12px;padding:24px;text-align:center;cursor:pointer;transition:border-color .15s,background .15s;}
.dst-drop:hover,.dst-drop-over{border-color:var(--dsw-alias-brand-primary,#4f8cff);background:rgba(79,140,255,.06);}
.dst-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);backdrop-filter:blur(2px);z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;}
.dst-modal{width:min(860px,96vw);max-height:88vh;background:var(--dsw-alias-bg-overlay,#ffffff);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));border-radius:14px;box-shadow:0 20px 60px rgba(0,0,0,.45);display:flex;flex-direction:column;overflow:hidden;}
.dst-modal-head{display:flex;align-items:center;justify-content:space-between;padding:14px 20px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.09));}
.dst-modal-body{padding:18px 20px;overflow-y:auto;flex:1;}
.dst-tag{display:inline-block;padding:1px 7px;border-radius:5px;background:rgba(128,128,128,.15);font-size:11px;color:var(--dsw-alias-label-secondary,#bbb);}
.dst-menu-item{display:flex;align-items:center;width:100%;text-align:left;padding:7px 12px;border:none;background:transparent;color:inherit;font-size:12.5px;cursor:pointer;}
.dst-menu-item:hover{background:rgba(128,128,128,.12);}
`;

    async function apiJson(action, body, timeoutMs) {
      const isBin = body instanceof ArrayBuffer || ArrayBuffer.isView(body) || body instanceof Blob;
      // Export/import of large workspaces routinely exceeds 2 minutes; allow 30 min for them.
      const budget = timeoutMs !== undefined ? timeoutMs : (action === 'export' || action === 'import' ? 30 * 60 * 1000 : 120000);
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl && budget ? setTimeout(() => ctrl.abort(), budget) : null;
      let res;
      try {
        res = await fetch(`${API}/${action}`, {
          method: 'POST',
          headers: isBin ? { 'Content-Type': 'application/zip' } : { 'Content-Type': 'application/json' },
          body: isBin ? body : JSON.stringify(body || {}),
          credentials: 'same-origin',
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
      } catch (e) {
        if (ctrl && ctrl.signal.aborted) throw new Error((action === 'export' || action === 'import')
          ? '等待时间较长已中止本次请求（后端任务可能仍在后台完成中），请勿立即重复点击；可稍后刷新侧边栏查看结果'
          : '请求超时，请点「刷新列表」重试（若多次超时请重启一次 DSH）');
        throw e;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const data = await res.json().catch(() => null);
      if (!data) throw new Error(`请求失败 (HTTP ${res.status})`);
      if (!res.ok && data.ok === undefined) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function fmtBytes(n) {
      if (!n) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB'];
      let i = 0, v = n;
      while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
      return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
    }
    function fmtTime(ts) {
      if (!ts) return '';
      const d = new Date(ts);
      return isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
    }

    // ---------- shared modal state ----------
    let modalState = { open: false, initialIds: [], autoClose: false };
    const modalListeners = new Set();
    const modalStore = {
      getSnapshot: () => modalState,
      subscribe(fn) { modalListeners.add(fn); return () => modalListeners.delete(fn); },
      show(opts = {}) {
        modalState = { open: true, initialIds: opts.sessionIds || [], autoClose: false };
        modalListeners.forEach((f) => f());
      },
      close() {
        modalState = { ...modalState, open: false };
        modalListeners.forEach((f) => f());
      },
    };

    function useModal() {
      return React.useSyncExternalStore(modalStore.subscribe, modalStore.getSnapshot, modalStore.getSnapshot);
    }

    // ---------- Export panel ----------
    function ExportPanel(props) {
      const { ctx, initialIds, onDone, compact } = props;
      const [sessions, setSessions] = React.useState([]);
      const [loading, setLoading] = React.useState(false);
      const [workspaces, setWorkspaces] = React.useState([]);
      const [wsLoading, setWsLoading] = React.useState(false);
      const [workspacePath, setWorkspacePath] = React.useState('');
      const [query, setQuery] = React.useState('');
      const [selected, setSelected] = React.useState(() => new Set(initialIds || []));
      const [showSubagents, setShowSubagents] = React.useState(false);
      const [primaryOnly, setPrimaryOnly] = React.useState(true);
      const [includeAttachments, setIncludeAttachments] = React.useState(true);
      const [includeWorkspaceFiles, setIncludeWorkspaceFiles] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [result, setResult] = React.useState(null);

      const load = React.useCallback(async () => {
        setLoading(true); setError('');
        setWsLoading(true);
        try {
          const res = await apiJson('sessions', {}, 25000);
          setSessions(res.value?.sessions || []);
        } catch (e) { setError(e.message || String(e)); }
        finally { setLoading(false); }
        try {
          const wsRes = await apiJson('workspaces', {}, 25000);
          if (wsRes.ok) setWorkspaces(wsRes.value?.workspaces || []);
        } catch (e) { /* 旧版宿主没有工作区接口时忽略，仍可手动勾选对话 */ }
        finally { setWsLoading(false); }
      }, []);

      React.useEffect(() => { load(); }, [load]);
      React.useEffect(() => {
        if (initialIds && initialIds.length) setSelected(new Set(initialIds));
      }, [JSON.stringify(initialIds || [])]);

      const isSub = (s) => s.origin === 'subagent' || s.origin === 'side' || (!s.origin && !!s.parentSession);
      const sessionById = React.useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
      const visible = React.useMemo(() => {
        const q = query.trim().toLowerCase();
        return sessions.filter((s) => {
          if (!showSubagents && isSub(s)) return false;
          if (!q) return true;
          return (s.title || '').toLowerCase().includes(q) || (s.cwd || '').toLowerCase().includes(q) || (s.id || '').toLowerCase().includes(q);
        });
      }, [sessions, query, showSubagents]);

      const filteredIds = visible.map((s) => s.id);
      const allChecked = filteredIds.length > 0 && filteredIds.every((id) => selected.has(id));
      const someFilteredChecked = filteredIds.some((id) => selected.has(id));
      // "只导出独立对话" also filters the outgoing selection, so hidden subagents can never slip in.
      const exportIds = primaryOnly
        ? [...selected].filter((id) => { const s = sessionById.get(id); return !s || !isSub(s); })
        : [...selected];
      const ws = workspaces.find((w) => w.path === workspacePath) || null;
      const wholeWorkspace = !!(ws && Array.isArray(ws.sessionIds) && ws.sessionIds.length > 0 && ws.sessionIds.every((id) => selected.has(id)));

      function pickWorkspace(p) {
        const w = workspaces.find((x) => x.path === p);
        if (!w) { setWorkspacePath(''); return; }
        setWorkspacePath(w.path);
        setSelected(new Set(w.sessionIds || []));
        setQuery('');
        setShowSubagents(!primaryOnly);
        setIncludeWorkspaceFiles(true);
        setResult(null); setError('');
      }

      function toggle(id) {
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        });
      }
      function toggleAll() {
        if (allChecked) {
          setSelected((prev) => { const n = new Set(prev); filteredIds.forEach((id) => n.delete(id)); return n; });
        } else {
          setSelected((prev) => new Set([...prev, ...filteredIds]));
        }
      }

      async function runExport() {
        const ids = exportIds;
        if (!ids.length) {
          setResult(null);
          setError('当前勾选的只有子智能体会话；已开启「只导出独立对话」，请勾选独立对话，或取消该选项后再导出。');
          return;
        }
        setBusy(true); setError(''); setResult(null);
        try {
          const res = await apiJson('export', {
            sessionIds: ids, includeAttachments, includeWorkspaceFiles,
            includeSubagents: !primaryOnly,
            workspacePaths: wholeWorkspace ? [ws.path] : undefined,
          });
          if (!res.ok) throw new Error(res.error || '导出失败');
          const v = res.value || {};
          const a = document.createElement('a');
          a.href = v.downloadUrl;
          a.download = v.downloadName || 'dsh-session-export.zip';
          document.body.appendChild(a);
          a.click();
          setTimeout(() => a.remove(), 1000);
          setResult(v);
          if (props.onExported) props.onExported(v);
        } catch (e) { setError(e.message || String(e)); }
        finally { setBusy(false); }
      }

      return h('div', null,
        !compact && h('div', { className: 'dst-card' },
          h('div', { className: 'dst-row', style: { justifyContent: 'space-between' } },
            h('div', null,
              h('strong', null, '1. 选择要导出的对话'),
              h('div', { className: 'dst-muted' }, '可勾选一条或多条对话；对话中引用的图片与文件附件会自动收集打包。')
            ),
            h('button', { className: 'dst-btn dst-btn-sm', onClick: load, disabled: loading }, loading ? '刷新中…' : '刷新列表')
          ),
          h('div', { style: { marginTop: 12, padding: '10px 12px', borderRadius: 8, background: 'rgba(128,128,128,.07)' } },
            h('div', { className: 'dst-row', style: { gap: 10 } },
              h('strong', { style: { whiteSpace: 'nowrap' } }, '按工作区一键打包'),
              h('div', { className: 'dst-grow', style: { minWidth: 220 } },
                h('select', {
                  className: 'dst-input',
                  'aria-label': '选择工作区',
                  value: workspacePath,
                  onChange: (e) => pickWorkspace(e.target.value),
                  style: { cursor: 'pointer' },
                },
                  h('option', { value: '' }, wsLoading ? '正在读取本机工作区…' : `选择工作区（共 ${workspaces.length} 个）…`),
                  workspaces.map((w) => h('option', { key: w.path, value: w.path }, `${w.title || w.path} — ${w.sessionCount} 个独立对话${w.subagentCount ? `（另有 ${w.subagentCount} 条子智能体）` : ''}`))
                )
              ),
              ws && h('button', { className: 'dst-btn dst-btn-sm', onClick: () => pickWorkspace(ws.path) }, '重新全选')
            ),
            h('div', { className: 'dst-muted', style: { marginTop: 6 } },
              ws && ws.sessionCount === 0
                ? `工作区「${ws.title || ws.path}」里暂时没有对话，无法打包。`
                : (ws && wholeWorkspace
                  ? `已选中工作区「${ws.title || ws.path}」的全部 ${ws.sessionCount} 个独立对话${ws.subagentCount ? `（另有 ${ws.subagentCount} 条子智能体${primaryOnly ? '，当前不导出' : '，将一并导出'}）` : ''}，并已勾选附带工作区文件：将生成「工作区迁移包」，对方导入后即可恢复整个工作区（对话 + 文件）。`
                  : '选择一个工作区，即可一键勾选该工作区下的全部对话并附带工作区文件，生成工作区迁移包。')
            )
          ),
          h('div', { className: 'dst-row', style: { marginTop: 12 } },
            h('div', { className: 'dst-grow' },
              h('input', { className: 'dst-input', placeholder: '搜索标题、目录或 Session ID…', value: query, onChange: (e) => setQuery(e.target.value) })
            ),
            h('label', { className: 'dst-row dst-muted', style: { cursor: 'pointer' } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: showSubagents, onChange: (e) => setShowSubagents(e.target.checked) }),
              '显示子代理会话'
            )
          ),
          h('div', { className: 'dst-list', style: { marginTop: 10, maxHeight: compact ? 260 : 340 } },
            h('div', { className: 'dst-item', style: { position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12))', alignItems: 'center' } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: allChecked, ref: (el) => { if (el) el.indeterminate = !allChecked && someFilteredChecked; }, onChange: toggleAll }),
              h('span', { className: 'dst-muted dst-grow' }, allChecked ? `取消全选（已选 ${exportIds.length} 项对话）` : `全选当前筛选（共 ${filteredIds.length} 条，已选 ${exportIds.length} 项对话）`),
              exportIds.length > 0 && h('button', { type: 'button', className: 'dst-btn dst-btn-sm', onClick: (e) => { e.preventDefault(); e.stopPropagation(); setSelected(new Set()); } }, '清空勾选')
            ),
            visible.length === 0 && h('div', { className: 'dst-muted', style: { padding: 18, textAlign: 'center' } }, loading ? '正在加载…' : '没有匹配的会话'),
            visible.map((s) => h('label', { key: s.id, className: 'dst-item', title: s.id },
              h('input', { type: 'checkbox', className: 'dst-check', checked: selected.has(s.id), onChange: () => toggle(s.id) }),
              h('div', { className: 'dst-grow' },
                h('div', { className: 'dst-row', style: { gap: 6 } },
                  h('span', { style: { fontWeight: 500 } }, s.title || s.id),
                  isSub(s) && h('span', { className: 'dst-tag' }, '子代理'),
                  s.live && h('span', { className: 'dst-tag' }, '活跃')
                ),
                h('div', { className: 'dst-muted dst-mono' }, s.cwd || '(无工作目录)')
              ),
              h('div', { className: 'dst-muted', style: { whiteSpace: 'nowrap', fontSize: 11 } }, fmtTime(s.createdAt))
            ))
          ),
          h('div', { className: 'dst-row', style: { marginTop: 14, gap: 20 } },
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6, fontWeight: 600 } },
              h('input', {
                type: 'checkbox', className: 'dst-check', checked: primaryOnly,
                onChange: (e) => { const checked = e.target.checked; setPrimaryOnly(checked); if (!checked) setShowSubagents(true); },
              }),
              '只导出独立对话（不含子智能体）'
            ),
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: includeAttachments, onChange: (e) => setIncludeAttachments(e.target.checked) }),
              '打包图片与文件附件'
            ),
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: includeWorkspaceFiles, onChange: (e) => setIncludeWorkspaceFiles(e.target.checked) }),
              '附带工作区文件（较大，默认不勾选）'
            )
          ),
          h('div', { className: 'dst-muted', style: { marginTop: 8, fontSize: 12 } },
            primaryOnly
              ? '当前只导出独立对话：子智能体、旁支会话不会进入迁移包，对方导入后看到的对话数与这里一致。'
              : '当前会连同子智能体一起打包：导出父对话时会自动带上它的全部后代，导入后父子层级会自动还原。')
        ),

        compact && h('div', { style: { marginBottom: 12 } },
          h('div', { className: 'dst-muted', style: { marginBottom: 8 } }, `已选 ${selected.size} 个对话（可在「对话迁移」完整页面勾选更多）`),
          h('div', { className: 'dst-list', style: { maxHeight: 170, marginBottom: 12 } },
            visible.map((s) => h('label', { key: s.id, className: 'dst-item', title: s.id },
              h('input', { type: 'checkbox', className: 'dst-check', checked: selected.has(s.id), onChange: () => toggle(s.id) }),
              h('div', { className: 'dst-grow' },
                h('div', { style: { fontWeight: 500 } }, s.title || s.id),
                h('div', { className: 'dst-muted dst-mono' }, s.cwd || '')
              )
            ))
          ),
          h('div', { className: 'dst-row', style: { gap: 16, marginBottom: 8 } },
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', {
                type: 'checkbox', className: 'dst-check', checked: primaryOnly,
                onChange: (e) => { const checked = e.target.checked; setPrimaryOnly(checked); if (!checked) setShowSubagents(true); },
              }),
              '只导出独立对话'
            ),
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: includeAttachments, onChange: (e) => setIncludeAttachments(e.target.checked) }),
              '图片与附件'
            ),
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: includeWorkspaceFiles, onChange: (e) => setIncludeWorkspaceFiles(e.target.checked) }),
              '工作区文件'
            )
          )
        ),

        error && h('div', { className: 'dst-err' }, error),
        result && h('div', { className: 'dst-ok' },
          h('div', null, `✅ 已生成${result.summary?.mode === 'workspace' ? '工作区迁移包' : '迁移包'}并开始下载：${result.downloadName}（${fmtBytes(result.sizeBytes)}）`),
          h('div', { className: 'dst-muted', style: { marginTop: 4 } },
            `包含 ${result.summary?.conversationCount ?? result.summary?.sessionCount ?? '?'} 个独立对话（${result.summary?.eventCount ?? '?'} 条事件）、${result.summary?.attachmentCount ?? 0} 个附件` +
            (result.summary?.subagentCount ? `，另有 ${result.summary.subagentCount} 条子智能体会话（父子层级将一并还原）` : '') +
            (result.summary?.excludedSubagentCount ? `；已按「只导出独立对话」排除 ${result.summary.excludedSubagentCount} 条子智能体会话` : '') +
            (result.summary?.workspaceFileCount ? `、${result.summary.workspaceFileCount} 个工作区文件` : '')
          ),
          (result.summary?.skippedSessions || []).length > 0 && h('div', { className: 'dst-muted' },
            `另有 ${result.summary.skippedSessions.length} 条关联会话未能一并导出（不影响已打包内容）`),
          h('div', { className: 'dst-muted', style: { marginTop: 4 } },
            result.summary?.mode === 'workspace'
              ? '把下载得到的 .zip 发给另一台电脑，在「对话迁移 → 导入迁移包」里选择即可恢复整个工作区；对方会看到「恢复整个工作区」的提示。'
              : '把下载得到的 .zip 发给另一台电脑，在「对话迁移 → 导入」里选择即可恢复。'),
          result.downloadUrl && h('div', { style: { marginTop: 6 } },
            h('a', { href: result.downloadUrl, download: result.downloadName || 'dsh-session-export.zip', style: { color: 'inherit', textDecoration: 'underline' } }, '若浏览器未自动开始下载，点此手动下载 →')
          )
        ),
        h('div', { className: 'dst-row', style: { marginTop: 14, justifyContent: 'flex-end' } },
          onDone && h('button', { className: 'dst-btn', onClick: onDone }, '关闭'),
          h('button', { className: 'dst-btn dst-btn-pri', disabled: busy || exportIds.length === 0, onClick: runExport },
            busy ? '正在打包…' : (wholeWorkspace ? `打包整个工作区并下载 (${exportIds.length})` : `打包并下载 (${exportIds.length})`)
          )
        )
      );
    }

    // ---------- Import panel ----------
    function ImportPanel(props) {
      const { ctx, onDone } = props;
      const inputRef = React.useRef(null);
      const [fileName, setFileName] = React.useState('');
      const [inspectInfo, setInspectInfo] = React.useState(null);
      const [uploadToken, setUploadToken] = React.useState('');
      const [targetPath, setTargetPath] = React.useState('');
      const [autoTarget, setAutoTarget] = React.useState('');
      const [workspaces, setWorkspaces] = React.useState([]);
      const [targetWs, setTargetWs] = React.useState('');
      const [perCwd, setPerCwd] = React.useState({});
      const [perCwdPick, setPerCwdPick] = React.useState({});
      const [includeAttachments, setIncludeAttachments] = React.useState(true);
      const [includeWorkspaceFiles, setIncludeWorkspaceFiles] = React.useState(true);
      const [conflictPolicy, setConflictPolicy] = React.useState('rename');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [result, setResult] = React.useState(null);
      const [dragOver, setDragOver] = React.useState(false);

      const refreshWorkspaces = React.useCallback(async () => {
        try {
          const wsRes = await apiJson('workspaces', {}, 25000);
          if (wsRes.ok) setWorkspaces(wsRes.value?.workspaces || []);
        } catch (e) { /* 旧版宿主没有工作区接口时忽略，仍可手动填写目录 */ }
      }, []);
      React.useEffect(() => { refreshWorkspaces(); }, [refreshWorkspaces]);

      const normKey = (p) => String(p || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
      const targetWsInfo = workspaces.find((w) => normKey(w.path) === normKey(targetWs)) || null;

      function chooseTargetWorkspace(p) {
        if (!p) {
          setTargetWs('');
          // 从「已有工作区」切回「新目录」时，如果路径还是那个工作区，就恢复默认建议目录
          if (workspaces.some((w) => normKey(w.path) === normKey(targetPath))) setTargetPath(autoTarget || '');
          setConflictPolicy('rename');
          return;
        }
        const hit = workspaces.find((w) => normKey(w.path) === normKey(p));
        const wsPath = hit ? hit.path : p;
        setTargetWs(wsPath);
        setTargetPath(wsPath);
        // 并入已有工作区：默认只补充包内新增的文件，本机已有同名文件保持不动
        setConflictPolicy('skip');
      }

      async function handleFile(file) {
        if (!file) return;
        if (!/\.zip$/i.test(file.name)) { setError('请选择 .zip 格式的迁移包'); return; }
        setBusy(true); setError(''); setResult(null);
        try {
          const buf = await file.arrayBuffer();
          const res = await apiJson('inspect', buf);
          if (!res.ok) throw new Error(res.error || '无法识别迁移包');
          const info = res.value.info || {};
          setFileName(file.name);
          setInspectInfo(info);
          setUploadToken(res.value.uploadToken);
          setTargetWs(''); setPerCwd({}); setPerCwdPick({}); setConflictPolicy('rename');
          let suggested = '';
          if (info.mode === 'workspace') {
            // 工作区迁移包：默认建议恢复到一个新目录（原目录若在本机已存在，则建议同级的「-导入」目录，避免覆盖原工作区）
            const origPath = (info.workspacePaths && info.workspacePaths[0]) || info.sourceCwds?.[0] || '';
            const wsInfo = (info.workspaces || []).find((w) => w.path === origPath) || (info.workspaces || [])[0];
            if (origPath) suggested = wsInfo && wsInfo.existsLocally ? `${origPath}-导入` : origPath;
          } else if (info.sourceCwds?.length) {
            suggested = info.sourceCwds[0];
          }
          setTargetPath(suggested);
          setAutoTarget(suggested);
          refreshWorkspaces();
        } catch (e) { setError(e.message || String(e)); }
        finally { setBusy(false); }
      }

      async function pickDir(setter) {
        try {
          const u = ctx.get('uiWorkspace');
          if (u && typeof u.pickDirectory === 'function') {
            const p = await u.pickDirectory();
            if (p) { if (setter) setter(p); return p; }
            return '';
          }
        } catch {}
        const manual = window.prompt('输入本机目标目录的完整路径：');
        if (manual) { const v = manual.trim(); if (setter) setter(v); return v; }
        return '';
      }

      async function pickTargetDir() {
        const p = await pickDir(null);
        if (!p) return;
        const hit = workspaces.find((w) => normKey(w.path) === normKey(p));
        if (hit) chooseTargetWorkspace(hit.path);
        else { setTargetWs(''); setTargetPath(p); }
      }

      async function runImport() {
        if (!uploadToken || !targetPath.trim()) return;
        setBusy(true); setError(''); setResult(null);
        try {
          const workspaceTargets = {};
          for (const cwd of (inspectInfo?.sourceCwds || [])) {
            const pick = perCwdPick[cwd] || '';
            const v = (pick === '__manual__' ? (perCwd[cwd] || '') : pick).trim();
            if (v) workspaceTargets[cwd] = v;
          }
          const res = await apiJson('import', {
            uploadToken, targetPath: targetPath.trim(),
            includeAttachments, includeWorkspaceFiles, conflictPolicy, workspaceTargets,
          });
          const v = res.value || {};
          if (res.ok === false && !v.importedSessions?.length) throw new Error(res.error || v.sessionFailures?.[0]?.error || '导入失败');
          setResult(v);
          try { await ctx.get('sessions')?.refresh?.(); } catch {}
          if (props.onImported) props.onImported(v);
        } catch (e) { setError(e.message || String(e)); }
        finally { setBusy(false); }
      }

      function openSession(id) {
        modalStore.close();
        try {
          ctx.get('layout')?.selectPanel?.(null);
          ctx.get('layout')?.beginNavigation?.();
        } catch {}
        try { ctx.get('uiWorkspace')?.openSession?.(id); } catch {}
      }

      const isWorkspacePkg = inspectInfo?.mode === 'workspace';
      const isAuxInfo = (s) => s && (s.origin === 'subagent' || s.origin === 'side' || (!s.origin && !!s.parentSession));
      const primaryInspectSessions = (inspectInfo?.sessions || []).filter((s) => !isAuxInfo(s));
      return h('div', null,
        h('div', { className: 'dst-card' },
          h('div', { className: 'dst-row', style: { justifyContent: 'space-between', marginBottom: 10 } },
            h('strong', null, '1. 选择迁移包 (.zip)'),
            fileName && h('span', { className: 'dst-tag' }, fileName)
          ),
          h('div', {
            className: `dst-drop${dragOver ? ' dst-drop-over' : ''}`,
            onClick: () => inputRef.current?.click(),
            onDragOver: (e) => { e.preventDefault(); setDragOver(true); },
            onDragLeave: () => setDragOver(false),
            onDrop: (e) => { e.preventDefault(); setDragOver(false); handleFile(e.dataTransfer.files?.[0]); },
          },
            h('div', null, busy && !inspectInfo ? '正在解析迁移包…' : '点击选择文件，或将 .zip 拖到这里'),
            h('div', { className: 'dst-muted', style: { marginTop: 4 } }, '支持「对话迁移包」与「工作区迁移包」；导入不会覆盖本机任何现有对话，始终创建全新会话。'),
            h('input', { ref: inputRef, type: 'file', accept: '.zip,application/zip', style: { display: 'none' }, onChange: (e) => handleFile(e.target.files?.[0]) })
          ),
          inspectInfo && h('div', { style: { marginTop: 12, padding: 12, borderRadius: 8, background: 'rgba(128,128,128,.07)' } },
            isWorkspacePkg && h('div', { style: { marginBottom: 6 } },
              h('span', { className: 'dst-tag', style: { background: 'rgba(79,140,255,.16)', color: 'var(--dsw-alias-brand-primary,#4f8cff)' } }, '工作区迁移包'),
              h('span', { className: 'dst-muted', style: { marginLeft: 8 } }, (inspectInfo.workspacePaths || []).join('、'))
            ),
            h('div', null, `包内共 ${inspectInfo.conversationCount ?? primaryInspectSessions.length} 个独立对话、${inspectInfo.attachmentCount || 0} 个附件（${fmtBytes(inspectInfo.attachmentBytes)}）` +
              (inspectInfo.workspaceFileCount ? `、${inspectInfo.workspaceFileCount} 个工作区文件` : '') +
              (inspectInfo.subagentCount ? `；另含 ${inspectInfo.subagentCount} 条子智能体会话（随包还原，不单独显示）` : '') +
              (inspectInfo.detachedSubagentCount ? `；其中 ${inspectInfo.detachedSubagentCount} 条父会话不在包内，仍保留为隐藏子智能体，不会出现在对话列表` : '')),
            h('div', { style: { marginTop: 6 } },
              primaryInspectSessions.length === 0 && h('div', { className: 'dst-muted', style: { fontSize: 12 } }, '包内只有子智能体会话，没有可独立打开的对话。'),
              primaryInspectSessions.slice(0, 8).map((s, i) => h('div', { key: s.id || i, className: 'dst-row', style: { justifyContent: 'space-between', fontSize: 12 } },
                h('span', null, `• ${s.title || s.id}`),
                h('span', { className: 'dst-muted' }, `${s.eventCount || 0} 事件`)
              )),
              primaryInspectSessions.length > 8 && h('div', { className: 'dst-muted' }, `…以及另外 ${primaryInspectSessions.length - 8} 个对话`)
            )
          )
        ),

        inspectInfo && !result && h('div', { className: 'dst-card' },
          h('div', null, h('strong', null, '2. 选择恢复位置（新目录，或本机已有工作区）')),
          h('div', { className: 'dst-muted', style: { margin: '4px 0 10px' } },
            isWorkspacePkg
              ? '默认恢复到一个新目录（原目录已存在时自动建议「-导入」目录），不会覆盖原工作区；也可以在「导入到」里直接选择本机已有工作区，把对话并入其中。'
              : '默认把原工作目录的对话恢复到下方主目录；也可以在「导入到」里选择本机已有工作区。若包内对话来自多个不同原目录，可在下方单独为某个原目录指定映射目录。'),
          h('div', { className: 'dst-row', style: { marginBottom: 8 } },
            h('span', { className: 'dst-muted', style: { flex: '0 0 auto', whiteSpace: 'nowrap' } }, '导入到：'),
            h('div', { className: 'dst-grow' },
              h('select', {
                className: 'dst-input',
                'aria-label': '选择导入目标工作区',
                value: targetWs,
                onChange: (e) => chooseTargetWorkspace(e.target.value),
                style: { cursor: 'pointer' },
              },
                h('option', { value: '' }, '新目录（默认，使用下方路径）'),
                workspaces.map((w) => h('option', { key: w.path, value: w.path },
                  `${w.title || w.path} — ${w.path}（${w.sessionCount || 0} 条对话${w.exists === false ? '，目录不存在' : ''}）`
                ))
              )
            )
          ),
          h('div', { className: 'dst-row' },
            h('div', { className: 'dst-grow' },
              h('input', { className: 'dst-input', value: targetPath, placeholder: '例如 D:\\work\\my-project', onChange: (e) => { const v = e.target.value; setTargetPath(v); if (targetWs && normKey(v) !== normKey(targetWs)) setTargetWs(''); } })
            ),
            h('button', { className: 'dst-btn', onClick: pickTargetDir }, '浏览…')
          ),
          targetWsInfo && h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: 'rgba(79,140,255,.10)', fontSize: 12.5 } },
            `已选已有工作区「${targetWsInfo.title || targetWsInfo.path}」（当前 ${targetWsInfo.sessionCount || 0} 条对话）：包内对话将直接并入该工作区，不会新建工作区，也不会覆盖该工作区已有的对话。`,
            includeWorkspaceFiles && h('div', { className: 'dst-muted', style: { marginTop: 4 } },
              conflictPolicy === 'skip'
                ? '工作区文件：只补充包内新增的文件，本机已有同名文件保持不动。'
                : (conflictPolicy === 'overwrite' ? '工作区文件：将覆盖本机同名文件（请确认后再导入）。' : '工作区文件：同名文件会自动改名（不会覆盖本机文件，但可能生成重复副本）。')
            )
          ),
          (inspectInfo.sourceCwds || []).length > 1 && h('div', { style: { marginTop: 10 } },
            h('div', { className: 'dst-muted', style: { marginBottom: 6 } }, '按原目录单独映射（默认与上面的主目标相同；可为每个原目录单独选已有工作区或新目录）：'),
            inspectInfo.sourceCwds.map((cwd) => {
              const pick = perCwdPick[cwd] || '';
              return h('div', { key: cwd, className: 'dst-row', style: { marginBottom: 6, alignItems: 'flex-start' } },
                h('span', { className: 'dst-mono dst-muted', style: { flex: '0 0 38%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingTop: 8 }, title: cwd }, cwd),
                h('div', { className: 'dst-grow' },
                  h('select', {
                    className: 'dst-input',
                    'aria-label': `原目录映射目标 ${cwd}`,
                    value: pick,
                    onChange: (e) => setPerCwdPick({ ...perCwdPick, [cwd]: e.target.value }),
                    style: { cursor: 'pointer' },
                  },
                    h('option', { value: '' }, '与上方主目标相同'),
                    workspaces.map((w) => h('option', { key: w.path, value: w.path }, `${w.title || w.path} — ${w.path}（${w.sessionCount || 0} 条对话）`)),
                    h('option', { value: '__manual__' }, '手动输入其他目录…')
                  ),
                  pick === '__manual__' && h('input', { className: 'dst-input', style: { marginTop: 6 }, placeholder: '输入本机目录完整路径', value: perCwd[cwd] || '', onChange: (e) => setPerCwd({ ...perCwd, [cwd]: e.target.value }) })
                )
              );
            })
          ),
          h('div', { className: 'dst-row', style: { marginTop: 14, gap: 20 } },
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: includeAttachments, onChange: (e) => setIncludeAttachments(e.target.checked) }),
              '恢复图片与附件'
            ),
            h('label', { className: 'dst-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', { type: 'checkbox', className: 'dst-check', checked: includeWorkspaceFiles, onChange: (e) => setIncludeWorkspaceFiles(e.target.checked) }),
              '恢复工作区文件'
            )
          ),
          h('div', { className: 'dst-row', style: { marginTop: 10, gap: 16 } },
            h('span', { className: 'dst-muted' }, '工作区文件重名时：'),
            [['rename', '自动改名（推荐）'], ['skip', '保留本机已有文件并跳过'], ['overwrite', '覆盖同名文件']].map(([v, label]) =>
              h('label', { key: v, className: 'dst-row', style: { cursor: 'pointer', gap: 4 } },
                h('input', { type: 'radio', className: 'dst-check', name: 'dst-conflict', checked: conflictPolicy === v, onChange: () => setConflictPolicy(v) }),
                label
              )
            )
          ),
          h('div', { className: 'dst-row', style: { marginTop: 16, justifyContent: 'flex-end' } },
            onDone && h('button', { className: 'dst-btn', onClick: onDone }, '取消'),
            h('button', { className: 'dst-btn dst-btn-pri', disabled: busy || !targetPath.trim(), onClick: runImport },
              busy ? '正在导入…' : (targetWsInfo ? '导入到该工作区' : (isWorkspacePkg ? '恢复整个工作区' : '导入对话'))
            )
          )
        ),

        error && h('div', { className: 'dst-err' }, error),
        result && h('div', { className: result.ok || (result.importedSessions || []).length ? 'dst-ok' : 'dst-err' },
          h('div', null, `${(result.importedSessions || []).length ? '✅' : '⚠️'} ${result.mode === 'workspace' ? '工作区迁移包：' : ''}成功导入 ${result.conversationCount ?? (result.importedSessions || []).filter((s) => !s.isSubagent).length} 个独立对话` +
            (result.attachmentsImported ? `、${result.attachmentsImported} 个附件` : '') +
            (result.workspaceFilesImported ? `、${result.workspaceFilesImported} 个工作区文件` : '') +
            (result.subagentLinkedCount ? `；另有 ${result.subagentLinkedCount} 条子智能体会话已还原到父会话` : '') +
            (result.subagentDetachedCount ? `；${result.subagentDetachedCount} 条子智能体会话因父会话不在包内，保留为隐藏子智能体（不会出现在对话列表）` : '') +
            (targetWsInfo ? `，已并入已有工作区「${targetWsInfo.title || targetWsInfo.path}」。` : '。') +
            ((result.conversationCount ?? (result.importedSessions || []).filter((s) => !s.isSubagent).length) > 0 ? '导入的独立对话无需重启即可点击打开。' : '包内没有独立对话，只有隐藏保存的子智能体会话。')),
          (result.importedSessions || []).filter((s) => !s.isSubagent).map((s) => h('div', { key: s.newId, className: 'dst-row', style: { justifyContent: 'space-between', marginTop: 6 } },
            h('span', null, s.title || s.newId),
            h('button', { className: 'dst-btn dst-btn-sm dst-btn-pri', onClick: () => openSession(s.newId) }, '打开对话 →')
          )),
          (result.sessionFailures || []).map((f) => h('div', { key: f.oldId, style: { marginTop: 6 } }, `失败（${f.title}）：${f.error}`)),
          (result.warnings || []).map((w, i) => h('div', { className: 'dst-muted', key: i }, `提示：${w}`)),
          onDone && h('div', { style: { marginTop: 12 } },
            h('button', { className: 'dst-btn', onClick: () => { setResult(null); setInspectInfo(null); setUploadToken(''); setFileName(''); } }, '继续导入其他迁移包')
          )
        )
      );
    }

    // ---------- Full Sidebar Page & Modal ----------
    function TransferWorkspace(props) {
      const { ctx, mode, setMode, initialIds, onDone, compact } = props;
      return h(React.Fragment, null,
        h('div', { className: 'dst-tabs' },
          h('button', { className: `dst-tab${mode === 'export' ? ' dst-tab-on' : ''}`, onClick: () => setMode('export') }, '📤 导出对话'),
          h('button', { className: `dst-tab${mode === 'import' ? ' dst-tab-on' : ''}`, onClick: () => setMode('import') }, '📥 导入迁移包')
        ),
        mode === 'export'
          ? h(ExportPanel, { key: 'exp-' + (initialIds || []).join(','), ctx, initialIds, onDone, compact })
          : h(ImportPanel, { ctx, onDone })
      );
    }

    function makePage(ctx) {
      return function SessionTransferPage() {
        const [mode, setMode] = React.useState('export');
        return h('div', { className: 'dst-wrap', style: { overflowY: 'auto', height: '100%', boxSizing: 'border-box' } },
          h('h1', { className: 'dst-title' }, '对话迁移'),
          h('p', { className: 'dst-sub' }, '把单条或多条对话（含图片与文件附件，可选工作区文件）打包为一个 .zip，在另一台电脑免重启导入。'),
          h(TransferWorkspace, { ctx, mode, setMode })
        );
      };
    }

    function ModalHost() {
      const m = useModal();
      const [mode, setMode] = React.useState('export');
      React.useEffect(() => { if (m.open) setMode('export'); }, [m.open]);
      const ctxRef = React.useRef(modalCtx);
      React.useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape' && modalStore.getSnapshot().open) modalStore.close(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, []);
      if (!m.open || !modalCtx) return null;
      return h('div', { className: 'dst-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget) modalStore.close(); } },
        h('div', { className: 'dst-modal' },
          h('div', { className: 'dst-modal-head' },
            h('strong', { style: { fontSize: 15 } }, '对话迁移 · 分享对话'),
            h('button', { className: 'dst-btn dst-btn-sm', onClick: modalStore.close }, '✕')
          ),
          h('div', { className: 'dst-modal-body' },
            h(TransferWorkspace, { ctx: modalCtx, mode, setMode, initialIds: m.initialIds, onDone: modalStore.close, compact: true })
          )
        )
      );
    }
    let modalCtx = null;

    function TransferMenuIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M13.5 10v2.5A1.5 1.5 0 0 1 12 14H4a1.5 1.5 0 0 1-1.5-1.5V10' }),
        h('path', { d: 'M11 5.5L8 8.5 5 5.5M8 8.5v-7' })
      );
    }

    function LegacyMenuItem(props) {
      const sessionId = props.sessionId || props.id || props.session?.id || props.owner?.sessionId || props.owner?.session?.id || props.owner?.id;
      if (!sessionId) return null;
      return h('button', {
        type: 'button', role: 'menuitem', className: 'dst-menu-item',
        onClick: (e) => {
          e.preventDefault(); e.stopPropagation();
          modalStore.show({ sessionIds: [sessionId] });
          // close Radix/context menu
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        },
      }, '导出/迁移此对话…');
    }

    function HeaderExportButton(props) {
      const sid = props.sessionId || props.session?.id || props.owner?.sessionId;
      return h('button', {
        type: 'button',
        className: 'dst-hdr-btn',
        'data-session-transfer-header-btn': '1',
        title: '导出/分享此对话（打包为 .zip 迁移包）',
        onClick: (e) => {
          e.preventDefault(); e.stopPropagation();
          modalStore.show({ sessionIds: sid ? [sid] : [] });
        },
      }, '分享/导出');
    }

    function SidebarIcon({ size = 20 } = {}) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
        h('polyline', { points: '7 10 12 15 17 10' }),
        h('line', { x1: 12, y1: 15, x2: 12, y2: 3 })
      );
    }

    return {
      name: 'dsh-session-transfer',
      inject: ['slots'],
      apply(ctx) {
        modalCtx = ctx;
        try {
          if (typeof document !== 'undefined' && !document.getElementById('dsh-session-transfer-style')) {
            const st = document.createElement('style');
            st.id = 'dsh-session-transfer-style';
            st.textContent = css;
            document.head.appendChild(st);
          }
        } catch {}

        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PAGE_ID }, makePage(ctx))
          );
        } catch (e) { console.error('[dsh-session-transfer] main slot:', e); }

        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({ name: 'sidebar.panellist', id: PAGE_ID, order: 40, label: () => '对话迁移' }, SidebarIcon)
          );
        } catch (e) { console.error('[dsh-session-transfer] sidebar.panellist slot:', e); }

        try {
          ctx.slots.inject('conversation.session.header.utilities', () =>
            ctx.slots.register({
              name: 'conversation.session.header.utilities',
              id: 'session-transfer.header-export',
              order: 25,
              label: () => '分享/导出对话',
              inject: (sessionId) => ({ sessionId }),
            }, HeaderExportButton)
          );
        } catch (e) { console.warn('[dsh-session-transfer] header utilities slot:', e); }

        try {
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register({ name: 'shell.overlay', id: 'session-transfer-modal', order: 50 }, ModalHost)
          );
        } catch (e) { console.error('[dsh-session-transfer] shell.overlay slot:', e); }

        // Session right-click menu: prefer native contextMenus service; fallback to legacy slot.
        const cm = ctx.get('contextMenus');
        if (cm && typeof cm.register === 'function') {
          try { ctx.effect(() => ctx.slots.register({ name: 'contextMenu.icon', key: 'session-transfer.export-icon' }, TransferMenuIcon), 'dsh-session-transfer: menu icon'); } catch {}
          try {
            ctx.effect(() => cm.register({
              id: 'session-transfer.export',
              target: 'session',
              order: 45,
              observe: () => [ctx.locale].filter(Boolean),
              resolve: ({ sessionId }) => [{
                id: 'export',
                label: '导出/迁移此对话',
                icon: { key: 'session-transfer.export-icon' },
                separatorBefore: true,
                run: () => modalStore.show({ sessionIds: sessionId ? [sessionId] : [] }),
              }],
            }), 'dsh-session-transfer: native context menu');
            return;
          } catch (e) {
            console.warn('[dsh-session-transfer] contextMenus register failed, fallback to slot:', e);
          }
        }
        try {
          ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
            ctx.slots.register({ name: 'sidebar.workspaces.session.menu.item', id: 'session-transfer.export', order: 45, label: () => '导出/迁移此对话' }, LegacyMenuItem)
          );
        } catch (e) { console.warn('[dsh-session-transfer] legacy session menu slot:', e); }
      },
    };
  },
});
