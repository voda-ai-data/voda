"""VODA website backend: FastAPI + SQLite, frontend and API on one origin.

Entry points: `python run.py` (local), `python manage.py ...` (admin tools),
`uvicorn server:app` (deploy/enable-server.sh). `init_db()` must run before serving;
the FastAPI lifespan and every entry point call it.
"""
import hashlib
import hmac
import html
import io
import json
import os
import secrets
import sqlite3
import threading
import time
import warnings
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo

from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from pydantic import BaseModel, ConfigDict, Field

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get('VODA_DATA_DIR', str(ROOT / 'data'))).resolve()
DB = DATA / 'voda.sqlite3'
SECURE_COOKIE = os.environ.get('VODA_HTTPS', '0') == '1'

KINDS = Literal['board', 'projects', 'activities']
MAX_PHOTO = 10 * 1024 * 1024          # bytes per uploaded file
MAX_UPLOAD_BODY = MAX_PHOTO + 65536   # multipart overhead allowance
MAX_JSON_BODY = 1024 * 1024           # every non-upload request body
UPLOAD_PATHS = {'/api/photos', '/api/portal/receipt-files', '/api/portal/manage/att-import/parse'}
Image.MAX_IMAGE_PIXELS = 40_000_000
STORED_EDGE = 2400                    # longest edge of stored WebP photos
SESSION_SECONDS = 12 * 3600
LOGIN_WINDOW, LOGIN_LIMIT = 900, 10   # per client address
ORPHAN_PHOTO_SECONDS = 24 * 3600      # unreferenced uploads older than this are purged
MAX_PHOTOS_PER_ITEM = 20
SCHEMA_VERSION = 5
# Canonical origin for search engines, e.g. https://voda.ai.kr. Falls back to the request origin.
SITE_URL = os.environ.get('VODA_SITE_URL', '').strip().rstrip('/')

# Decoding a 40-megapixel image needs several hundred MB; cap concurrent decodes.
_image_slots = threading.BoundedSemaphore(2)


# ---------------------------------------------------------------- database

@contextmanager
def db():
    """One connection per unit of work; commits on success, rolls back on error."""
    conn = sqlite3.connect(DB, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute('PRAGMA foreign_keys=ON')
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def _migrate_v1(conn):
    conn.executescript('''
    CREATE TABLE IF NOT EXISTS admins (username TEXT PRIMARY KEY, salt TEXT NOT NULL, password TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, username TEXT NOT NULL, expires REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS attempts (address TEXT PRIMARY KEY, count INTEGER NOT NULL, started REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS items_kind_created ON items(kind, created DESC);
    CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, name TEXT NOT NULL, data BLOB NOT NULL, created REAL NOT NULL);
    ''')


def _migrate_v2(conn):
    # Seed ids already applied once; a post an admin deletes later is not re-added.
    conn.execute('CREATE TABLE IF NOT EXISTS seeded (id TEXT PRIMARY KEY, applied REAL NOT NULL)')
    conn.execute("INSERT OR IGNORE INTO seeded(id, applied) SELECT id, created FROM items WHERE id LIKE 'voda-20261010-%'")


def _migrate_v3(conn):
    # Admin-editable site settings (navigation menu, board categories, search verification).
    conn.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)')


def _migrate_v4(conn):
    # Member portal: chapters, member accounts, permission grants, attendance and staff work.
    conn.executescript('''
    CREATE TABLE IF NOT EXISTS chapters (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, code TEXT NOT NULL UNIQUE,
        sort INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL, school TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'member', title TEXT NOT NULL DEFAULT '', login_id TEXT NOT NULL UNIQUE,
        initial_id TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password TEXT NOT NULL,
        must_change INTEGER NOT NULL DEFAULT 1, memo TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS member_sessions (token TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, expires REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS grants (member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        tab TEXT NOT NULL, PRIMARY KEY(member_id, tab));
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
        required INTEGER NOT NULL, chapter_id INTEGER REFERENCES chapters(id) ON DELETE RESTRICT,
        starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, place_name TEXT NOT NULL DEFAULT '',
        address TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, radius_m INTEGER NOT NULL,
        require_location INTEGER NOT NULL, open_before_min INTEGER NOT NULL, close_after_min INTEGER NOT NULL,
        notice TEXT NOT NULL DEFAULT '', qr_secret TEXT NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS events_starts ON events(starts_at);
    CREATE TABLE IF NOT EXISTS attendance (event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, status TEXT NOT NULL,
        checked_at INTEGER NOT NULL, device_id TEXT, distance_m INTEGER, note TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(event_id, member_id));
    CREATE TABLE IF NOT EXISTS late_requests (id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, reason TEXT NOT NULL,
        eta TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, created INTEGER NOT NULL, decided INTEGER,
        UNIQUE(event_id, member_id));
    CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
        member_name TEXT NOT NULL, chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
        used_on TEXT NOT NULL, amount INTEGER NOT NULL, vendor TEXT NOT NULL, purpose TEXT NOT NULL,
        memo TEXT NOT NULL DEFAULT '', bank TEXT NOT NULL DEFAULT '', file_id TEXT, status TEXT NOT NULL,
        decided_by TEXT NOT NULL DEFAULT '', decided_at INTEGER, reject_reason TEXT NOT NULL DEFAULT '',
        paid_at INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS receipt_files (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data BLOB NOT NULL,
        created REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS staff_posts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, chapter_id INTEGER
        REFERENCES chapters(id) ON DELETE SET NULL, data TEXT NOT NULL, author TEXT NOT NULL,
        created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS staff_posts_kind ON staff_posts(kind, created DESC);
    CREATE TABLE IF NOT EXISTS rsvps (post_id TEXT NOT NULL REFERENCES staff_posts(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, answer TEXT NOT NULL,
        comment TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL, PRIMARY KEY(post_id, member_id));
    ''')
    # Chapter codes confirmed by the club representative (2026-12-06); login IDs start with them.
    for sort, (name, code) in enumerate([('동부', 'E'), ('서부', 'W'), ('남부', 'S'), ('북부', 'N'), ('중부', 'C')]):
        conn.execute('INSERT OR IGNORE INTO chapters(name, code, sort) VALUES(?,?,?)', (name, code, sort))


