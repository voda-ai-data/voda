import io
import json
from fastapi.testclient import TestClient
from PIL import Image
import pytest
import server
from server import app, set_admin, db

PASSWORD = 'a-test-only-password-2026'
set_admin('tester', PASSWORD)
HEADERS = {'X-Voda-Request': '1'}

_client_number = 0


def new_client():
    """Each client gets its own address so the login rate limit never leaks between tests."""
    global _client_number
    _client_number += 1
    return TestClient(app, client=(f'10.0.0.{_client_number}', 50000))


def authenticated():
    client = new_client()
    result = client.post('/api/auth/login', json={'username': 'tester', 'password': PASSWORD}, headers=HEADERS)
    assert result.status_code == 200
    return client

def test_auth_csrf_and_private_files():
    visitor = new_client()
    assert visitor.post('/api/content/board', json={'title': 'x', 'content': 'y'}, headers=HEADERS).status_code == 401
    client = authenticated()
    assert client.get('/api/auth/me').json()['username'] == 'tester'
    assert client.post('/api/content/board', json={'title': 'x', 'content': 'y'}).status_code == 403
    assert client.post('/api/content/board', json={'title': 'x', 'content': 'y'}, headers={**HEADERS, 'Origin': 'https://evil.example'}).status_code == 403
    for path in ['/server.py', '/data/voda.sqlite3', '/.git/config', '/requirements.txt', '/docs', '/openapi.json',
                 '/AGENTS.md', '/seed.py', '/manage.py']:
        assert visitor.get(path).status_code == 404
    assert client.post('/api/auth/logout', headers=HEADERS).status_code == 200
    assert client.get('/api/auth/me').status_code == 401

def test_board_shared_persistent_crud_conflict_search():
    client = authenticated()
    value = {'title': '통합 테스트 공지', 'content': '<script>alert(1)</script>\n본문', 'pinned': True, 'category': 'notice'}
    response = client.post('/api/content/board', json=value, headers=HEADERS)
    assert response.status_code == 201, response.text
    post = response.json()
    public = new_client()
    assert public.get('/api/content/board?q=통합&category=notice').json()[0] == post
    assert public.get('/api/content/board/' + post['id']).json() == post
    with db() as c:
        assert c.execute('SELECT 1 FROM items WHERE id=?', (post['id'],)).fetchone()
    edited = client.put('/api/content/board/' + post['id'], json={**value, 'title': '수정 공지', 'updatedAt': post['updatedAt']}, headers=HEADERS)
    assert edited.status_code == 200
    assert client.put('/api/content/board/' + post['id'], json={**value, 'updatedAt': post['updatedAt']}, headers=HEADERS).status_code == 409
    assert client.delete('/api/content/board/' + post['id'], params={'updatedAt':post['updatedAt']}, headers=HEADERS).status_code == 409
    assert client.delete('/api/content/board/' + post['id'], params={'updatedAt':edited.json()['updatedAt']}, headers=HEADERS).status_code == 200
    assert public.get('/api/content/board/' + post['id']).status_code == 404

def test_photos_content_validation_and_order():
    client = authenticated()
    assert client.post('/api/photos', files={'file':('fake.png',b'<script>bad</script>','image/png')}, headers=HEADERS).status_code == 422
    assert client.post('/api/photos', files={'file':('large.png',b'x'*(10*1024*1024+1),'image/png')}, headers=HEADERS).status_code == 413
    ids=[]
    for color in ['red', 'blue']:
        raw=io.BytesIO(); Image.new('RGB',(20,20),color).save(raw,format='PNG')
        r=client.post('/api/photos',files={'file':(color+'.png',raw.getvalue(),'image/png')},headers=HEADERS)
        assert r.status_code == 201, r.text
        photo=r.json(); ids.append({'id':photo['id']})
        assert new_client().get(photo['url']).headers['content-type'] == 'image/webp'
    value={'title':'활동 테스트','description':'활동 기록','photos':list(reversed(ids))}
    result=client.post('/api/content/activities',json=value,headers=HEADERS)
    assert result.status_code == 201
    assert [p['id'] for p in result.json()['photos']] == [p['id'] for p in reversed(ids)]
    assert client.post('/api/content/projects',json={**value,'link':'javascript:alert(1)'},headers=HEADERS).status_code == 422
    assert client.post('/api/content/projects',json=value,headers=HEADERS).status_code == 422
    assert client.post('/api/content/projects',json={**value,'photos':ids[:1],'link':'https://example.org'},headers=HEADERS).status_code == 201
    assert client.post('/api/content/board',json={'title':'  ','content':'abc'},headers=HEADERS).status_code == 422
    assert client.post('/api/content/activities',json={**value,'photos':[{'id':'missing'}]},headers=HEADERS).status_code == 422

