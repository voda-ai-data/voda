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


def menu_tabs(page):
    """Every tab reachable from the full menu, in menu order: [(section id, tab id)]."""
    page.locator('[data-act=menu-open]').click()
    expect(page.locator('#mega')).to_be_visible()
    found = []
    for sec in [b.get_attribute('data-v') for b in page.locator('#mega [data-act=menu-sec]').all()]:
        page.locator(f'#mega [data-act=menu-sec][data-v="{sec}"]').click()
        found += [(sec, b.get_attribute('data-v')) for b in page.locator('#mega [data-act=tab]').all()]
    page.keyboard.press('Escape')
    expect(page.locator('#mega')).to_have_count(0)
    return found


def go(page, tab):
    """Open a tab through the full menu (대분류 -> 중분류 -> 소분류)."""
    page.locator('[data-act=menu-open]').click()
    for sec in [b.get_attribute('data-v') for b in page.locator('#mega [data-act=menu-sec]').all()]:
        page.locator(f'#mega [data-act=menu-sec][data-v="{sec}"]').click()
        item = page.locator(f'#mega [data-act=tab][data-v="{tab}"]')
        if item.count():
            item.click()
            expect(page.locator('#mega')).to_have_count(0)
            expect(page.locator(f'.subnav [data-v="{tab}"][aria-current=page]')).to_be_visible()
            return
    raise AssertionError(f'tab {tab} not in menu')


def visit_tabs(page, label, shots, errors, width):
    entries = menu_tabs(page)
    if shots:
        page.locator('[data-act=menu-open]').click()
        page.screenshot(path=str(shots / f'{label}-{width}-menu.png'))
        page.keyboard.press('Escape')
    for _, name in entries:
        go(page, name)
        page.wait_for_timeout(300)
        expect(page.locator('main .spin')).to_have_count(0, timeout=5000)
        overflow = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
        if width <= 400 and overflow > 0:
            errors.append(f'{label}/{name}: horizontal overflow {overflow}px at {width}px')
        if shots:
            page.screenshot(path=str(shots / f'{label}-{width}-{name}.png'), full_page=True)
    return [name for _, name in entries]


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

    go(page, 'members')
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
    past = {**body, 'title': '서부 0회차 지부모임', 'startsAt': now_ms - 3 * 3600_000, 'endsAt': now_ms - 3600_000}
    status = page.evaluate('([b, h]) => fetch("/api/portal/manage/events", {method: "POST", headers: h, body: JSON.stringify(b)}).then(r => r.status)',
                           [past, HEADERS])
    assert status in (200, 201), status
    page.reload()
    expect(page.locator('nav.atabs')).to_be_visible()

    # Sheet import: paste a table, map, preview, apply.
    go(page, 'attimport')
    page.locator('[data-act=imp-src][data-v=text]').click()
    page.locator('form[data-form=imp-text] textarea').fill('지부\t이름\t학교\t연락처\t서부 0회차 지부모임\n서부\t가나다\t테스트대\t010-0000-1111\t1\n서부\t없는회원\t\t\t1\n')
    page.locator('form[data-form=imp-text] button[type=submit]').click()
    expect(page.locator('.map-row')).to_have_count(1)              # the school column is detected, not mapped to an event
    expect(page.locator('select[data-chg=imp-school]')).to_have_value('2')
    expect(page.get_by_text('제외한 열: 연락처')).to_be_visible()
    page.locator('[data-act=imp-preview]').click()
    expect(page.get_by_text('미리보기 결과')).to_be_visible()
    expect(page.get_by_text('명단과 연결되지 않은 줄 1')).to_be_visible()
    if shots:
        page.screenshot(path=str(shots / 'admin-1280-import-preview.png'), full_page=True)
    page.locator('[data-act=imp-apply]').click()
    page.locator('[data-act=ask-yes]').click()
    expect(page.locator('#toast')).to_contain_text('출결 1건을 반영했습니다')

    # Direct edit: mark everyone shown absent for the latest started event and save.
    go(page, 'attedit')
    page.locator('[data-act=edit-all][data-v=absent]').click()
    expect(page.locator('.edit-row.changed')).to_have_count(1)
    if shots:
        page.screenshot(path=str(shots / 'admin-1280-attedit.png'), full_page=True)
    page.locator('form[data-form=attedit] button[type=submit]').click()
    expect(page.locator('#toast')).to_contain_text('출결 1건을 저장했습니다')
    visit_tabs(page, 'admin', shots, errors, 1280)

    # QR screen opens and draws a code.
    go(page, 'checkin')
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
    # Correction request for the past meeting, from the attendance list.
    go(page, 'attendance')
    page.locator('[data-act=go-corr]').first.click()
    page.wait_for_load_state('networkidle')
    page.locator('form[data-form=corr] textarea[name=reason]').fill('19:05에 도착했으나 QR 스캔 오류로 출석이 기록되지 않았습니다.')
    page.locator('form[data-form=corr] button[type=submit]').click()
    expect(page.locator('#toast')).to_contain_text('정정 신청을 제출했습니다')
    expect(page.get_by_text('처리 대기', exact=True)).to_be_visible()
    member_tabs = visit_tabs(page, 'member', shots, errors, 390)
    assert 'members' not in member_tabs and 'receipts' not in member_tabs and 'correction' in member_tabs, member_tabs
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
    # The west chapter staff approves it and sees the change history on the board cell.
    go(page, 'corrmgmt')
    expect(page.locator('.subnav [data-v=corrmgmt] .badge-n')).to_have_text('1')
    page.locator('[data-act=corr-ok]').click()
    expect(page.locator('#toast')).to_contain_text('출결에 반영되었습니다')
    go(page, 'board')
    page.locator('[data-act=cell][data-s]').first.click()
    expect(page.locator('#att-log')).to_contain_text('정정 승인')
    if shots:
        page.screenshot(path=str(shots / 'staff-390-cell-history.png'))
    page.locator('[data-act=close-sheet]').first.click()
    staff_tabs = visit_tabs(page, 'staff', shots, errors, 390)
    assert 'receipts' in staff_tabs and 'corrmgmt' in staff_tabs and 'settings' not in staff_tabs, staff_tabs
    ctx.close()

    if errors:
        raise SystemExit('\n'.join(errors))


if __name__ == '__main__':
    main()