def _migrate_v5(conn):
    # Member portal: attendance correction requests and an attendance change history.
    conn.executescript('''
    CREATE TABLE IF NOT EXISTS att_changes (id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        from_status TEXT NOT NULL, to_status TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
        created INTEGER NOT NULL, decided INTEGER, decided_by TEXT NOT NULL DEFAULT '',
        decide_note TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS att_changes_member ON att_changes(member_id, created);
    CREATE TABLE IF NOT EXISTS att_log (id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        from_status TEXT NOT NULL, to_status TEXT NOT NULL, source TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS att_log_target ON att_log(event_id, member_id, at);
    ''')


# Append new migrations here; never edit a released one. Index i upgrades user_version i -> i+1.
MIGRATIONS = [_migrate_v1, _migrate_v2, _migrate_v3, _migrate_v4, _migrate_v5]
assert len(MIGRATIONS) == SCHEMA_VERSION


def init_db():
    """Create the data directory and bring the schema to SCHEMA_VERSION. Idempotent."""
    DATA.mkdir(parents=True, exist_ok=True)
    with db() as conn:
        conn.execute('PRAGMA journal_mode=WAL')
        version = conn.execute('PRAGMA user_version').fetchone()[0]
        if version > SCHEMA_VERSION:
            raise RuntimeError(f'Database schema {version} is newer than this code ({SCHEMA_VERSION}). Update the code.')
        for step in range(version, SCHEMA_VERSION):
            MIGRATIONS[step](conn)
            conn.execute(f'PRAGMA user_version={step + 1}')


def backup_database(target: Path) -> Path:
    """Consistent online copy via the SQLite backup API, readable only by the owner."""
    target = Path(target).resolve()
    if target.exists() or target == DB:
        raise FileExistsError(f'Backup target already exists: {target}')
    target.parent.mkdir(parents=True, exist_ok=True)
    old_umask = os.umask(0o077)
    try:
        with db() as source:
            dest = sqlite3.connect(target)
            try:
                source.backup(dest)
            finally:
                dest.close()
    finally:
        os.umask(old_umask)
    return target


# ---------------------------------------------------------------- accounts

def normalize_username(username: str) -> str:
    return username.strip()


def password_hash(password, salt):
    return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()


def set_admin(username, password):
    username = normalize_username(username)
    if not username or len(username) > 80 or len(password) < 12 or len(password) > 256:
        raise ValueError('관리자 이름은 1~80자, 비밀번호는 12~256자로 입력하세요.')
    salt = secrets.token_hex(16)
    hashed = password_hash(password, salt)
    with db() as conn:
        conn.execute('INSERT OR REPLACE INTO admins(username, salt, password) VALUES(?,?,?)', (username, salt, hashed))
        conn.execute('DELETE FROM sessions WHERE username=?', (username,))


def _token_digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ---------------------------------------------------------------- app and middleware

@asynccontextmanager
async def lifespan(_app):
    init_db()
    yield


app = FastAPI(title='VODA API', version='2.0.0', lifespan=lifespan,
              docs_url=None, redoc_url=None, openapi_url=None)

SECURITY_HEADERS = [
    (b'x-content-type-options', b'nosniff'),
    (b'referrer-policy', b'strict-origin-when-cross-origin'),
    (b'x-frame-options', b'SAMEORIGIN'),
] + ([(b'strict-transport-security', b'max-age=31536000')] if SECURE_COOKIE else [])
STATIC_SUFFIXES = ('.html', '.css', '.js')