def test_photo_size_and_pixel_boundaries():
    client = authenticated()
    raw = io.BytesIO()
    Image.new('RGB', (20, 20), 'red').save(raw, format='PNG')
    # A valid PNG plus trailing padding exercises the exact multipart byte cap.
    padded = raw.getvalue().ljust(10 * 1024 * 1024, b'\0')
    assert client.post('/api/photos', files={'file': ('limit.png', padded, 'image/png')}, headers=HEADERS).status_code == 201
    assert client.post('/api/photos', files={'file': ('over.png', padded + b'\0', 'image/png')}, headers=HEADERS).status_code == 413
    for height, expected in [(8000, 201), (8001, 422)]:
        raw = io.BytesIO()
        with Image.new('RGB', (5000, height), 'white') as img:
            img.save(raw, format='JPEG')
        response = client.post('/api/photos', files={'file': ('pixels.jpg', raw.getvalue(), 'image/jpeg')}, headers=HEADERS)
        assert response.status_code == expected, response.text
        if expected == 201:
            media = client.get(response.json()['url'])
            with Image.open(io.BytesIO(media.content)) as saved:
                assert max(saved.size) <= 2400


def test_static_navigation_and_login_rate_limit():
    client=new_client()
    for path in ['/', '/about.html','/activities.html','/projects.html','/board.html','/apply.html','/admin.html','/api.js','/analysis/index.html']:
        assert client.get(path).status_code == 200
    for _ in range(10):
        assert client.post('/api/auth/login',json={'username':'invalid','password':'wrong'},headers=HEADERS).status_code == 401
    assert client.post('/api/auth/login',json={'username':'invalid','password':'wrong'},headers=HEADERS).status_code == 429

def test_clean_page_urls_and_legacy_redirects():
    client = new_client()
    for name in ['about', 'activities', 'projects', 'board', 'apply', 'admin']:
        assert client.get('/' + name).status_code == 200
        response = client.get('/' + name + '.html?id=a%2Fb&x=1', follow_redirects=False)
        assert response.status_code == 308
        assert response.headers['location'] == '/' + name + '?id=a%2Fb&x=1'
    for old, new in [('/index.html', '/'), ('/analysis/index.html', '/analysis/')]:
        response = client.get(old, follow_redirects=False)
        assert response.status_code == 308
        assert response.headers['location'] == new
        assert client.get(new).status_code == 200
    assert client.get('/analysis/vis-network.min.js').status_code == 200
    for path in ['/server', '/data/voda', '/missing', '/missing.html']:
        assert client.get(path).status_code == 404


def test_username_whitespace_is_normalized():
    set_admin('  spaced-admin  ', PASSWORD)
    client = new_client()
    assert client.post('/api/auth/login', json={'username': 'spaced-admin ', 'password': PASSWORD}, headers=HEADERS).json() == {'username': 'spaced-admin'}


def test_body_cap_applies_without_content_length():
    def chunks(count):
        for _ in range(count):
            yield b'x' * 65536
    client = new_client()
    # Unauthenticated and chunked: rejected after the cap, not read to the end.
    assert client.post('/api/photos', content=chunks(200), headers={**HEADERS, 'content-type': 'multipart/form-data; boundary=x'}).status_code == 413
    assert client.post('/api/auth/login', content=chunks(20), headers={**HEADERS, 'content-type': 'application/json'}).status_code == 413


