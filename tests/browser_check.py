"""Optional real Chrome smoke check; isolated temporary DB, no production account.

Run: .venv\\Scripts\\python.exe tests\\browser_check.py
Requires: pip install playwright (uses installed Chrome, no browser download).
"""
import io
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from PIL import Image
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]


def main():
    with tempfile.TemporaryDirectory(prefix='voda-browser-') as temporary:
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
        process = None

        def start():
            nonlocal process
            process = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'server:app',
                                        '--host', '127.0.0.1', '--port', str(port)],
                                       cwd=ROOT, env=env, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL)
            for _ in range(100):
                if process.poll() is not None:
                    raise RuntimeError('Test server exited before startup')
                try:
                    with urllib.request.urlopen(base + '/api/health', timeout=1) as response:
                        if response.status == 200:
                            return
                except OSError:
                    time.sleep(.1)
            raise RuntimeError('Test server did not become ready')

        def stop():
            if process and process.poll() is None:
                process.terminate()
                process.wait(timeout=15)

        start()
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(channel='chrome', headless=True)
                context = browser.new_context()
                visitor_context = browser.new_context()  # Separate cookie jar, like incognito.
                admin = context.new_page()
                visitor = visitor_context.new_page()
                page_errors = []
                bad_responses = []
                for page in (admin, visitor):
                    page.on('pageerror', lambda error: page_errors.append(str(error)))
                    page.on('response', lambda response: bad_responses.append(
                        (response.status, response.url.split(base)[-1]))
                        if response.url.startswith(base) and response.status >= 400
                        and response.status not in (401, 403) else None)
                    page.on('dialog', lambda dialog: dialog.accept())

                def visit(path):
                    visitor.goto(base + path, wait_until='networkidle')

                def save(title, body):
                    admin.locator('#editor-form [name=title]').fill(title)
                    admin.locator('#editor-form [name=body]').fill(body)
                    admin.locator('#save-button').click()
                    expect(admin.locator('#admin-message')).to_have_text('저장했습니다.')
                    expect(admin.locator('#admin-toast')).to_contain_text('반영 완료')
                    expect(admin.locator('#admin-toast')).to_contain_text(title)

                def new():
                    admin.locator('#new-button').click()

                admin.goto(base + '/admin')
                admin.locator('#login-form [name=username]').fill('browser-test')
                admin.locator('#login-form [name=password]').fill('wrong-password')
                admin.locator('#login-form button').click()
                expect(admin.locator('#login-message')).to_contain_text('확인')
                admin.locator('#login-form [name=password]').fill(password)
                admin.locator('#login-form button').click()
                expect(admin.locator('#admin-workspace')).to_be_visible()
                expect(admin.locator('#save-button')).to_be_enabled()
                admin.locator('[name=pinned]').check()
                save('브라우저 공지', '공지 본문')
                visit('/')
                expect(visitor.locator('#home-posts')).to_contain_text('브라우저 공지')
                visitor.locator('#home-posts a').filter(has_text='브라우저 공지').click()
                expect(visitor.locator('.board-detail-body')).to_have_text('공지 본문')
                visitor.locator('#voda-board-back').click()
                expect(visitor.locator('#voda-board-list')).to_be_visible()
                save('수정 공지', '수정 본문')
                admin.reload(wait_until='networkidle')
                admin.locator('#admin-list button').filter(has_text='수정 공지').click()
                expect(admin.locator('[name=body]')).to_have_value('수정 본문')
                for number in range(7):
                    new()
                    admin.locator('[name=category]').select_option(['notice', 'activity', 'recruit'][number % 3])
                    if number < 3:
                        admin.locator('[name=pinned]').check()
                    save(f'페이지 테스트 {number}', '목록 본문')
                visit('/board')
                expect(visitor.locator('#voda-board-posts .board-post-item')).to_have_count(6)
                expect(visitor.locator('#voda-board-pinned a')).to_have_count(2)
                visitor.locator('#voda-board-pagination button').filter(has_text='2').click()
                expect(visitor.locator('#voda-board-posts .board-post-item')).to_have_count(2)
                for category in ['notice', 'activity', 'recruit']:
                    visitor.locator(f'[data-board-category={category}]').click()
                    assert visitor.locator('.board-post-item').count() > 0
                visitor.locator('[data-board-category=all]').click()
                visitor.locator('[name=keyword]').fill('수정 공지')
                visitor.locator('#voda-board-search button').click()
                expect(visitor.locator('.board-post-item')).to_have_count(1)
                admin.locator('#admin-list button').filter(has_text='수정 공지').click()
                admin.locator('#delete-button').click()
                expect(admin.locator('#admin-message')).to_have_text('삭제했습니다.')
                visit('/')
                expect(visitor.locator('#home-posts')).not_to_contain_text('수정 공지')
                visit('/board')
                expect(visitor.locator('#voda-board-posts')).not_to_contain_text('수정 공지')
                print('PASS: board CRUD, home/detail, categories/search/pagination/pinned')

                board_files = []
                for color in ['green', 'purple']:
                    raw = io.BytesIO()
                    Image.new('RGB', (120, 80), color).save(raw, format='PNG')
                    board_files.append({'name': color + '.png', 'mimeType': 'image/png', 'buffer': raw.getvalue()})
                new()
                expect(admin.locator('#image-input')).to_be_visible()
                admin.locator('#image-input').set_input_files(board_files)
                save('사진 첨부 공지', '사진 본문')
                visit('/board')
                photo_post = visitor.locator('.board-post-item a').filter(has_text='사진 첨부 공지')
                expect(photo_post.locator('.feed-photo')).to_have_text('사진 2')
                photo_post.click()
                expect(visitor.locator('.board-photo')).to_have_count(2)
                visitor.wait_for_function("Array.from(document.querySelectorAll('.board-photo')).every(i => i.complete && i.naturalWidth > 0)")
                assert visitor.title() == '사진 첨부 공지 | VODA 게시판'

                admin.locator('[data-tab=settings]').click()
                expect(admin.locator('#settings-panel')).to_be_visible()
                expect(admin.locator('#nav-rows li')).to_have_count(6)
                admin.locator('#nav-rows input[aria-label="5번 메뉴 이름"]').fill('게시판')
                admin.locator('#add-category-button').click()
                admin.locator('#category-rows li').last.locator('input').fill('스터디')
                admin.locator('#category-rows li').last.locator('button').filter(has_text='메뉴에 추가').click()
                admin.locator('#settings-form [name=googleVerification]').fill('<meta name="google-site-verification" content="browser-check-code" />')
                admin.locator('#settings-save-button').click()
                expect(admin.locator('#settings-message')).to_contain_text('저장했습니다')
                visit('/board')
                expect(visitor.locator('#site-nav a').filter(has_text='게시판')).to_have_attribute('aria-current', 'page')
                study_filter = visitor.locator('#voda-board-list .filter-btn').filter(has_text='스터디')
                expect(study_filter).to_be_visible()
                visitor.locator('#site-nav a').filter(has_text='스터디').click()
                visitor.wait_for_url('**/board?category=cat-*')
                expect(visitor.locator('#site-nav a').filter(has_text='스터디')).to_have_attribute('aria-current', 'page')
                expect(study_filter).to_have_attribute('aria-pressed', 'true')
                assert 'content="browser-check-code"' in visitor.content()
                admin.locator('[data-tab=board]').click()
                expect(admin.locator('#settings-panel')).to_be_hidden()
                expect(admin.locator('[name=category] option').filter(has_text='스터디')).to_have_count(1)
                print('PASS: board photo attachments, admin-edited menu/categories/verification')

                admin.locator('[data-tab=apply]').click()
                expect(admin.locator('#apply-panel')).to_be_visible()
                expect(admin.locator('#apply-form [name=status]')).to_have_value('모집 종료')
                admin.locator('#apply-form [name=open][value=true]').check()
                expect(admin.locator('#apply-form [name=status]')).to_have_value('모집 중')
                admin.locator('#apply-form [name=heading]').fill('2기 신입 회원 모집')
                admin.locator('#apply-form [name=pageBody]').fill('지원 안내 첫 줄\n둘째 줄')
                admin.locator('#add-apply-button').click()
                admin.locator('#apply-button-rows li').last.locator('input').nth(0).fill('지원서 작성')
                admin.locator('#apply-button-rows li').last.locator('input').nth(1).fill('https://example.org/form')
                admin.locator('#apply-photo-input').set_input_files(board_files[:1])
                admin.locator('#apply-save-button').click()
                expect(admin.locator('#apply-message')).to_have_text('저장했습니다. 방문자 화면에 바로 반영됩니다.')
                expect(admin.locator('#admin-toast a')).to_have_attribute('href', '/apply')
                admin.locator('.admin-toast-close').click()
                expect(admin.locator('#admin-toast')).to_be_hidden()
                visit('/apply')
                expect(visitor.locator('#apply-tag')).to_have_text('모집 중')
                expect(visitor.locator('#apply-heading')).to_have_text('2기 신입 회원 모집')
                expect(visitor.locator('#apply-copy')).to_have_text('지원 안내 첫 줄\n둘째 줄')
                form_link = visitor.locator('#apply-buttons a').filter(has_text='지원서 작성')
                expect(form_link).to_have_attribute('href', 'https://example.org/form')
                expect(form_link).to_have_attribute('target', '_blank')
                visitor.wait_for_function("document.querySelector('.apply-poster')?.naturalWidth > 0")
                admin.locator('[data-tab=board]').click()
                expect(admin.locator('#apply-panel')).to_be_hidden()
                expect(admin.locator('.admin-layout')).to_be_visible()
                print('PASS: admin-edited Apply page status/text/buttons/poster')

                files = []
                for color in ['red', 'blue']:
                    raw = io.BytesIO()
                    Image.new('RGB', (80, 60), color).save(raw, format='PNG')
                    files.append({'name': color + '.png', 'mimeType': 'image/png', 'buffer': raw.getvalue()})
                admin.locator('[data-tab=activities]').click()
                expect(admin.locator('#list-heading')).to_have_text('Activities 목록')
                expect(admin.locator('#image-input')).to_be_visible()
                admin.locator('#image-input').set_input_files(files)
                save('활동 검증', '활동 설명')
                original = admin.locator('#image-preview img').first.get_attribute('src')
                admin.locator('[aria-label="사진 뒤로 이동"]').first.click()
                admin.locator('#save-button').click()
                expect(admin.locator('#admin-message')).to_have_text('저장했습니다.')
                admin.reload(wait_until='networkidle')
                admin.locator('[data-tab=activities]').click()
                admin.locator('#admin-list button').filter(has_text='활동 검증').click()
                assert admin.locator('#image-preview img').nth(1).get_attribute('src') == original
                visit('/activities')
                expect(visitor.locator('.activity-slide')).to_have_count(2)
                expect(visitor.locator('.activity-slide').first).to_be_visible()
                visitor.locator('.activity-next').click()
                expect(visitor.locator('.activity-slide').nth(1)).to_be_visible()
                assert visitor.locator('.activity-slide').nth(1).locator('img').evaluate(
                    'img => img.complete && img.naturalWidth > 0')
                admin.locator('[data-tab=projects]').click()
                visit('/')
                expect(visitor.locator('#home-posts')).to_contain_text('활동 검증')
                visitor.locator('#home-notices [data-category=activity]').click()
                expect(visitor.locator('#home-posts')).to_contain_text('활동 검증')
                expect(visitor.locator('.home-more')).to_have_attribute('href', '/activities')
                visitor.locator('#home-posts a').filter(has_text='활동 검증').click()
                assert '/activities#activity-' in visitor.url
                expect(visitor.locator('.activity-copy')).to_contain_text('활동 설명')
                visit('/')
                visitor.locator('#home-notices [data-category=notice]').click()
                expect(visitor.locator('#home-posts')).not_to_contain_text('활동 검증')
                expect(admin.locator('[name=projectCategory]')).to_be_visible()
                admin.locator('[name=projectCategory]').fill('데이터 분석')
                admin.locator('[name=link]').fill('https://example.org/')
                admin.locator('#image-input').set_input_files(files[:1])
                save('프로젝트 검증', '프로젝트 설명')
                visit('/projects')
                expect(visitor.locator('.project-entry')).to_contain_text('프로젝트 검증')
                expect(visitor.locator('.project-entry .project-category')).to_have_text('데이터 분석')
                expect(visitor.locator('.managed-project-link')).to_have_attribute('href', 'https://example.org/')
                visitor.locator('[data-project-tab=analysis]').click()
                analysis = visitor.frame_locator('.project-analysis-frame')
                expect(analysis.locator('h1')).to_have_text('독립운동가 관계망')
                expect(analysis.locator('#net canvas')).to_be_visible()
                expect(analysis.locator('#orgList .org-item')).to_have_count(55)
                expect(analysis.locator('#stats')).to_have_text('인물 208 · 단체 55 · 사건 50 · 관계 492')
                analysis.locator('#q').fill('안중근')
                analysis.locator('#q').press('Tab')
                expect(analysis.locator('#panel h2')).to_contain_text('안중근')
                assert analysis.locator('#panel .edge-item').count() > 0
                analysis.locator('#mSnap').click()
                expect(analysis.locator('#snapCtl')).to_be_visible()
                analysis.locator('#yr').fill('1932')
                expect(analysis.locator('#yrv')).to_have_text('1932')
                analysis.locator('#mRange').click()
                analysis.locator('#r1').fill('1910')
                expect(analysis.locator('#r1v')).to_have_text('1910')
                analysis.locator('#reset').click()
                expect(analysis.locator('#panel h2')).to_have_text('관계망 읽는 법')
                analysis.locator('#orgList .org-item').first.click()
                expect(analysis.locator('#panel h2')).not_to_have_text('관계망 읽는 법')
                analysis.locator('#tgEvents').uncheck()
                analysis.locator('#tgEvents').check()
                expect(visitor.locator('.project-analysis-frame')).to_have_attribute('sandbox', 'allow-scripts allow-downloads')
                # Standalone view also works without external fonts or CDN fallback.
                visitor_context.route('https://fonts.googleapis.com/**', lambda route: route.abort())
                visitor_context.route('https://fonts.gstatic.com/**', lambda route: route.abort())
                visitor_context.route('https://cdnjs.cloudflare.com/**', lambda route: route.abort())
                visit('/analysis/')
                expect(visitor.locator('#net canvas')).to_be_visible()
                visitor.set_viewport_size({'width': 390, 'height': 844})
                # Mobile: the relation panel is a bottom sheet (visible) that leaves most of the graph free.
                expect(visitor.locator('#panel')).to_be_visible()
                assert visitor.evaluate("document.getElementById('panel').getBoundingClientRect().height <= innerHeight * 0.4")
                expect(visitor.locator('#net canvas')).to_be_visible()
                assert visitor.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                visitor.set_viewport_size({'width': 1280, 'height': 720})
                print('PASS: photos/projects, embedded analysis search/timeline/relations, standalone/mobile/offline dependencies')

                for path in ['/', '/about', '/activities', '/projects', '/board', '/apply']:
                    visit(path)
                    visitor.locator('img').evaluate_all("imgs => imgs.forEach(img => img.loading = 'eager')")
                    visitor.wait_for_function('Array.from(document.images).every(img => img.complete)')
                    assert visitor.locator('img').evaluate_all('imgs => imgs.every(img => img.naturalWidth > 0)'), path
                    expect(visitor.locator('#site-header .nav')).to_be_attached()
                visitor.set_viewport_size({'width': 390, 'height': 844})
                visit('/')
                visitor.locator('.menu-button').click()
                expect(visitor.locator('#site-header .nav')).to_be_visible()
                admin.set_viewport_size({'width': 390, 'height': 844})
                expect(admin.locator('#save-button')).to_be_visible()
                assert admin.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                admin.locator('#logout-button').click()
                expect(admin.locator('#login-panel')).to_be_visible()
                denied = context.request.post(base + '/api/content/board',
                                              headers={'X-Voda-Request': '1'},
                                              data={'title': 'denied', 'content': 'denied'})
                assert denied.status == 401
                stop()
                start()
                visit('/activities')
                expect(visitor.locator('.activity-row')).to_contain_text('활동 검증')
                assert visitor.locator('.activity-slide img').first.evaluate('img => img.complete && img.naturalWidth > 0')
                visit('/board')
                expect(visitor.locator('#voda-board-posts')).to_contain_text('페이지 테스트')
                visit('/projects')
                expect(visitor.locator('.project-entry')).to_contain_text('프로젝트 검증')
                assert not page_errors, page_errors
                assert not bad_responses, bad_responses
                print('PASS: page images/navigation/mobile, logout write denial, restart persistence, no unexpected HTTP/page errors')
                browser.close()
        finally:
            stop()


if __name__ == '__main__':
    main()