class GuardMiddleware:
    """Pure ASGI guard: write-request checks, streaming body-size cap, response headers.

    The byte counter also covers chunked bodies that carry no Content-Length,
    so oversized bodies are cut off before FastAPI spools or parses them.
    """

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.inner(scope, receive, send)
        method, path = scope['method'], scope['path']
        headers = {k.decode('latin-1'): v.decode('latin-1') for k, v in scope['headers']}

        async def send_with_headers(message):
            if message['type'] == 'http.response.start':
                extra = list(SECURITY_HEADERS)
                existing = {k.lower() for k, _ in message.get('headers', [])}
                if path.startswith('/api/'):
                    extra.append((b'cache-control', b'no-store'))
                elif path.endswith(STATIC_SUFFIXES) or path == '/' or '.' not in path.rsplit('/', 1)[-1]:
                    # Pages, CSS and JS revalidate on every load (ETag), so a deploy is never half-cached.
                    if b'cache-control' not in existing:
                        extra.append((b'cache-control', b'no-cache'))
                message = {**message, 'headers': list(message.get('headers', [])) + [h for h in extra if h[0] not in existing]}
            await send(message)

        async def reject(status, text):
            await send_with_headers({'type': 'http.response.start', 'status': status,
                                     'headers': [(b'content-type', b'text/plain; charset=utf-8')]})
            await send({'type': 'http.response.body', 'body': text.encode()})

        if method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            if headers.get('x-voda-request') != '1':
                return await reject(403, 'Same-origin API request required')
            origin = headers.get('origin')
            if origin:
                scheme = scope.get('scheme', 'http')
                host = headers.get('host', '')
                if origin != f'{scheme}://{host}':
                    return await reject(403, 'Origin not allowed')
            limit = MAX_UPLOAD_BODY if path in UPLOAD_PATHS else MAX_JSON_BODY
            length = headers.get('content-length')
            if length is not None:
                if not length.isdigit():
                    return await reject(400, 'Bad Content-Length')
                if int(length) > limit:
                    return await reject(413, 'Request body too large')
            received = 0
            rejected = False

            async def limited_receive():
                nonlocal received, rejected
                message = await receive()
                if message['type'] == 'http.request':
                    received += len(message.get('body', b''))
                    if received > limit and not rejected:
                        # Answer 413 now; whatever the app sends afterwards is dropped.
                        rejected = True
                        await reject(413, 'Request body too large')
                        raise BodyTooLarge()
                return message

            async def guarded_send(message):
                if not rejected:
                    await send_with_headers(message)

            try:
                return await self.inner(scope, limited_receive, guarded_send)
            except BodyTooLarge:
                return
        return await self.inner(scope, receive, send_with_headers)


class BodyTooLarge(Exception):
    pass


app.add_middleware(GuardMiddleware)


# ---------------------------------------------------------------- auth

def admin(request: Request):
    token = request.cookies.get('voda_session', '')
    with db() as conn:
        row = conn.execute('SELECT username FROM sessions WHERE token=? AND expires>?',
                           (_token_digest(token), time.time())).fetchone()
    if not row:
        raise HTTPException(401, '관리자 로그인이 필요합니다.')
    return row['username']


class Login(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=1, max_length=256)


@app.post('/api/auth/login')
def login(body: Login, request: Request, response: Response):
    address = request.client.host if request.client else 'local'
    username = normalize_username(body.username)
    now = time.time()
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        conn.execute('DELETE FROM attempts WHERE started<?', (now - LOGIN_WINDOW,))
        row = conn.execute('SELECT count FROM attempts WHERE address=?', (address,)).fetchone()
        if row and row['count'] >= LOGIN_LIMIT:
            raise HTTPException(429, '로그인 시도가 많습니다. 15분 후 다시 시도하세요.')
        conn.execute('INSERT INTO attempts(address, count, started) VALUES(?,1,?) '
                     'ON CONFLICT(address) DO UPDATE SET count=count+1', (address, now))
        user = conn.execute('SELECT salt, password FROM admins WHERE username=?', (username,)).fetchone()
    # Hash even for unknown users so response time does not reveal valid names.
    result = password_hash(body.password, user['salt'] if user else '00' * 16)
    if not user or not hmac.compare_digest(user['password'], result):
        raise HTTPException(401, '아이디 또는 비밀번호를 확인해주세요.')
    token = secrets.token_urlsafe(32)
    with db() as conn:
        conn.execute('DELETE FROM attempts WHERE address=?', (address,))
        conn.execute('DELETE FROM sessions WHERE expires<?', (now,))
        conn.execute('INSERT INTO sessions(token, username, expires) VALUES(?,?,?)',
                     (_token_digest(token), username, now + SESSION_SECONDS))
    response.set_cookie('voda_session', token, max_age=SESSION_SECONDS, httponly=True,
                        secure=SECURE_COOKIE, samesite='strict', path='/')
    return {'username': username}


@app.get('/api/auth/me')
def me(username=Depends(admin)):
    return {'username': username}


@app.post('/api/auth/logout')
def logout(request: Request, response: Response):
    with db() as conn:
        conn.execute('DELETE FROM sessions WHERE token=?', (_token_digest(request.cookies.get('voda_session', '')),))
    response.delete_cookie('voda_session', path='/')
    return {'ok': True}


# ---------------------------------------------------------------- content