def test_bad_input_is_422_not_500():
    client = authenticated()
    assert client.post('/api/content/projects', json={'title': 'a', 'description': 'b', 'link': 'http://[abc'}, headers=HEADERS).status_code == 422
    assert client.post('/api/content/projects', json={'title': 'a', 'description': 'b', 'link': '//evil.example'}, headers=HEADERS).status_code == 422
    assert client.post('/api/content/projects', json={'title': '내부 링크', 'description': 'b', 'link': '/analysis/'}, headers=HEADERS).status_code == 201
    raw = io.BytesIO()
    server.Image.new('RGB', (64, 64), 'red').save(raw, format='PNG')
    broken = bytearray(raw.getvalue())
    broken[60:80] = b'\xff' * 20  # corrupt the IDAT chunk
    assert client.post('/api/photos', files={'file': ('broken.png', bytes(broken), 'image/png')}, headers=HEADERS).status_code == 422


def upload(client, color='green'):
    raw = io.BytesIO()
    server.Image.new('RGB', (16, 16), color).save(raw, format='PNG')
    response = client.post('/api/photos', files={'file': (color + '.png', raw.getvalue(), 'image/png')}, headers=HEADERS)
    assert response.status_code == 201
    return response.json()['id']


def photo_exists(photo_id):
    with db() as conn:
        return conn.execute('SELECT 1 FROM photos WHERE id=?', (photo_id,)).fetchone() is not None


def test_photos_are_deleted_with_their_post():
    client = authenticated()
    first, second = upload(client, 'red'), upload(client, 'blue')
    item = client.post('/api/content/activities', json={'title': 'gc', 'description': 'd', 'photos': [{'id': first}, {'id': second}]}, headers=HEADERS).json()
    item = client.put('/api/content/activities/' + item['id'], json={'title': 'gc', 'description': 'd', 'photos': [{'id': second}], 'updatedAt': item['updatedAt']}, headers=HEADERS).json()
    assert not photo_exists(first) and photo_exists(second)
    assert new_client().get('/media/' + first).status_code == 404
    assert client.delete('/api/content/activities/' + item['id'], params={'updatedAt': item['updatedAt']}, headers=HEADERS).status_code == 200
    assert not photo_exists(second)
    orphan = upload(client, 'white')
    with db() as conn:
        assert server.purge_orphan_photos(conn, older_than=-1) >= 1
    assert not photo_exists(orphan)


def test_list_filters_and_paging_in_sql():
    client = authenticated()
    for n in range(3):
        client.post('/api/content/board', json={'title': f'페이지%_{n}', 'content': 'x', 'category': 'recruit'}, headers=HEADERS)
    public = new_client()
    assert len(public.get('/api/content/board', params={'q': '페이지%_', 'category': 'recruit'}).json()) == 3
    assert len(public.get('/api/content/board', params={'q': '페이지%_', 'limit': 2}).json()) == 2
    assert len(public.get('/api/content/board', params={'q': '페이지%_', 'limit': 2, 'offset': 2}).json()) == 1
    assert public.get('/api/content/board', params={'q': '페이지%_', 'category': 'notice'}).json() == []


def test_seed_is_idempotent_and_respects_deletion():
    import seed
    added = seed.seed()
    assert added == len(json.loads(seed.SEED_FILE.read_text(encoding='utf-8')))
    assert seed.seed() == 0
    public = new_client()
    projects = {p['id']: p for p in public.get('/api/content/projects').json()}
    network = projects['voda-20261010-independence-network']
    assert network['link'] == '/analysis/' and network['photos'] == []
    client = authenticated()
    assert client.delete('/api/content/projects/' + network['id'], params={'updatedAt': network['updatedAt']}, headers=HEADERS).status_code == 200
    assert seed.seed() == 0  # a deliberately deleted seed post stays deleted
    assert list((server.DATA / 'backups').glob('before-seed-*.sqlite3'))


def test_manage_backup_and_retention(tmp_path):
    import manage
    for _ in range(3):
        assert manage.main(['backup', '--keep', '2']) == 0
    assert len(list((server.DATA / 'backups').glob('voda-*.sqlite3'))) <= 2
    with pytest.raises(SystemExit):
        manage.main(['backup', '--output', str(server.DB)])


