"""Optional real-browser check of the member portal; isolated temporary DB, fictional members only.

Run: .venv/bin/python tests/portal_browser_check.py [screenshot-dir]
Walks the admin flow (roster import, representative, event), the first-login account setup of a
member, and every visible tab at 390px and 1280px. Fails on page errors, console errors or
horizontal scrolling at 390px.
"""
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
# Fictional roster (tab-separated like a copy from the sheet). Numbers are made up.
ROSTER = '\n'.join([
    '지부\t이름\t학교\t연락처\t운영진',
    '서부\t가나다\t테스트대\t010-0000-1111\t',
    '서부\t라마바\t테스트대\t010-0000-2222\t지부 운영진',
    '동부\t사아자\t테스트대\t010-0000-3333\t중앙운영진',
    '중부\t차카타\t테스트대\t010-0000-4444\t',
])
HEADERS = {'X-Voda-Request': '1', 'Content-Type': 'application/json'}


def launch(p):
    # Installed Chrome first; PLAYWRIGHT_CHROMIUM_PATH can point at another Chromium build.
    path = os.environ.get('PLAYWRIGHT_CHROMIUM_PATH')
    if path:
        return p.chromium.launch(executable_path=path, headless=True)
    try:
        return p.chromium.launch(channel='chrome', headless=True)
    except Exception:
        return p.chromium.launch(headless=True)


def main():
    shots = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='voda-portal-browser-') as temporary:
        env = {**os.environ, 'VODA_DATA_DIR': temporary, 'PYTHONIOENCODING': 'utf-8'}
        password = secrets.token_urlsafe(24)
        # Send test credentials through stdin, never shell arguments or logs.
        subprocess.run([sys.executable, '-c',
                        'import sys; import server; server.init_db(); server.set_admin("browser-test", sys.stdin.read())'],
                       input=password, text=True, cwd=ROOT, env=env, check=True)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        process = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'server:app', '--host', '127.0.0.1', '--port', str(port)],
                                   cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    with urllib.request.urlopen(base + '/api/health', timeout=1):
                        break
                except OSError:
                    time.sleep(.1)
            with sync_playwright() as p:
                browser = launch(p)
                run(browser, base, password, shots)
                browser.close()
        finally:
            process.terminate()
            process.wait(timeout=15)
    print('portal browser check passed')


def watch(page, errors):
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: m.type == 'error' and 'fonts' not in m.text and 'pretendard' not in m.text.lower()
            and 'ERR_' not in m.text and 'status of 401' not in m.text and errors.append(f'console: {m.text}'))


def visit_tabs(page, label, shots, errors, width):
    tabs = page.locator('nav.atabs button')
    names = [tabs.nth(i).get_attribute('data-v') for i in range(tabs.count())]
    for name in names:
        page.locator(f'nav.atabs button[data-v="{name}"]').click()
        page.wait_for_timeout(350)
        expect(page.locator('main .spin')).to_have_count(0, timeout=5000)
        overflow = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
        if width <= 400 and overflow > 0:
            errors.append(f'{label}/{name}: horizontal overflow {overflow}px at {width}px')
        if shots:
            page.screenshot(path=str(shots / f'{label}-{width}-{name}.png'), full_page=True)
    return names


def run(browser, base, password, shots):
    errors = []
    # ---------- admin ----------
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900})
    page = ctx.new_page()
    watch(page, errors)
    page.goto(base + '/portal')
    expect(page).to_have_url(base + '/portal/')
    if shots:
        page.screenshot(path=str(shots / 'login-1280.png'))
    page.get_by_role('button', name='관리자').click()
    page.locator('input[name=user]').fill('browser-test')
    page.locator('input[name=pw]').fill(password)
    page.get_by_role('button', name='로그인').click()
    expect(page.locator('nav.atabs')).to_be_visible()

    page.locator('nav.atabs button[data-v="members"]').click()
    page.locator('[data-act=m-import]').click()
    page.locator('textarea[name=rows]').fill(ROSTER)
    page.locator('form[data-form=import] button[type=submit]').click()
    expect(page.get_by_role('dialog').get_by_text('W1111', exact=True)).to_be_visible()
    if shots:
        page.screenshot(path=str(shots / 'admin-import-result.png'))
    page.locator('[data-act=close-sheet]').first.click()

    # Event open right now, no location requirement, for the west chapter.
    now_ms = int(time.time() * 1000)
    chapters = page.evaluate("fetch('/api/portal/settings').then(r => r.json()).then(d => d.chapters)")
    west = next(c['id'] for c in chapters if c['code'] == 'W')
    body = {'title': '서부 1회차 지부모임', 'kind': 'chapter', 'required': True, 'chapterId': west,
            'startsAt': now_ms + 5 * 60_000, 'endsAt': now_ms + 125 * 60_000, 'placeName': '테스트 강의실',
            'requireLocation': False, 'notice': '노트북을 지참해 주십시오.'}
    status = page.evaluate('([b, h]) => fetch("/api/portal/manage/events", {method: "POST", headers: h, body: JSON.stringify(b)}).then(r => r.status)',
                           [body, HEADERS])
    assert status in (200, 201), status
    page.reload()
    expect(page.locator('nav.atabs')).to_be_visible()
    visit_tabs(page, 'admin', shots, errors, 1280)

    # QR screen opens and draws a code.
    page.locator('nav.atabs button[data-v="checkin"]').click()
    page.locator('[data-act=qr-open]').first.click()
    expect(page.locator('#qrbox svg')).to_be_visible(timeout=8000)
    if shots:
        page.screenshot(path=str(shots / 'admin-qr-1280.png'))
    page.locator('[data-act=qr-close]').first.click()
    ctx.close()

    # ---------- member at 390px: first login, setup, tabs ----------
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=1, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    watch(page, errors)
    page.goto(base + '/portal/')
    page.locator('input[name=user]').fill('W1111')
    page.locator('input[name=pw]').fill('1111')
    page.get_by_role('button', name='로그인').click()
    expect(page.locator('form[data-form=setup]')).to_be_visible()
    if shots:
        page.screenshot(path=str(shots / 'member-setup-390.png'), full_page=True)
    page.locator('input[name=loginId]').fill('ganada')
    page.locator('input[name=pw]').fill('portal-check-2026')
    page.locator('input[name=pw2]').fill('portal-check-2026')
    page.get_by_role('button', name='저장하고 시작하기').click()
    expect(page.locator('nav.atabs')).to_be_visible()
    member_tabs = visit_tabs(page, 'member', shots, errors, 390)
    assert 'members' not in member_tabs and 'receipts' not in member_tabs, member_tabs
    ctx.close()

    # ---------- chapter staff at 390px ----------
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    watch(page, errors)
    page.goto(base + '/portal/')
    page.locator('input[name=user]').fill('W2222')
    page.locator('input[name=pw]').fill('2222')
    page.get_by_role('button', name='로그인').click()
    page.locator('input[name=loginId]').fill('ramaba')
    page.locator('input[name=pw]').fill('portal-check-2026')
    page.locator('input[name=pw2]').fill('portal-check-2026')
    page.get_by_role('button', name='저장하고 시작하기').click()
    expect(page.locator('nav.atabs')).to_be_visible()
    staff_tabs = visit_tabs(page, 'staff', shots, errors, 390)
    assert 'receipts' in staff_tabs and 'settings' not in staff_tabs, staff_tabs
    ctx.close()

    if errors:
        raise SystemExit('\n'.join(errors))


if __name__ == '__main__':
    main()