class PhotoRef(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str = Field(min_length=1, max_length=40)


class Content(BaseModel):
    """One request model for all kinds; save() keeps only the fields of the target kind."""
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=1, max_length=120)
    content: str = Field(default='', max_length=50000)
    description: str = Field(default='', max_length=50000)
    category: str = Field(default='notice', pattern=r'^[a-z0-9-]{1,30}$')
    pinned: bool = False
    projectCategory: str = Field(default='', max_length=80)
    link: str = Field(default='', max_length=2000)
    photos: list[PhotoRef] = Field(default_factory=list, max_length=MAX_PHOTOS_PER_ITEM)
    updatedAt: int | None = None


def validate_link(link: str, label: str = '프로젝트 링크'):
    """Allow absolute http(s) URLs and same-site paths such as /analysis/."""
    link = link.strip()
    if not link:
        return
    if link.startswith('/') and not link.startswith('//') and '\\' not in link:
        return
    try:
        url = urlsplit(link)
        ok = url.scheme in ('https', 'http') and url.hostname and not url.username and not url.password
    except ValueError:
        ok = False
    if not ok:
        raise HTTPException(422, f'{label}는 http(s) 주소 또는 /로 시작하는 사이트 내부 경로여야 합니다.')


def _photo_ids(item) -> set[str]:
    return {p['id'] for p in item.get('photos', [])}


def _referenced_photo_ids(conn) -> set[str]:
    """Photos used by any post or by the Apply page poster."""
    referenced = set()
    for row in conn.execute('SELECT data FROM items'):
        referenced |= _photo_ids(json.loads(row['data']))
    row = conn.execute("SELECT data FROM settings WHERE key='apply'").fetchone()
    if row and (json.loads(row['data']).get('photo') or {}).get('id'):
        referenced.add(json.loads(row['data'])['photo']['id'])
    return referenced


def _delete_unreferenced(conn, candidates: set[str]):
    """Delete photos from `candidates` that nothing references any more."""
    if not candidates:
        return
    referenced = _referenced_photo_ids(conn)
    for photo_id in candidates - referenced:
        conn.execute('DELETE FROM photos WHERE id=?', (photo_id,))


def purge_orphan_photos(conn, older_than: float = ORPHAN_PHOTO_SECONDS) -> int:
    """Remove uploads never attached to any item (abandoned editor sessions)."""
    referenced = _referenced_photo_ids(conn)
    stale =[r['id'] for r in conn.execute('SELECT id FROM photos WHERE created<?', (time.time() - older_than,))
             if r['id'] not in referenced]
    for photo_id in stale:
        conn.execute('DELETE FROM photos WHERE id=?', (photo_id,))
    return len(stale)


@app.get('/api/content/{kind}')
def list_items(kind: KINDS, category: str | None = None, q: str = Query(default='', max_length=120),
               limit: int | None = Query(default=None, ge=1, le=100), offset: int = Query(default=0, ge=0)):
    sql = 'SELECT data FROM items WHERE kind=?'
    args: list = [kind]
    if category and category != 'all':
        sql += " AND json_extract(data, '$.category')=?"
        args.append(category)
    if q:
        # instr on lower() keeps the match literal (no LIKE wildcards); title search only.
        sql += " AND instr(lower(json_extract(data, '$.title')), lower(?)) > 0"
        args.append(q)
    sql += ' ORDER BY created DESC, id DESC LIMIT ? OFFSET ?'
    args += [limit if limit is not None else -1, offset]
    with db() as conn:
        return [json.loads(row['data']) for row in conn.execute(sql, args)]


@app.get('/api/content/{kind}/{item_id}')
def get_item(kind: KINDS, item_id: str):
    with db() as conn:
        row = conn.execute('SELECT data FROM items WHERE kind=? AND id=?', (kind, item_id)).fetchone()
    if not row:
        raise HTTPException(404, '게시물을 찾을 수 없습니다.')
    return json.loads(row['data'])


def save(kind, body: Content, item_id=None):
    title = body.title.strip()
    text = (body.content if kind == 'board' else body.description).strip()
    if not title or not text:
        raise HTTPException(422, '제목과 내용을 입력해주세요.')
    if kind == 'projects':
        validate_link(body.link)
    if kind == 'projects' and len(body.photos) > 1:
        raise HTTPException(422, '프로젝트는 대표 사진 1장까지 가능합니다.')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if kind == 'board' and body.category not in {c['id'] for c in read_settings(conn)['categories']}:
            raise HTTPException(422, '없는 게시판 분류입니다. 사이트 설정에서 분류를 확인해주세요.')
        existing = None
        if item_id:
            row = conn.execute('SELECT data FROM items WHERE id=? AND kind=?', (item_id, kind)).fetchone()
            if not row:
                raise HTTPException(404, '게시물을 찾을 수 없습니다.')
            existing = json.loads(row['data'])
            if body.updatedAt != existing['updatedAt']:
                raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        photos, seen = [], set()
        for ref in body.photos:
            if ref.id in seen:
                raise HTTPException(422, '같은 사진을 중복으로 추가할 수 없습니다.')
            seen.add(ref.id)
            row = conn.execute('SELECT name FROM photos WHERE id=?', (ref.id,)).fetchone()
            if not row:
                raise HTTPException(422, '사진이 없습니다. 다시 업로드해주세요.')
            photos.append({'id': ref.id, 'name': row['name'], 'url': '/media/' + ref.id})
        now = max(int(time.time() * 1000), existing['updatedAt'] + 1 if existing else 0)
        item = {'id': item_id or str(uuid4()), 'title': title,
                'createdAt': existing['createdAt'] if existing else now, 'updatedAt': now}
        if kind == 'board':
            item.update(content=text, category=body.category, pinned=body.pinned, photos=photos,
                        date=existing['date'] if existing else datetime.now(ZoneInfo('Asia/Seoul')).strftime('%Y.%m.%d'))
        else:
            item.update(description=text, photos=photos)
            if kind == 'projects':
                item.update(projectCategory=body.projectCategory.strip(), link=body.link.strip())
        conn.execute('INSERT INTO items(id, kind, data, created) VALUES(?,?,?,?) '
                     'ON CONFLICT(id) DO UPDATE SET data=excluded.data',
                     (item['id'], kind, json.dumps(item, ensure_ascii=False), item['createdAt']))
        if existing:
            _delete_unreferenced(conn, _photo_ids(existing) - _photo_ids(item))
    return item