def test_health_and_headers():
    client = new_client()
    assert client.get('/api/health').json() == {'status': 'ok'}
    page = client.get('/board')
    assert page.headers['cache-control'] == 'no-cache' and page.headers['x-frame-options'] == 'SAMEORIGIN'
    assert client.get('/api/content/board').headers['cache-control'] == 'no-store'
    assert client.post('/api/content/board', json={}).headers['x-content-type-options'] == 'nosniff'


def current_settings():
    return new_client().get('/api/settings').json()


def settings_body(settings, **changes):
    body = {key: settings[key] for key in ('nav', 'categories', 'siteDescription', 'googleVerification', 'naverVerification', 'updatedAt')}
    return {**body, **changes}


def test_settings_defaults_auth_and_validation():
    settings = current_settings()
    assert [item['id'] for item in settings['nav']][:2] == ['home', 'about']
    assert {c['id'] for c in settings['categories']} >= {'notice', 'activity', 'recruit'}
    assert new_client().put('/api/settings', json=settings_body(settings), headers=HEADERS).status_code == 401
    client = authenticated()
    bad_link = settings_body(settings, nav=settings['nav'] + [{'id': 'x', 'label': 'x', 'href': 'javascript:alert(1)', 'visible': True}])
    assert client.put('/api/settings', json=bad_link, headers=HEADERS).status_code == 422
    duplicate = settings_body(settings, categories=settings['categories'] + [settings['categories'][0]])
    assert client.put('/api/settings', json=duplicate, headers=HEADERS).status_code == 422
    hidden = settings_body(settings, nav=[{**item, 'visible': False} for item in settings['nav']])
    assert client.put('/api/settings', json=hidden, headers=HEADERS).status_code == 422
    assert client.put('/api/settings', json=settings_body(settings, googleVerification='<meta>'), headers=HEADERS).status_code == 422


def test_settings_save_conflict_and_category_in_use():
    client = authenticated()
    settings = current_settings()
    nav = settings['nav'] + [{'id': 'menu-study', 'label': '스터디 게시판', 'href': '/board?category=study', 'visible': True}]
    categories = settings['categories'] + [{'id': 'study', 'label': '스터디'}]
    saved = client.put('/api/settings', json=settings_body(settings, nav=nav, categories=categories), headers=HEADERS)
    assert saved.status_code == 200, saved.text
    saved = saved.json()
    assert saved['nav'][-1]['label'] == '스터디 게시판' and saved['updatedAt'] > settings['updatedAt']
    assert client.put('/api/settings', json=settings_body(settings), headers=HEADERS).status_code == 409
    post = client.post('/api/content/board', json={'title': '스터디 글', 'content': 'x', 'category': 'study'}, headers=HEADERS)
    assert post.status_code == 201
    assert client.post('/api/content/board', json={'title': 'x', 'content': 'x', 'category': 'nope'}, headers=HEADERS).status_code == 422
    removed = settings_body(saved, categories=[c for c in saved['categories'] if c['id'] != 'study'])
    response = client.put('/api/settings', json=removed, headers=HEADERS)
    assert response.status_code == 409 and '스터디' in response.json()['detail']
    post = post.json()
    assert client.delete('/api/content/board/' + post['id'], params={'updatedAt': post['updatedAt']}, headers=HEADERS).status_code == 200
    assert client.put('/api/settings', json=removed, headers=HEADERS).status_code == 200


def test_board_posts_accept_photos():
    client = authenticated()
    first, second = upload(client, 'red'), upload(client, 'blue')
    value = {'title': '사진 공지', 'content': '본문', 'category': 'notice', 'photos': [{'id': second}, {'id': first}]}
    post = client.post('/api/content/board', json=value, headers=HEADERS)
    assert post.status_code == 201, post.text
    post = post.json()
    assert [p['id'] for p in post['photos']] == [second, first]
    assert new_client().get('/api/content/board/' + post['id']).json()['photos'][0]['url'] == '/media/' + second
    with db() as conn:
        server.purge_orphan_photos(conn, older_than=-1)
    assert photo_exists(first) and photo_exists(second)  # attached board photos are not orphans
    post = client.put('/api/content/board/' + post['id'], json={**value, 'photos': [{'id': second}], 'updatedAt': post['updatedAt']}, headers=HEADERS).json()
    assert not photo_exists(first)
    assert client.delete('/api/content/board/' + post['id'], params={'updatedAt': post['updatedAt']}, headers=HEADERS).status_code == 200
    assert not photo_exists(second)
    too_many = {**value, 'photos': [{'id': f'p{n}'} for n in range(21)]}
    assert client.post('/api/content/board', json=too_many, headers=HEADERS).status_code == 422


