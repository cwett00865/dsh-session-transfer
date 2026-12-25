# Playwright browser E2E for dsh-session-transfer UI.
# Run with DSH bundled Python: python test/e2e_ui.py
import http.cookiejar
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
PLUGIN_DIR = HERE.parent
FIXTURE_DIR = HERE / 'e2e-fixture'
ART_DIR = HERE / 'artifacts'
ART_DIR.mkdir(exist_ok=True)

ELECTRON_EXE = r'D:\DSH\DSH\DeepSeek Harness.exe'
DSH_BIN = r'D:\DSH\DSH\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
NODE_DIR = r'D:\DSH\home\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin'
PNPM_MJS = r'D:\DSH\home\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
EDGE_EXE = r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    run_root = Path(tempfile.mkdtemp(prefix='dst-ui-e2e-'))
    bin_dir = run_root / 'bin'
    bin_dir.mkdir()
    (bin_dir / 'pnpm.cmd').write_text(f'@echo off\r\n"{Path(NODE_DIR) / "node.exe"}" "{PNPM_MJS}" %*\r\n')
    dsh_home = run_root / 'home'
    env = {**os.environ, 'DSH_HOME': str(dsh_home), 'ELECTRON_RUN_AS_NODE': '1',
           'PATH': f'{bin_dir};{NODE_DIR};' + os.environ.get('PATH', '')}

    print('[ui-e2e] root:', run_root, flush=True)
    subprocess.run([ELECTRON_EXE, DSH_BIN, 'plugin', '--profile', 'web', 'add',
                    f'link:{PLUGIN_DIR}', f'link:{FIXTURE_DIR}'], env=env, cwd=str(run_root), check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=180)

    port = free_port()
    log_path = run_root / 'server.log'
    log_fd = open(log_path, 'w', encoding='utf-8')
    proc = subprocess.Popen([ELECTRON_EXE, DSH_BIN, 'web', '--port', str(port), '--host', '127.0.0.1', '--no-open'],
                            env=env, cwd=str(run_root), stdout=log_fd, stderr=log_fd)
    base = f'http://127.0.0.1:{port}'
    failures = []
    console_errors = []
    page_errors = []

    try:
        token = None
        t0 = time.time()
        while time.time() - t0 < 120:
            txt = log_path.read_text(encoding='utf-8', errors='ignore') if log_path.exists() else ''
            m = re.search(r'\?token=([A-Za-z0-9_-]+)', txt)
            if m:
                token = m.group(1)
                break
            time.sleep(1)
        assert token, 'server token not found in log: ' + log_path.read_text(errors='ignore')[-2000:]

        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        opener.open(f'{base}/?token={token}', timeout=30).read()

        def post(path, payload):
            req = urllib.request.Request(base + path, data=json.dumps(payload).encode('utf-8'),
                                         headers={'Content-Type': 'application/json', 'Origin': base}, method='POST')
            with opener.open(req, timeout=60) as r:
                return json.loads(r.read().decode('utf-8'))

        t0 = time.time()
        while time.time() - t0 < 90:
            try:
                seed = post('/dst-fixture/seed', {'baseDir': str(run_root / 'seed')})
                if seed.get('ok'):
                    break
            except Exception:
                time.sleep(1.5)
        assert seed.get('ok'), f'seed failed: {seed}'
        print('[ui-e2e] seeded:', seed['value']['s1Id'], flush=True)

        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=EDGE_EXE, headless=True, args=['--no-sandbox'])
            page = browser.new_page(viewport={'width': 1440, 'height': 900}, accept_downloads=True)
            page.on('pageerror', lambda e: page_errors.append(str(e)))
            page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)

            page.goto(f'{base}/?token={token}', wait_until='domcontentloaded', timeout=60000)
            page.wait_for_load_state('networkidle', timeout=60000)
            page.wait_for_timeout(3000)
            def dismiss_dialogs():
                for _ in range(6):
                    acted = False
                    cont = page.get_by_role('button', name='继续')
                    if cont.count() > 0 and cont.first.is_visible():
                        try:
                            cont.first.click(timeout=2500)
                            page.wait_for_timeout(800)
                            acted = True
                        except Exception:
                            pass
                    close_btns = page.locator('button:has-text("✕"), button:has-text("×"), button[aria-label*="关闭"], button[aria-label*="Close"]')
                    for i in range(close_btns.count()):
                        b = close_btns.nth(i)
                        try:
                            if b.is_visible():
                                b.click(timeout=2000)
                                page.wait_for_timeout(600)
                                acted = True
                                break
                        except Exception:
                            pass
                    if not acted:
                        page.keyboard.press('Escape')
                        page.wait_for_timeout(400)
                        break

            dismiss_dialogs()
            page.screenshot(path=str(ART_DIR / 'ui-00-home.png'))
            print('[ui-e2e] early page_errors:', page_errors, flush=True)
            print('[ui-e2e] early console_errors (plugin):', [c for c in console_errors if 'session-transfer' in c][:10], flush=True)

            def open_transfer_from_sidebar():
                dismiss_dialogs()
                direct = page.locator('button[aria-label="对话迁移"]').first
                if direct.count() > 0:
                    direct.click(timeout=8000)
                    return 'direct-nav'
                more_btn = page.get_by_role('button', name='更多')
                if more_btn.count() == 0:
                    more_btn = page.locator('button').filter(has_text='更多')
                more_btn.first.click(timeout=8000)
                page.wait_for_timeout(600)
                page.get_by_text('对话迁移', exact=True).last.click(timeout=8000)
                return 'more-menu'

            # 1) Sidebar entry via 更多 menu (standard DSH unpinned panel location)
            clicked = open_transfer_from_sidebar()
            print('[ui-e2e] sidebar entry opened via:', clicked, flush=True)
            page.wait_for_selector('.dst-title', timeout=15000)
            assert page.locator('.dst-title').inner_text() == '对话迁移'
            page.wait_for_function("Array.from(document.querySelectorAll('label.dst-item')).some(el => el.textContent.includes('迁移测试主对话'))", timeout=20000)
            page.screenshot(path=str(ART_DIR / 'ui-01-export-panel.png'))

            # 1b) One-click whole workspace: pick wsA -> all its sessions auto-checked, workspace files auto-attached
            wsA_path = seed['value']['wsA']
            page.wait_for_function("document.querySelector('select[aria-label=\"选择工作区\"]') && document.querySelectorAll('select[aria-label=\"选择工作区\"] option').length > 2", timeout=20000)
            page.locator('select[aria-label="选择工作区"]').select_option(value=wsA_path)
            page.wait_for_function("document.querySelector('button.dst-btn-pri') && document.querySelector('button.dst-btn-pri').textContent.includes('打包整个工作区并下载')", timeout=10000)
            btn_text = page.locator('button.dst-btn-pri').inner_text()
            checked_rows = page.locator('label.dst-item input[type=checkbox]:checked').count()
            print('[ui-e2e] workspace picked:', wsA_path, '| auto-checked rows:', checked_rows, '| button:', btn_text, flush=True)
            assert '打包整个工作区并下载 (1)' in btn_text, btn_text
            assert checked_rows == 1, checked_rows
            ws_files_chk = page.locator('label').filter(has_text='附带工作区文件').locator('input[type=checkbox]')
            assert ws_files_chk.is_checked(), 'workspace files should be auto-attached'
            page.screenshot(path=str(ART_DIR / 'ui-01b-workspace-picked.png'))
            with page.expect_download(timeout=60000) as dl_ws_info:
                page.locator('button.dst-btn-pri').click()
            dl_ws = dl_ws_info.value
            ws_zip = run_root / 'from-ui-workspace.zip'
            dl_ws.save_as(str(ws_zip))
            page.wait_for_selector('.dst-ok', timeout=20000)
            print('[ui-e2e] workspace package download OK:', dl_ws.suggested_filename, ws_zip.stat().st_size, 'bytes', flush=True)
            assert '工作区迁移包' in dl_ws.suggested_filename, dl_ws.suggested_filename
            page.screenshot(path=str(ART_DIR / 'ui-01c-workspace-exported.png'))
            req = urllib.request.Request(base + '/session-transfer/api/inspect', data=ws_zip.read_bytes(),
                                         headers={'Content-Type': 'application/zip', 'Origin': base}, method='POST')
            with opener.open(req, timeout=60) as r:
                ws_insp = json.loads(r.read().decode('utf-8'))
            assert ws_insp.get('ok'), ws_insp
            ws_info = ws_insp['value']['info']
            assert ws_info.get('mode') == 'workspace', ws_info.get('mode')
            assert len(ws_info.get('sessions') or []) == 1, len(ws_info.get('sessions') or [])
            assert ws_info.get('workspaceFileCount', 0) >= 1, ws_info.get('workspaceFileCount')
            print('[ui-e2e] workspace package inspect OK: mode=workspace sessions=%d files=%d' % (len(ws_info['sessions']), ws_info['workspaceFileCount']), flush=True)

            # Reload the panel to reset the workspace pick; the plain multi-select flow below starts clean
            page.reload(wait_until='domcontentloaded')
            page.wait_for_load_state('networkidle', timeout=60000)
            page.wait_for_timeout(2000)
            dismiss_dialogs()
            open_transfer_from_sidebar()
            page.wait_for_selector('.dst-title', timeout=15000)
            page.wait_for_function("Array.from(document.querySelectorAll('label.dst-item')).some(el => el.textContent.includes('迁移测试主对话'))", timeout=20000)
            page.wait_for_timeout(500)

            # 2) Select and export -> download
            row = page.locator('label.dst-item').filter(has_text='迁移测试主对话').first
            row.locator('input[type=checkbox]').check()
            with page.expect_download(timeout=40000) as dl_info:
                page.locator('button.dst-btn-pri').filter(has_text='打包并下载').click()
            dl = dl_info.value
            exported_zip = run_root / 'from-ui.zip'
            dl.save_as(str(exported_zip))
            page.wait_for_selector('.dst-ok', timeout=15000)
            print('[ui-e2e] download OK:', dl.suggested_filename, exported_zip.stat().st_size, 'bytes', flush=True)
            page.screenshot(path=str(ART_DIR / 'ui-02-exported.png'))

            # 3) Open conversation from workspace sidebar and test header button
            page.goto(f'{base}/?token={token}', wait_until='domcontentloaded')
            page.wait_for_load_state('networkidle', timeout=60000)
            page.wait_for_timeout(2500)
            dismiss_dialogs()
            open_res = page.evaluate("""() => {
              // Prefer a seeded non-blank session row (id starts with session:src-)
              const all = Array.from(document.querySelectorAll('[data-row-key^="session:"]')).filter(r => r.getBoundingClientRect().width > 0);
              const target = all.find(r => (r.getAttribute('data-row-key')||'').includes('session:src-')) || all.find(r => r.textContent.includes('未命名')) || all[0];
              if (target) {
                const inner = target.querySelector('button, [role=button], a') || target;
                inner.click(); target.click();
                return { hit: 'row', rowKey: target.getAttribute('data-row-key') };
              }
              return { hit: null };
            }""")
            print('[ui-e2e] open session from sidebar:', open_res, flush=True)
            assert open_res.get('hit') == 'row', 'no visible session row in sidebar'
            page.wait_for_selector('[data-session-transfer-header-btn]', timeout=15000)
            hdr_found = True
            print('[ui-e2e] header export button visible:', hdr_found, flush=True)
            page.screenshot(path=str(ART_DIR / 'ui-03-header.png'))
            page.locator('[data-session-transfer-header-btn]').click()
            page.wait_for_selector('.dst-modal', timeout=10000)
            page.wait_for_function("document.querySelector('.dst-modal') && document.querySelector('.dst-modal').textContent.includes('已选 1 个对话')", timeout=15000)
            page.screenshot(path=str(ART_DIR / 'ui-04-modal.png'))
            print('[ui-e2e] header button modal preselected 1 conversation OK', flush=True)
            page.keyboard.press('Escape')
            page.wait_for_timeout(600)

            # 4) Import via UI
            open_transfer_from_sidebar()
            page.wait_for_selector('.dst-title', timeout=15000)
            page.locator('button.dst-tab').filter(has_text='导入迁移包').click()
            page.wait_for_selector('input[type=file]', state='attached', timeout=10000)
            page.locator('input[type=file]').set_input_files(str(exported_zip))
            page.wait_for_function("document.body.textContent.includes('包内共 1 条对话')", timeout=20000)
            dest_dir = run_root / 'ui-imported-dest'
            path_input = page.locator('input[placeholder*="work"]').first
            path_input.fill(str(dest_dir))
            page.locator('button.dst-btn-pri').filter(has_text='导入对话').click()
            page.wait_for_function("document.body.textContent.includes('成功导入 1 条对话')", timeout=60000)
            page.screenshot(path=str(ART_DIR / 'ui-05-imported.png'))
            print('[ui-e2e] UI import succeeded', flush=True)

            page.locator('button.dst-btn-pri').filter(has_text='打开对话').first.click()
            page.wait_for_timeout(4000)
            page.screenshot(path=str(ART_DIR / 'ui-06-opened-imported.png'))
            opened_hdr = page.locator('[data-session-transfer-header-btn]').count() > 0
            print('[ui-e2e] opened imported conversation (header btn present):', opened_hdr, flush=True)

            # 4b) Import a workspace package into an EXISTING local workspace freely chosen in the UI
            wsB_path = seed['value']['wsB']
            def list_workspaces():
                req = urllib.request.Request(base + '/session-transfer/api/workspaces', data=b'{}',
                                             headers={'Content-Type': 'application/json', 'Origin': base}, method='POST')
                with opener.open(req, timeout=60) as r:
                    body = json.loads(r.read().decode('utf-8'))
                assert body.get('ok'), body
                return body['value']['workspaces']
            def norm(p):
                return os.path.normcase(os.path.normpath(p))
            ws_before = list_workspaces()
            ws_b_count_before = next(w for w in ws_before if norm(w['path']) == norm(wsB_path))
            print('[ui-e2e] workspaces before merge:', [(w['title'], w['path'], w['sessionCount']) for w in ws_before], flush=True)
            # A local file in the chosen workspace conflicts by name with a file inside the package.
            (Path(wsB_path) / 'src').mkdir(parents=True, exist_ok=True)
            (Path(wsB_path) / 'src' / 'hello.txt').write_text('LOCAL-BETA-HELLO-KEEP-ME', encoding='utf-8')
            (Path(wsB_path) / 'docs').mkdir(parents=True, exist_ok=True)
            (Path(wsB_path) / 'docs' / 'note.md').write_text('# BETA-NOTE\nsecond workspace file', encoding='utf-8')
            page.goto(f'{base}/?token={token}', wait_until='domcontentloaded')
            page.wait_for_load_state('networkidle', timeout=60000)
            page.wait_for_timeout(2000)
            dismiss_dialogs()
            open_transfer_from_sidebar()
            page.wait_for_selector('.dst-title', timeout=15000)
            page.locator('button.dst-tab').filter(has_text='导入迁移包').click()
            page.wait_for_selector('input[type=file]', state='attached', timeout=10000)
            page.locator('input[type=file]').set_input_files(str(ws_zip))
            page.wait_for_function("document.body.textContent.includes('工作区迁移包') && document.body.textContent.includes('包内共 1 条对话')", timeout=20000)
            page.wait_for_function("document.querySelectorAll('select[aria-label=\"选择导入目标工作区\"] option').length > 2", timeout=20000)
            target_select = page.locator('select[aria-label="选择导入目标工作区"]')
            page.screenshot(path=str(ART_DIR / 'ui-05a-workspace-import-before.png'))
            target_select.select_option(value=wsB_path)
            page.wait_for_timeout(400)
            path_input = page.locator('input[placeholder*="work"]').first
            picked_value = path_input.input_value()
            btn_import = page.locator('button.dst-btn-pri').filter(has_text='导入到该工作区')
            skip_radio = page.locator('input[name="dst-conflict"][type=radio]').nth(1)
            skip_checked = skip_radio.is_checked()
            hint_visible = page.get_by_text('已选已有工作区').count() > 0
            print('[ui-e2e] picked existing workspace:', picked_value, '| button:', btn_import.inner_text(), '| skip default:', skip_checked, '| hint:', hint_visible, flush=True)
            assert norm(picked_value) == norm(wsB_path), picked_value
            assert btn_import.count() == 1
            assert skip_checked, 'existing workspace import should default to skip-existing-files'
            assert hint_visible, 'hint about merging into existing workspace missing'
            page.screenshot(path=str(ART_DIR / 'ui-05b-workspace-import-existing.png'))
            btn_import.click()
            page.wait_for_function("document.body.textContent.includes('成功导入 1 条对话')", timeout=60000)
            page.wait_for_function("document.body.textContent.includes('已并入已有工作区')", timeout=20000)
            page.screenshot(path=str(ART_DIR / 'ui-05c-workspace-imported-existing.png'))
            ws_after = list_workspaces()
            ws_b_after = next(w for w in ws_after if norm(w['path']) == norm(wsB_path))
            print('[ui-e2e] workspaces after merge:', [(w['title'], w['path'], w['sessionCount']) for w in ws_after], flush=True)
            assert len(ws_after) == len(ws_before), 'importing into an existing workspace must not create a new workspace'
            assert ws_b_after['sessionCount'] == ws_b_count_before['sessionCount'] + 1, (ws_b_count_before, ws_b_after)
            local_hello = (Path(wsB_path) / 'src' / 'hello.txt').read_text(encoding='utf-8')
            local_note = (Path(wsB_path) / 'docs' / 'note.md').read_text(encoding='utf-8')
            assert local_hello == 'LOCAL-BETA-HELLO-KEEP-ME', local_hello
            assert local_note.startswith('# BETA-NOTE'), local_note
            assert not (Path(wsB_path) / 'src' / 'hello (1).txt').exists()
            print('[ui-e2e] existing-workspace merge OK: wsB sessions', ws_b_count_before['sessionCount'], '->', ws_b_after['sessionCount'], '| local files kept', flush=True)

            # 5) Native right-click menu item check
            page.goto(f'{base}/?token={token}', wait_until='domcontentloaded')
            page.wait_for_load_state('networkidle', timeout=60000)
            page.wait_for_timeout(2500)
            dismiss_dialogs()
            page.evaluate("""() => {
              for (const w of Array.from(document.querySelectorAll('[data-row-key^="workspace:"]'))) {
                if (w.getAttribute('aria-expanded') === 'false') w.click();
              }
            }""")
            page.wait_for_timeout(600)
            ctx_menu_info = page.evaluate("""() => {
              const rows = Array.from(document.querySelectorAll('[data-row-key^="session:"]'));
              if (!rows.length) return { rows: 0 };
              const r = rows[0];
              const rect = r.getBoundingClientRect();
              r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, view: window, button: 2, clientX: rect.x + 40, clientY: rect.y + 10 }));
              return { rows: rows.length };
            }""")
            page.wait_for_timeout(1200)
            body_txt = page.locator('body').inner_text()
            menu_has_item = '导出/迁移此对话' in body_txt
            print('[ui-e2e] right-click native menu contains item:', menu_has_item, ctx_menu_info, flush=True)
            page.screenshot(path=str(ART_DIR / 'ui-07-contextmenu.png'))

            print('[ui-e2e] page_errors:', page_errors, flush=True)
            print('[ui-e2e] console_errors (filtered):', [c for c in console_errors if 'session-transfer' in c or 'Module' in c][:20], flush=True)
            if page_errors:
                failures.append('page_errors: ' + '; '.join(page_errors[:3]))
            browser.close()
    except Exception as e:
        failures.append(str(e))
        print('[ui-e2e] EXCEPTION:', e, flush=True)
        print('[ui-e2e] page_errors:', page_errors, flush=True)
        print('[ui-e2e] console_errors sample:', console_errors[:20], flush=True)
        try:
            txt = log_path.read_text(encoding='utf-8', errors='ignore')
            print('--- server log tail ---\n', txt[-4000:], flush=True)
        except Exception:
            pass
    finally:
        subprocess.run(['taskkill', '/pid', str(proc.pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        log_fd.close()

    print('[ui-e2e] screenshots saved in', ART_DIR)
    if failures:
        print('[ui-e2e] FAILED:', failures)
        sys.exit(1)
    print('[ui-e2e] ALL UI CHECKS PASSED ✔')


if __name__ == '__main__':
    main()