@app.post('/api/content/{kind}', status_code=201)
def create_item(kind: KINDS, body: Content, username=Depends(admin)):
    return save(kind, body)


@app.put('/api/content/{kind}/{item_id}')
def update_item(kind: KINDS, item_id: str, body: Content, username=Depends(admin)):
    return save(kind, body, item_id)


@app.delete('/api/content/{kind}/{item_id}')
def delete_item(kind: KINDS, item_id: str, updatedAt: int, username=Depends(admin)):
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT data FROM items WHERE id=? AND kind=?', (item_id, kind)).fetchone()
        if not row:
            raise HTTPException(404, '게시물을 찾을 수 없습니다.')
        existing = json.loads(row['data'])
        if existing['updatedAt'] != updatedAt:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        conn.execute('DELETE FROM items WHERE id=? AND kind=?', (item_id, kind))
        _delete_unreferenced(conn, _photo_ids(existing))
    return {'ok': True}


# ---------------------------------------------------------------- site settings

DEFAULT_SETTINGS = {
    'nav': [
        {'id': 'home', 'label': 'Home', 'href': '/', 'visible': True},
        {'id': 'about', 'label': 'About', 'href': '/about', 'visible': True},
        {'id': 'activities', 'label': 'Activities', 'href': '/activities', 'visible': True},
        {'id': 'projects', 'label': 'Projects', 'href': '/projects', 'visible': True},
        {'id': 'board', 'label': 'Board', 'href': '/board', 'visible': True},
        {'id': 'apply', 'label': 'Apply', 'href': '/apply', 'visible': True},
    ],
    'categories': [
        {'id': 'notice', 'label': '공지'},
        {'id': 'activity', 'label': '활동'},
        {'id': 'recruit', 'label': '모집'},
    ],
    'siteDescription': 'VODA는 다양한 전공의 대학생이 모여 사회적 가치를 창출하는 AI·데이터 분석 대학생 연합 동아리입니다.',
    'googleVerification': '',
    'naverVerification': '',
}
SLUG = r'^[a-z0-9][a-z0-9-]{0,39}$'
VERIFICATION = r'^[A-Za-z0-9_-]{0,200}$'