def test_search_engine_files_and_page_metadata():
    client = authenticated()
    settings = current_settings()
    assert client.put('/api/settings', json=settings_body(settings, googleVerification='abc-DEF_123',
                                                          siteDescription='검색 설명 <b>테스트</b>'), headers=HEADERS).status_code == 200
    public = new_client()
    robots = public.get('/robots.txt')
    assert robots.status_code == 200 and 'Disallow: /admin' in robots.text and 'Sitemap: http://testserver/sitemap.xml' in robots.text
    post = client.post('/api/content/board', json={'title': '검색 노출 "글"', 'content': '첫 줄\n둘째 줄', 'category': 'notice'}, headers=HEADERS).json()
    sitemap = public.get('/sitemap.xml')
    assert sitemap.headers['content-type'].startswith('application/xml')
    assert '<loc>http://testserver/about</loc>' in sitemap.text and f'/board?id={post["id"]}' in sitemap.text
    home = public.get('/').text
    assert '<meta name="google-site-verification" content="abc-DEF_123">' in home
    assert '검색 설명 &lt;b&gt;테스트&lt;/b&gt;' in home and '<link rel="canonical" href="http://testserver/">' in home
    assert 'application/ld+json' in home and home.count('<title>') == 1
    detail = public.get('/board', params={'id': post['id']}).text
    assert '<title>검색 노출 &quot;글&quot; | VODA 게시판</title>' in detail and 'content="첫 줄 둘째 줄"' in detail
    assert 'noindex' in public.get('/admin').text and 'canonical' not in public.get('/admin').text
    assert public.get('/favicon.ico').status_code == 200


def test_apply_page_defaults_edit_and_poster_lifecycle():
    public = new_client()
    page = public.get('/api/pages/apply').json()
    assert page['open'] is False and page['status'] == '모집 종료' and page['updatedAt'] == 0
    body = {key: page[key] for key in ('open', 'status', 'heading', 'body', 'buttons', 'updatedAt')}
    assert public.put('/api/pages/apply', json=body, headers=HEADERS).status_code == 401
    client = authenticated()
    bad = {**body, 'buttons': [{'label': '지원', 'href': 'javascript:alert(1)', 'primary': True}]}
    assert client.put('/api/pages/apply', json=bad, headers=HEADERS).status_code == 422
    poster = upload(client, 'red')
    edited = {**body, 'open': True, 'status': '2기 모집 중', 'heading': '지원서 접수', 'body': '줄 1\n줄 2',
              'buttons': [{'label': '지원서 작성', 'href': 'https://forms.gle/example', 'primary': True}],
              'photo': {'id': poster}}
    saved = client.put('/api/pages/apply', json=edited, headers=HEADERS)
    assert saved.status_code == 200, saved.text
    saved = saved.json()
    assert saved['open'] and saved['photo']['url'] == '/media/' + poster and saved['updatedAt'] > 0
    assert client.put('/api/pages/apply', json=edited, headers=HEADERS).status_code == 409
    with db() as conn:
        server.purge_orphan_photos(conn, older_than=-1)
    assert photo_exists(poster)  # the Apply poster is not an orphan
    assert '지원서 접수. 줄 1 줄 2' in public.get('/apply').text  # page description for search engines
    replaced = client.put('/api/pages/apply', json={**edited, 'photo': None, 'updatedAt': saved['updatedAt']}, headers=HEADERS)
    assert replaced.status_code == 200 and replaced.json()['photo'] is None
    assert not photo_exists(poster)