class NavItem(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str = Field(pattern=SLUG)
    label: str = Field(min_length=1, max_length=30)
    href: str = Field(min_length=1, max_length=2000)
    visible: bool = True


class BoardCategory(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str = Field(pattern=SLUG, max_length=30)
    label: str = Field(min_length=1, max_length=20)


class SiteSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    nav: list[NavItem] = Field(min_length=1, max_length=15)
    categories: list[BoardCategory] = Field(min_length=1, max_length=20)
    siteDescription: str = Field(default='', max_length=300)
    googleVerification: str = Field(default='', pattern=VERIFICATION)
    naverVerification: str = Field(default='', pattern=VERIFICATION)
    updatedAt: int | None = None


def read_settings(conn) -> dict:
    """Saved settings merged over the defaults; updatedAt is 0 until the first save."""
    row = conn.execute("SELECT data, updated FROM settings WHERE key='site'").fetchone()
    saved = json.loads(row['data']) if row else {}
    return {**json.loads(json.dumps(DEFAULT_SETTINGS)), **saved, 'updatedAt': row['updated'] if row else 0}


@app.get('/api/settings')
def get_settings():
    with db() as conn:
        return read_settings(conn)


@app.put('/api/settings')
def update_settings(body: SiteSettings, username=Depends(admin)):
    nav = [{**item.model_dump(), 'label': item.label.strip(), 'href': item.href.strip()} for item in body.nav]
    categories = [{**c.model_dump(), 'label': c.label.strip()} for c in body.categories]
    for name, entries in (('메뉴', nav), ('분류', categories)):
        if any(not e['label'] for e in entries):
            raise HTTPException(422, f'{name} 이름을 입력해주세요.')
        if len({e['id'] for e in entries}) != len(entries):
            raise HTTPException(422, f'{name} 항목이 중복되었습니다.')
    for item in nav:
        validate_link(item['href'], '메뉴 주소')
    if not any(item['visible'] for item in nav):
        raise HTTPException(422, '상단 메뉴를 하나 이상 표시해주세요.')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = read_settings(conn)
        if body.updatedAt != current['updatedAt']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        removed = {c['id'] for c in current['categories']} - {c['id'] for c in categories}
        for category in removed:
            count = conn.execute("SELECT count(*) FROM items WHERE kind='board' AND json_extract(data, '$.category')=?",
                                 (category,)).fetchone()[0]
            if count:
                label = next(c['label'] for c in current['categories'] if c['id'] == category)
                raise HTTPException(409, f"'{label}' 분류에 게시물이 {count}개 있습니다. 게시물의 분류를 먼저 바꾸거나 삭제해주세요.")
        now = max(int(time.time() * 1000), current['updatedAt'] + 1)
        data = {'nav': nav, 'categories': categories, 'siteDescription': body.siteDescription.strip(),
                'googleVerification': body.googleVerification, 'naverVerification': body.naverVerification}
        conn.execute("INSERT INTO settings(key, data, updated) VALUES('site',?,?) "
                     'ON CONFLICT(key) DO UPDATE SET data=excluded.data, updated=excluded.updated',
                     (json.dumps(data, ensure_ascii=False), now))
        return read_settings(conn)


# ---------------------------------------------------------------- Apply page

DEFAULT_APPLY = {
    'open': False,
    'status': '모집 종료',
    'heading': '현재 모집 기간이 아닙니다',
    'body': '모집 소식은 Board와 VODA 인스타그램(@voda_data_ai)에서 확인해주세요.',
    'buttons': [
        {'label': 'VODA 인스타그램 바로가기 (새 탭)', 'href': 'https://www.instagram.com/voda_data_ai', 'primary': True},
        {'label': 'Board 확인하기', 'href': '/board', 'primary': False},
    ],
    'photo': None,
}


class ApplyButton(BaseModel):
    model_config = ConfigDict(extra='forbid')
    label: str = Field(min_length=1, max_length=40)
    href: str = Field(min_length=1, max_length=2000)
    primary: bool = False


class ApplyPage(BaseModel):
    model_config = ConfigDict(extra='forbid')
    open: bool = False
    status: str = Field(min_length=1, max_length=20)
    heading: str = Field(min_length=1, max_length=80)
    body: str = Field(default='', max_length=3000)
    buttons: list[ApplyButton] = Field(default_factory=list, max_length=4)
    photo: PhotoRef | None = None
    updatedAt: int | None = None


def read_apply(conn) -> dict:
    row = conn.execute("SELECT data, updated FROM settings WHERE key='apply'").fetchone()
    saved = json.loads(row['data']) if row else {}
    return {**json.loads(json.dumps(DEFAULT_APPLY)), **saved, 'updatedAt': row['updated'] if row else 0}


@app.get('/api/pages/apply')
def get_apply_page():
    with db() as conn:
        return read_apply(conn)


@app.put('/api/pages/apply')
def update_apply_page(body: ApplyPage, username=Depends(admin)):
    status, heading = body.status.strip(), body.heading.strip()
    if not status or not heading:
        raise HTTPException(422, '모집 상태 문구와 제목을 입력해주세요.')
    buttons = []
    for button in body.buttons:
        label, href = button.label.strip(), button.href.strip()
        if not label:
            raise HTTPException(422, '버튼 이름을 입력해주세요.')
        validate_link(href, '버튼 주소')
        buttons.append({'label': label, 'href': href, 'primary': button.primary})
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = read_apply(conn)
        if body.updatedAt != current['updatedAt']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        photo = None
        if body.photo:
            row = conn.execute('SELECT name FROM photos WHERE id=?', (body.photo.id,)).fetchone()
            if not row:
                raise HTTPException(422, '사진이 없습니다. 다시 업로드해주세요.')
            photo = {'id': body.photo.id, 'name': row['name'], 'url': '/media/' + body.photo.id}
        now = max(int(time.time() * 1000), current['updatedAt'] + 1)
        data = {'open': body.open, 'status': status, 'heading': heading, 'body': body.body.strip(),
                'buttons': buttons, 'photo': photo}
        conn.execute("INSERT INTO settings(key, data, updated) VALUES('apply',?,?) "
                     'ON CONFLICT(key) DO UPDATE SET data=excluded.data, updated=excluded.updated',
                     (json.dumps(data, ensure_ascii=False), now))
        old = (current.get('photo') or {}).get('id')
        if old and old != (photo or {}).get('id'):
            _delete_unreferenced(conn, {old})
        return read_apply(conn)


# ---------------------------------------------------------------- photos

def encode_webp(raw: bytes) -> bytes:
    """Decode JPEG/PNG/WebP, apply EXIF rotation, shrink, re-encode as metadata-free WebP.

    Raises ValueError for anything that is not a decodable image within the pixel cap.
    """
    try:
        with _image_slots, warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                if image.format not in ('JPEG', 'PNG', 'WEBP'):
                    raise ValueError('unsupported format')
                if image.format == 'JPEG':
                    image.draft('RGB', (STORED_EDGE, STORED_EDGE))  # decode at reduced scale
                image.load()
                image = ImageOps.exif_transpose(image)
                has_alpha = image.mode in ('RGBA', 'LA', 'PA') or (image.mode == 'P' and 'transparency' in image.info)
                image = image.convert('RGBA' if has_alpha else 'RGB')
                image.thumbnail((STORED_EDGE, STORED_EDGE))
                output = io.BytesIO()
                # No exif/icc_profile arguments: the saved file carries pixels only.
                image.save(output, format='WEBP', quality=88)
                return output.getvalue()
    except ValueError:
        raise
    except Exception as error:  # Pillow raises SyntaxError, OSError, EOFError, struct.error, bomb errors...
        raise ValueError(type(error).__name__) from error


@app.post('/api/photos', status_code=201)
def upload_photo(file: UploadFile = File(...), username=Depends(admin)):
    raw = file.file.read(MAX_PHOTO + 1)
    if len(raw) > MAX_PHOTO:
        raise HTTPException(413, '사진 한 장은 10MB 이하여야 합니다.')
    try:
        data = encode_webp(raw)
    except ValueError:
        raise HTTPException(422, '올바른 JPG·PNG·WebP 사진을 선택해주세요. 최대 4천만 화소입니다.')
    photo_id = str(uuid4())
    name = Path((file.filename or 'photo').replace('\\', '/')).name[:160]
    with db() as conn:
        conn.execute('INSERT INTO photos(id, name, data, created) VALUES(?,?,?,?)', (photo_id, name, data, time.time()))
        purge_orphan_photos(conn)
    return {'id': photo_id, 'name': name, 'url': '/media/' + photo_id}


@app.get('/media/{photo_id}')
def media(photo_id: str):
    with db() as conn:
        row = conn.execute('SELECT data FROM photos WHERE id=?', (photo_id,)).fetchone()
    if not row:
        raise HTTPException(404)
    # Short public cache: a deleted photo must stop being served soon after deletion.
    return Response(row['data'], media_type='image/webp', headers={'Cache-Control': 'public, max-age=3600'})


@app.get('/api/health')
def health():
    try:
        with db() as conn:
            conn.execute('SELECT 1 FROM items LIMIT 1')
    except sqlite3.Error:
        return JSONResponse({'status': 'database unavailable'}, status_code=503)
    return {'status': 'ok'}


# ---------------------------------------------------------------- member portal

import portal  # noqa: E402  (imports names defined above)

app.include_router(portal.router)


# ---------------------------------------------------------------- frontend files
# Explicit allowlist: only these root files are public. Never expose server code, data/ or .git.

PAGES = {'about': 'about.html', 'activities': 'activities.html', 'projects': 'projects.html',
         'board': 'board.html', 'apply': 'apply.html', 'admin': 'admin.html'}
ASSETS = {'style.css', 'admin.css', 'api.js', 'script.js', 'content.js', 'admin.js', 'favicon.ico'}

# Search-engine metadata per public page: (title, description). None means the admin-set site description.
PAGE_META = {
    'home': ('VODA | AI·데이터 분석 대학생 연합 동아리', None),
    'about': ('VODA 소개 | AI·데이터 분석 대학생 연합 동아리', None),
    'activities': ('활동 기록 | VODA', 'VODA의 지부별 스터디, 네트워킹, 현장 활동 기록과 사진입니다.'),
    'projects': ('프로젝트 | VODA', 'VODA가 AI·데이터 분석으로 진행한 프로젝트, 독립운동가 관계망, 연구 보고서를 소개합니다.'),
    'board': ('게시판 | VODA', 'VODA의 공지와 활동, 모집 소식을 확인하세요.'),
    'apply': ('지원 안내 | VODA', 'VODA 회원 모집 안내입니다.'),
}
PAGE_PATHS = {'home': '/', **{name: '/' + name for name in PAGE_META if name != 'home'}}
INSTAGRAM_URL = 'https://www.instagram.com/voda_data_ai'

app.mount('/images', StaticFiles(directory=ROOT / 'images'), name='images')


def site_origin(request: Request) -> str:
    return SITE_URL or str(request.base_url).rstrip('/')


def _plain_summary(text: str, limit: int = 150) -> str:
    text = ' '.join(text.split())
    return text if len(text) <= limit else text[:limit - 1].rstrip() + '…'


def render_page(name: str, request: Request) -> Response:
    """Serve a public page with title, description, canonical URL, Open Graph and verification tags."""
    origin = site_origin(request)
    with db() as conn:
        settings = read_settings(conn)
        post = None
        post_id = request.query_params.get('id') if name == 'board' else None
        if post_id:
            row = conn.execute("SELECT data FROM items WHERE kind='board' AND id=?", (post_id,)).fetchone()
            post = json.loads(row['data']) if row else None
        apply_page = read_apply(conn) if name == 'apply' else None
    title, description = PAGE_META[name]
    if apply_page:
        description = _plain_summary(f"{apply_page['heading']}. {apply_page['body']}")
    description = description or settings['siteDescription'] or DEFAULT_SETTINGS['siteDescription']
    canonical = origin + PAGE_PATHS[name]
    image = origin + '/images/og-image.png'
    og_type = 'website'
    if post:
        title = f"{post['title']} | VODA 게시판"
        description = _plain_summary(post.get('content', '')) or description
        canonical = f"{origin}/board?id={post['id']}"
        og_type = 'article'
        if post.get('photos'):
            image = origin + post['photos'][0]['url']
    esc = lambda value: html.escape(value, quote=True)
    tags = [
        f'<meta name="description" content="{esc(description)}">',
        f'<link rel="canonical" href="{esc(canonical)}">',
        '<link rel="icon" href="/favicon.ico" sizes="any">',
        '<link rel="apple-touch-icon" href="/images/apple-touch-icon.png">',
        '<meta property="og:site_name" content="VODA">',
        '<meta property="og:locale" content="ko_KR">',
        f'<meta property="og:type" content="{og_type}">',
        f'<meta property="og:title" content="{esc(title)}">',
        f'<meta property="og:description" content="{esc(description)}">',
        f'<meta property="og:url" content="{esc(canonical)}">',
        f'<meta property="og:image" content="{esc(image)}">',
        '<meta name="twitter:card" content="summary_large_image">',
    ]
    if settings['googleVerification']:
        tags.append(f'<meta name="google-site-verification" content="{esc(settings["googleVerification"])}">')
    if settings['naverVerification']:
        tags.append(f'<meta name="naver-site-verification" content="{esc(settings["naverVerification"])}">')
    if name == 'home':
        organization = {
            '@context': 'https://schema.org', '@type': 'Organization', 'name': 'VODA',
            'alternateName': 'Value-Oriented Data Analysis', 'url': origin + '/',
            'logo': origin + '/images/icon-512.png', 'description': description, 'sameAs': [INSTAGRAM_URL],
        }
        tags.append('<script type="application/ld+json">' + json.dumps(organization, ensure_ascii=False).replace('</', '<\\/') + '</script>')
    page = (ROOT / ('index.html' if name == 'home' else PAGES[name])).read_text(encoding='utf-8')
    page = page.replace('<link rel="icon" href="data:,">\n', '', 1)
    start, end = page.index('<title>'), page.index('</title>') + len('</title>')
    page = page[:start] + f'<title>{esc(title)}</title>\n  ' + '\n  '.join(tags) + page[end:]
    return Response(page, media_type='text/html; charset=utf-8')


@app.get('/robots.txt')
def robots(request: Request):
    origin = site_origin(request)
    body = f'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /portal\nDisallow: /api/\n\nSitemap: {origin}/sitemap.xml\n'
    return Response(body, media_type='text/plain; charset=utf-8')


@app.get('/sitemap.xml')
def sitemap(request: Request):
    origin = site_origin(request)
    with db() as conn:
        posts = [json.loads(r['data']) for r in conn.execute("SELECT data FROM items WHERE kind='board' ORDER BY created DESC")]
        latest = conn.execute("SELECT max(json_extract(data, '$.updatedAt')) FROM items").fetchone()[0]

    def day(ms):
        return datetime.fromtimestamp(ms / 1000, ZoneInfo('Asia/Seoul')).strftime('%Y-%m-%d') if ms else None

    urls = [(origin + path, day(latest)) for path in PAGE_PATHS.values()]
    urls += [(origin + '/analysis/', None), (origin + '/analysis/reports/andong/', None)]
    urls += [(f"{origin}/board?id={post['id']}", day(post['updatedAt'])) for post in posts]
    lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for loc, lastmod in urls:
        lines.append(f'  <url><loc>{html.escape(loc)}</loc>' + (f'<lastmod>{lastmod}</lastmod>' if lastmod else '') + '</url>')
    lines.append('</urlset>')
    return Response('\n'.join(lines) + '\n', media_type='application/xml')


@app.get('/analysis/index.html')
def analysis_index(request: Request):
    return RedirectResponse('/analysis/' + ('?' + request.url.query if request.url.query else ''), status_code=308)


app.mount('/analysis', StaticFiles(directory=ROOT / 'analysis', html=True), name='analysis')
app.mount('/portal', StaticFiles(directory=ROOT / 'portal', html=True), name='portal')


@app.get('/')
def index(request: Request):
    return render_page('home', request)


@app.get('/{filename}')
def frontend(filename: str, request: Request):
    stem = filename[:-5] if filename.endswith('.html') else None
    if filename == 'index.html' or stem in PAGES:
        target = '/' if filename == 'index.html' else '/' + stem
        return RedirectResponse(target + ('?' + request.url.query if request.url.query else ''), status_code=308)
    if filename == 'portal':
        return RedirectResponse('/portal/' + ('?' + request.url.query if request.url.query else ''), status_code=308)
    if filename in PAGE_META:
        return render_page(filename, request)
    if filename in PAGES:
        return FileResponse(ROOT / PAGES[filename])
    if filename in ASSETS:
        return FileResponse(ROOT / filename)
    raise HTTPException(404)
