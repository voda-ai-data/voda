"""Member portal API (/api/portal): member accounts, role and tab permissions, attendance, staff work.

Who is who:
- Site admin: a row in `admins` (manage.py create-admin), logged in with the `voda_session` cookie.
  An admin is the absolute account: every tab and every action, whoever the representative is.
- Representative: the member named by settings `portal.presidentId`. Same powers as an admin while
  named; changing the representative moves those powers to the new member at once.
- Staff: members with role `central` (central staff) or `chapter` (chapter staff).
- Everyone else is role `member`.

Tabs are switched on/off and opened to an audience (all / staff / central / granted) by the admin or
the representative; a per-member grant opens one tab to one member regardless of role.
Chapter staff and granted members see only their own chapter's data in chapter-scoped tabs.

Member accounts start with login ID = chapter code + last 4 phone digits (e.g. W1234) and the same
4 digits as password; the first login must replace both. Phone numbers themselves are never stored.
"""
import csv
import hashlib
import hmac
import io
import json
import math
import re
import secrets
import time
from datetime import date
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile
from pydantic import BaseModel, ConfigDict, Field

import server
from server import db, password_hash, _token_digest, encode_webp

router = APIRouter(prefix='/api/portal')

MEMBER_COOKIE = 'voda_member'
MEMBER_SESSION_SECONDS = 14 * 24 * 3600
LOGIN_ID = r'^[a-z0-9][a-z0-9._-]{3,29}$'
MAX_RECEIPT_FILE = server.MAX_PHOTO
ORPHAN_FILE_SECONDS = 24 * 3600

ROLES = {'member': '회원', 'chapter': '지부 운영진', 'central': '중앙 운영진'}
KINDS = {'chapter': '지부모임', 'lecture': '연사 강연', 'mt': 'MT', 'closing': '종강 총회', 'run': '대학생런', 'etc': '기타'}
ACCESS = {'all': '모든 회원', 'staff': '운영진(중앙·지부)', 'central': '중앙 운영진', 'granted': '권한 받은 회원만'}

# id, label, default audience, chapter-scoped. Order is the menu order.
TABS = [
    ('home', '홈', 'all', False),
    ('schedule', '일정', 'all', False),
    ('attendance', '내 출결', 'all', False),
    ('late', '지각 사유', 'all', False),
    ('correction', '출결 정정 신청', 'all', False),
    ('meetings', '회의 공지', 'staff', True),
    ('agendas', '안건지', 'staff', True),
    ('receipts', '영수증 청구', 'staff', True),
    ('docs', '운영 자료실', 'staff', True),
    ('checkin', '출석 QR', 'staff', True),
    ('board', '출결표', 'staff', True),
    ('latemgmt', '지각 사유 관리', 'staff', True),
    ('corrmgmt', '출결 정정 관리', 'staff', True),
    ('attedit', '출석 직접 수정', 'staff', True),
    ('attimport', '출석 파일 반영', 'staff', True),
    ('events', '일정 관리', 'staff', True),
    ('members', '회원 명단', 'central', False),
]
TAB_IDS = [t[0] for t in TABS]
TAB_LABEL = {t[0]: t[1] for t in TABS}
DEFAULT_PORTAL = {
    'presidentId': None,
    'tabs': {t[0]: {'enabled': True, 'access': t[2]} for t in TABS},
    # Completion rule and QR timing from the club's attendance sheet (regular 11, 2/3 needed).
    'attendance': {'requiredTotal': 11, 'ratioNum': 2, 'ratioDen': 3, 'qrPeriodSec': 30, 'qrValidWindows': 4},
}


def now_ms() -> int:
    return int(time.time() * 1000)


def bump(previous: int) -> int:
    return max(now_ms(), previous + 1)


def read_portal(conn) -> dict:
    row = conn.execute("SELECT data, updated FROM settings WHERE key='portal'").fetchone()
    saved = json.loads(row['data']) if row else {}
    data = json.loads(json.dumps(DEFAULT_PORTAL))
    data['presidentId'] = saved.get('presidentId')
    for tab, conf in saved.get('tabs', {}).items():
        if tab in data['tabs']:
            data['tabs'][tab].update(conf)
    data['attendance'].update(saved.get('attendance', {}))
    data['updatedAt'] = row['updated'] if row else 0
    return data


def write_portal(conn, data: dict, expected: int | None) -> dict:
    current = read_portal(conn)
    if expected != current['updatedAt']:
        raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다. 새로고침 후 다시 시도해 주십시오.')
    stored = {k: data[k] for k in ('presidentId', 'tabs', 'attendance')}
    conn.execute("INSERT INTO settings(key, data, updated) VALUES('portal',?,?) "
                 'ON CONFLICT(key) DO UPDATE SET data=excluded.data, updated=excluded.updated',
                 (json.dumps(stored, ensure_ascii=False), bump(current['updatedAt'])))
    return read_portal(conn)


# ---------------------------------------------------------------- who is asking

class Actor:
    def __init__(self, member: dict | None, admin: str | None, portal: dict, grants: set[str]):
        self.member = member
        self.admin = admin
        self.portal = portal
        self.grants = grants

    @property
    def id(self):
        return self.member['id'] if self.member else None

    @property
    def name(self):
        return self.member['name'] if self.member else f'관리자 {self.admin}'

    @property
    def is_president(self):
        return bool(self.member) and self.portal['presidentId'] == self.member['id']

    @property
    def is_super(self):
        return bool(self.admin) or self.is_president

    @property
    def role(self):
        return self.member['role'] if self.member else 'admin'

    @property
    def chapter_id(self):
        return self.member['chapter_id'] if self.member else None

    def can(self, tab: str) -> bool:
        if tab not in TAB_LABEL:
            return False
        if self.is_super:
            return True
        conf = self.portal['tabs'][tab]
        if not conf['enabled'] or not self.member:
            return False
        if tab in self.grants:
            return True
        access = conf['access']
        return (access == 'all' or (access == 'staff' and self.role in ('chapter', 'central'))
                or (access == 'central' and self.role == 'central'))

    @property
    def sees_all_chapters(self) -> bool:
        return self.is_super or self.role == 'central'

    def scope(self, chapter_id) -> bool:
        """May this actor see chapter-scoped data of `chapter_id` (None = shared by every chapter)?"""
        return self.sees_all_chapters or chapter_id is None or chapter_id == self.chapter_id

    def tabs(self) -> list[dict]:
        return [{'id': t, 'label': TAB_LABEL[t]} for t in TAB_IDS if self.can(t)]


def _member_row(conn, member_id):
    row = conn.execute('SELECT m.*, c.name AS chapter, c.code AS chapter_code FROM members m '
                       'LEFT JOIN chapters c ON c.id=m.chapter_id WHERE m.id=?', (member_id,)).fetchone()
    return dict(row) if row else None


def current_actor(request: Request) -> Actor | None:
    now = time.time()
    with db() as conn:
        member = None
        token = request.cookies.get(MEMBER_COOKIE, '')
        if token:
            row = conn.execute('SELECT member_id FROM member_sessions WHERE token=? AND expires>?',
                               (_token_digest(token), now)).fetchone()
            if row:
                member = _member_row(conn, row['member_id'])
        admin = None
        if not member:
            token = request.cookies.get('voda_session', '')
            row = conn.execute('SELECT username FROM sessions WHERE token=? AND expires>?',
                               (_token_digest(token), now)).fetchone() if token else None
            admin = row['username'] if row else None
        if not member and not admin:
            return None
        grants = {r['tab'] for r in conn.execute('SELECT tab FROM grants WHERE member_id=?', (member['id'],))} if member else set()
        return Actor(member, admin, read_portal(conn), grants)


def signed_in(request: Request) -> Actor:
    actor = current_actor(request)
    if not actor:
        raise HTTPException(401, '로그인이 필요합니다.')
    return actor


def ready(actor: Actor = Depends(signed_in)) -> Actor:
    """Signed in and past the first-login account setup."""
    if actor.member and actor.member['must_change']:
        raise HTTPException(403, '처음 로그인했다면 아이디와 비밀번호를 먼저 변경해 주십시오.')
    return actor


def need(actor: Actor, tab: str):
    if not actor.can(tab):
        raise HTTPException(403, f"'{TAB_LABEL.get(tab, tab)}' 메뉴를 사용할 권한이 없습니다.")


def need_super(actor: Actor):
    if not actor.is_super:
        raise HTTPException(403, '대표자 또는 관리자만 할 수 있습니다.')


def need_member(actor: Actor):
    if not actor.member:
        raise HTTPException(403, '회원 계정으로 로그인해야 사용할 수 있습니다.')


def public_member(m: dict, full: bool = False) -> dict:
    out = {'id': m['id'], 'name': m['name'], 'chapterId': m['chapter_id'], 'chapter': m.get('chapter'),
           'role': m['role'], 'title': m['title']}
    if full:
        out.update(school=m['school'], loginId=m['login_id'], mustChange=bool(m['must_change']),
                   memo=m['memo'], updatedAt=m['updated'])
    return out


# ---------------------------------------------------------------- sign in

class MemberLogin(BaseModel):
    loginId: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=1, max_length=256)


def _throttle(conn, keys: list[str]):
    now = time.time()
    conn.execute('DELETE FROM attempts WHERE started<?', (now - server.LOGIN_WINDOW,))
    for key in keys:
        row = conn.execute('SELECT count FROM attempts WHERE address=?', (key,)).fetchone()
        if row and row['count'] >= server.LOGIN_LIMIT:
            raise HTTPException(429, '로그인 시도가 많습니다. 15분 후 다시 시도하십시오.')
    for key in keys:
        conn.execute('INSERT INTO attempts(address, count, started) VALUES(?,1,?) '
                     'ON CONFLICT(address) DO UPDATE SET count=count+1', (key, now))


def _start_session(conn, response: Response, member_id: str):
    token = secrets.token_urlsafe(32)
    now = time.time()
    conn.execute('DELETE FROM member_sessions WHERE expires<?', (now,))
    conn.execute('INSERT INTO member_sessions(token, member_id, expires) VALUES(?,?,?)',
                 (_token_digest(token), member_id, now + MEMBER_SESSION_SECONDS))
    response.set_cookie(MEMBER_COOKIE, token, max_age=MEMBER_SESSION_SECONDS, httponly=True,
                        secure=server.SECURE_COOKIE, samesite='lax', path='/')


@router.post('/login')
def member_login(body: MemberLogin, request: Request, response: Response):
    address = request.client.host if request.client else 'local'
    login_id = body.loginId.strip().lower()
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        _throttle(conn, ['portal:' + address, 'portal-id:' + login_id])
        user = conn.execute('SELECT id, salt, password FROM members WHERE login_id=?', (login_id,)).fetchone()
    result = password_hash(body.password, user['salt'] if user else '00' * 16)
    if not user or not hmac.compare_digest(user['password'], result):
        raise HTTPException(401, '아이디 또는 비밀번호를 확인해 주십시오.')
    with db() as conn:
        conn.execute('DELETE FROM attempts WHERE address IN (?,?)', ('portal:' + address, 'portal-id:' + login_id))
        _start_session(conn, response, user['id'])
    response.delete_cookie('voda_session', path='/')
    return {'ok': True}


@router.post('/logout')
def member_logout(request: Request, response: Response):
    with db() as conn:
        conn.execute('DELETE FROM member_sessions WHERE token=?', (_token_digest(request.cookies.get(MEMBER_COOKIE, '')),))
        conn.execute('DELETE FROM sessions WHERE token=?', (_token_digest(request.cookies.get('voda_session', '')),))
    response.delete_cookie(MEMBER_COOKIE, path='/')
    response.delete_cookie('voda_session', path='/')
    return {'ok': True}


@router.get('/me')
def me(actor: Actor = Depends(signed_in)):
    with db() as conn:
        chapters = [dict(r) for r in conn.execute('SELECT id, name, code FROM chapters ORDER BY sort, name')]
    return {
        'kind': 'member' if actor.member else 'admin',
        'name': actor.name,
        'member': public_member(actor.member, full=True) if actor.member else None,
        'isAdmin': bool(actor.admin), 'isPresident': actor.is_president, 'isSuper': actor.is_super,
        'mustChange': bool(actor.member and actor.member['must_change']),
        'tabs': actor.tabs() if not (actor.member and actor.member['must_change']) else [],
        'chapters': chapters, 'roles': ROLES, 'kinds': KINDS, 'now': now_ms(),
    }


def _check_password(password: str, login_id: str):
    if len(password) < 8 or len(password) > 256:
        raise HTTPException(422, '비밀번호는 8자 이상으로 정해 주십시오.')
    if password.lower() == login_id:
        raise HTTPException(422, '비밀번호를 아이디와 다르게 정해 주십시오.')


def _check_login_id(conn, login_id: str, member_id: str):
    if not re.fullmatch(LOGIN_ID, login_id):
        raise HTTPException(422, '아이디는 영문 소문자·숫자·._- 4~30자로 정해 주십시오.')
    taken = conn.execute('SELECT 1 FROM members WHERE (login_id=? OR initial_id=?) AND id<>?',
                         (login_id, login_id, member_id)).fetchone()
    if taken:
        raise HTTPException(409, '이미 사용 중인 아이디입니다.')


class AccountSetup(BaseModel):
    loginId: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=1, max_length=256)
    currentPassword: str = Field(default='', max_length=256)


def _set_credentials(conn, member: dict, login_id: str, password: str):
    salt = secrets.token_hex(16)
    conn.execute('UPDATE members SET login_id=?, salt=?, password=?, must_change=0, updated=? WHERE id=?',
                 (login_id, salt, password_hash(password, salt), bump(member['updated']), member['id']))


@router.post('/account/setup')
def account_setup(body: AccountSetup, request: Request, response: Response, actor: Actor = Depends(signed_in)):
    """First login: replace the initial ID and password. Later: change either with the current password."""
    need_member(actor)
    member = actor.member
    login_id = body.loginId.strip().lower()
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if not member['must_change']:
            if not hmac.compare_digest(member['password'], password_hash(body.currentPassword, member['salt'])):
                raise HTTPException(403, '현재 비밀번호가 맞지 않습니다.')
        elif login_id == member['initial_id']:
            raise HTTPException(422, '처음 받은 아이디와 다른 새 아이디를 정해 주십시오.')
        _check_login_id(conn, login_id, member['id'])
        _check_password(body.password, login_id)
        _set_credentials(conn, member, login_id, body.password)
        conn.execute('DELETE FROM member_sessions WHERE member_id=?', (member['id'],))
        _start_session(conn, response, member['id'])
    return {'ok': True, 'loginId': login_id}


# ---------------------------------------------------------------- attendance rules

def timing(e: dict) -> dict:
    return {'open': e['starts_at'] - e['open_before_min'] * 60000, 'close': e['starts_at'] + e['close_after_min'] * 60000}


def qr_code(event: dict, slot: int) -> str:
    return hmac.new(event['qr_secret'].encode(), str(slot).encode(), hashlib.sha256).hexdigest()[:12]


def distance_m(lat1, lng1, lat2, lng2) -> float:
    r = math.radians
    h = math.sin(r(lat2 - lat1) / 2) ** 2 + math.cos(r(lat1)) * math.cos(r(lat2)) * math.sin(r(lng2 - lng1) / 2) ** 2
    return 2 * 6371000 * math.asin(min(1, math.sqrt(h)))


def event_out(e: dict, chapters: dict | None = None) -> dict:
    out = {k: e[k] for k in ('id', 'title', 'kind', 'radius_m', 'open_before_min', 'close_after_min', 'lat', 'lng')}
    out.update(required=bool(e['required']), chapterId=e['chapter_id'], startsAt=e['starts_at'], endsAt=e['ends_at'],
               placeName=e['place_name'], address=e['address'], requireLocation=bool(e['require_location']),
               notice=e['notice'], updatedAt=e['updated'])
    if chapters is not None:
        out['chapter'] = chapters.get(e['chapter_id'])
    return out


def applies(e: dict, chapter_id) -> bool:
    return e['chapter_id'] is None or e['chapter_id'] == chapter_id


def _events(conn) -> list[dict]:
    return [dict(r) for r in conn.execute('SELECT * FROM events ORDER BY starts_at, id')]


def _chapters(conn) -> dict:
    return {r['id']: r['name'] for r in conn.execute('SELECT id, name FROM chapters')}


@router.get('/dashboard')
def dashboard(actor: Actor = Depends(ready)):
    """Own schedule, attendance and late notes (tabs home / schedule / attendance / late)."""
    need_member(actor)
    with db() as conn:
        chapters = _chapters(conn)
        att = {r['event_id']: dict(r) for r in conn.execute('SELECT * FROM attendance WHERE member_id=?', (actor.id,))}
        late = {r['event_id']: dict(r) for r in conn.execute('SELECT * FROM late_requests WHERE member_id=?', (actor.id,))}
        events = []
        for e in _events(conn):
            if not applies(e, actor.chapter_id):
                continue
            out = event_out(e, chapters)
            a, l = att.get(e['id']), late.get(e['id'])
            out['attendance'] = {'status': a['status'], 'checkedAt': a['checked_at']} if a else None
            out['late'] = {'id': l['id'], 'reason': l['reason'], 'eta': l['eta'], 'status': l['status'],
                           'createdAt': l['created']} if l else None
            events.append(out)
        changes = [_change_out(r) for r in conn.execute(
            'SELECT * FROM att_changes WHERE member_id=? ORDER BY created DESC', (actor.id,))]
        return {'now': now_ms(), 'settings': read_portal(conn)['attendance'], 'events': events, 'changes': changes}


# ---------------------------------------------------------------- attendance history

ATT_STATUS_LABEL = {'present': '출석', 'manual': '출석(수동)', 'excused': '사유 인정', 'absent': '결석'}


def _att_status(conn, event_id: str, member_id: str) -> str:
    row = conn.execute('SELECT status FROM attendance WHERE event_id=? AND member_id=?', (event_id, member_id)).fetchone()
    return row['status'] if row else 'absent'


def _log_att(conn, event_id: str, member_id: str, before: str, after: str, source: str, actor: str = '', note: str = ''):
    """Record every attendance change; sources: qr, staff, late, correction."""
    if before == after:
        return
    conn.execute('INSERT INTO att_log(event_id, member_id, from_status, to_status, source, actor, note, at) '
                 'VALUES(?,?,?,?,?,?,?,?)', (event_id, member_id, before, after, source, actor, note, now_ms()))


def _apply_att(conn, event_id: str, member_id: str, status: str, note: str):
    if status == 'absent':
        conn.execute('DELETE FROM attendance WHERE event_id=? AND member_id=?', (event_id, member_id))
    else:
        conn.execute('INSERT INTO attendance(event_id, member_id, status, checked_at, note) VALUES(?,?,?,?,?) '
                     'ON CONFLICT(event_id, member_id) DO UPDATE SET status=excluded.status, note=excluded.note',
                     (event_id, member_id, status, now_ms(), note))


def _log_out(r) -> dict:
    return {'id': r['id'], 'eventId': r['event_id'], 'memberId': r['member_id'], 'from': r['from_status'],
            'to': r['to_status'], 'source': r['source'], 'actor': r['actor'], 'note': r['note'], 'at': r['at']}


def _change_out(r) -> dict:
    return {'id': r['id'], 'eventId': r['event_id'], 'memberId': r['member_id'], 'from': r['from_status'],
            'to': r['to_status'], 'reason': r['reason'], 'status': r['status'], 'createdAt': r['created'],
            'decidedAt': r['decided'], 'decidedBy': r['decided_by'], 'decideNote': r['decide_note']}


class CheckIn(BaseModel):
    eventId: str = Field(min_length=1, max_length=60)
    code: str = Field(min_length=1, max_length=40)
    lat: float | None = Field(default=None, ge=-90, le=90)
    lng: float | None = Field(default=None, ge=-180, le=180)
    accuracy: float | None = Field(default=None, ge=0, le=100000)
    device: str = Field(default='', max_length=80)


def _kst(ms: int, fmt: str) -> str:
    from datetime import datetime
    from zoneinfo import ZoneInfo
    return datetime.fromtimestamp(ms / 1000, ZoneInfo('Asia/Seoul')).strftime(fmt)


@router.post('/checkin')
def check_in(body: CheckIn, actor: Actor = Depends(ready)):
    need_member(actor)
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM events WHERE id=?', (body.eventId,)).fetchone()
        if not row:
            raise HTTPException(404, '존재하지 않는 일정입니다. 화면의 QR을 다시 스캔해 주십시오.')
        e = dict(row)
        if not applies(e, actor.chapter_id):
            raise HTTPException(403, f"내 지부의 일정이 아닙니다. ({e['title']})")
        done = conn.execute('SELECT status, checked_at FROM attendance WHERE event_id=? AND member_id=?',
                            (e['id'], actor.id)).fetchone()
        if done:
            return {'already': True, 'status': done['status'], 'checkedAt': done['checked_at'], 'title': e['title']}
        t, k = now_ms(), timing(e)
        if t < k['open']:
            raise HTTPException(409, f"아직 출석 시간이 아닙니다. {_kst(k['open'], '%m/%d %H:%M')}부터 출석할 수 있습니다.")
        if t > k['close']:
            raise HTTPException(409, f"출석 가능 시간이 지났습니다 ({_kst(k['close'], '%H:%M')} 마감). 늦는 경우 지각 사유를 남겨 주십시오.")
        conf = read_portal(conn)['attendance']
        slot = t // 1000 // conf['qrPeriodSec']
        if not any(hmac.compare_digest(body.code, qr_code(e, slot - i)) for i in range(conf['qrValidWindows'])):
            raise HTTPException(409, 'QR 코드가 만료되었습니다. 화면에 떠 있는 QR을 다시 스캔해 주십시오.')
        dist = None
        if e['require_location'] and e['lat'] is not None:
            if body.lat is None or body.lng is None:
                raise HTTPException(409, '위치 정보가 필요합니다. 브라우저의 위치 권한을 허용한 뒤 다시 시도해 주십시오.')
            dist = distance_m(e['lat'], e['lng'], body.lat, body.lng)
            if dist > e['radius_m'] + min(max(body.accuracy or 0, 0), 100):
                raise HTTPException(409, f'모임 장소에서 약 {round(dist)}m 떨어져 있습니다. 장소 근처에서 다시 시도해 주십시오.')
        if body.device and conn.execute('SELECT 1 FROM attendance WHERE event_id=? AND device_id=? AND member_id<>?',
                                        (e['id'], body.device, actor.id)).fetchone():
            raise HTTPException(409, '이 기기로 이미 다른 회원이 출석했습니다. 본인 휴대폰으로 출석해 주십시오.')
        conn.execute('INSERT INTO attendance(event_id, member_id, status, checked_at, device_id, distance_m, note) '
                     "VALUES(?,?,'present',?,?,?,'')", (e['id'], actor.id, t, body.device or None,
                                                         None if dist is None else round(dist)))
        _log_att(conn, e['id'], actor.id, 'absent', 'present', 'qr', actor.name)
    return {'already': False, 'status': 'present', 'checkedAt': t, 'title': e['title'],
            'distanceM': None if dist is None else round(dist)}


class LateNote(BaseModel):
    eventId: str = Field(min_length=1, max_length=60)
    reason: str = Field(min_length=1, max_length=300)
    eta: str = Field(default='', max_length=10)


@router.post('/late')
def submit_late(body: LateNote, actor: Actor = Depends(ready)):
    need_member(actor)
    reason = body.reason.strip()
    if not reason:
        raise HTTPException(422, '사유를 작성해 주십시오.')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM events WHERE id=?', (body.eventId,)).fetchone()
        if not row or not applies(dict(row), actor.chapter_id):
            raise HTTPException(404, '사유를 남길 수 있는 일정이 아닙니다.')
        if now_ms() >= row['ends_at']:
            raise HTTPException(409, '이미 끝난 일정입니다.')
        if conn.execute('SELECT 1 FROM attendance WHERE event_id=? AND member_id=?', (row['id'], actor.id)).fetchone():
            raise HTTPException(409, '이미 출석 처리된 일정입니다.')
        old = conn.execute('SELECT status FROM late_requests WHERE event_id=? AND member_id=?', (row['id'], actor.id)).fetchone()
        if old and old['status'] == 'approved':
            raise HTTPException(409, '이미 승인된 사유가 있습니다.')
        conn.execute("INSERT INTO late_requests(id, event_id, member_id, reason, eta, status, created) VALUES(?,?,?,?,?,'pending',?) "
                     "ON CONFLICT(event_id, member_id) DO UPDATE SET reason=excluded.reason, eta=excluded.eta, "
                     "status='pending', created=excluded.created, decided=NULL",
                     (str(uuid4()), row['id'], actor.id, reason, body.eta.strip(), now_ms()))
    return {'ok': True}


@router.delete('/late/{event_id}')
def cancel_late(event_id: str, actor: Actor = Depends(ready)):
    need_member(actor)
    with db() as conn:
        conn.execute("DELETE FROM late_requests WHERE event_id=? AND member_id=? AND status='pending'", (event_id, actor.id))
    return {'ok': True}


# ---------------------------------------------------------------- attendance management (staff)

MANAGE_TABS = ('checkin', 'board', 'latemgmt', 'corrmgmt', 'attedit', 'attimport', 'events')


def need_any(actor: Actor, tabs):
    if not any(actor.can(t) for t in tabs):
        raise HTTPException(403, '이 메뉴를 사용할 권한이 없습니다.')


@router.get('/manage/overview')
def manage_overview(actor: Actor = Depends(ready)):
    need_any(actor, MANAGE_TABS)
    with db() as conn:
        chapters = _chapters(conn)
        events = [event_out(e, chapters) for e in _events(conn) if actor.scope(e['chapter_id'])]
        ids = {e['id'] for e in events}
        members = [public_member(dict(m)) for m in conn.execute(
            'SELECT m.*, c.name AS chapter FROM members m LEFT JOIN chapters c ON c.id=m.chapter_id ORDER BY c.sort, m.name')
            if actor.sees_all_chapters or m['chapter_id'] == actor.chapter_id]
        mids = {m['id'] for m in members}
        attendance = [{'eventId': r['event_id'], 'memberId': r['member_id'], 'status': r['status'],
                       'checkedAt': r['checked_at'], 'distanceM': r['distance_m'], 'note': r['note']}
                      for r in conn.execute('SELECT * FROM attendance') if r['event_id'] in ids and r['member_id'] in mids]
        late = [{'id': r['id'], 'eventId': r['event_id'], 'memberId': r['member_id'], 'reason': r['reason'], 'eta': r['eta'],
                 'status': r['status'], 'createdAt': r['created'], 'decidedAt': r['decided']}
                for r in conn.execute('SELECT * FROM late_requests ORDER BY created DESC')
                if r['event_id'] in ids and r['member_id'] in mids]
        changes = [_change_out(r) for r in conn.execute('SELECT * FROM att_changes ORDER BY created DESC')
                   if r['event_id'] in ids and r['member_id'] in mids]
        return {'now': now_ms(), 'settings': read_portal(conn)['attendance'], 'events': events, 'members': members,
                'attendance': attendance, 'late': late, 'changes': changes,
                'canAllChapters': actor.sees_all_chapters, 'myChapterId': actor.chapter_id}


def _scoped_event(conn, actor: Actor, event_id: str) -> dict:
    row = conn.execute('SELECT * FROM events WHERE id=?', (event_id,)).fetchone()
    if not row or not actor.scope(row['chapter_id']):
        raise HTTPException(404, '일정을 찾을 수 없습니다.')
    return dict(row)


def _scoped_member(conn, actor: Actor, member_id: str) -> dict:
    m = _member_row(conn, member_id)
    if not m or not (actor.sees_all_chapters or m['chapter_id'] == actor.chapter_id):
        raise HTTPException(404, '회원을 찾을 수 없습니다.')
    return m


@router.get('/manage/qr/{event_id}')
def manage_qr(event_id: str, actor: Actor = Depends(ready)):
    need(actor, 'checkin')
    with db() as conn:
        e = _scoped_event(conn, actor, event_id)
        conf = read_portal(conn)['attendance']
        t = time.time()
        per = conf['qrPeriodSec']
        slot = int(t // per)
        recent = [{'name': r['name'], 'checkedAt': r['checked_at'], 'status': r['status']} for r in conn.execute(
            'SELECT m.name, a.checked_at, a.status FROM attendance a JOIN members m ON m.id=a.member_id '
            'WHERE a.event_id=? ORDER BY a.checked_at DESC LIMIT 8', (e['id'],))]
        count = conn.execute('SELECT count(*) FROM attendance WHERE event_id=?', (e['id'],)).fetchone()[0]
        if e['chapter_id'] is None:
            total = conn.execute('SELECT count(*) FROM members').fetchone()[0]
        else:
            total = conn.execute('SELECT count(*) FROM members WHERE chapter_id=?', (e['chapter_id'],)).fetchone()[0]
    return {'code': qr_code(e, slot), 'period': per, 'expiresIn': round((slot + 1) * per - t, 1),
            'count': count, 'total': total, 'recent': recent, 'now': now_ms()}


class SetAttendance(BaseModel):
    eventId: str = Field(min_length=1, max_length=60)
    memberId: str = Field(min_length=1, max_length=60)
    status: Literal['manual', 'excused', 'absent']
    reason: str = Field(default='', max_length=300)


@router.put('/manage/attendance')
def set_attendance(body: SetAttendance, actor: Actor = Depends(ready)):
    need(actor, 'board')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        e = _scoped_event(conn, actor, body.eventId)
        m = _scoped_member(conn, actor, body.memberId)
        if not applies(e, m['chapter_id']):
            raise HTTPException(422, '이 회원의 지부 일정이 아닙니다.')
        before = _att_status(conn, e['id'], m['id'])
        note = '운영진 수동 처리' if body.status == 'manual' else '운영진 사유 인정'
        _apply_att(conn, e['id'], m['id'], body.status, f'{note} · {actor.name}')
        _log_att(conn, e['id'], m['id'], before, body.status, 'staff', actor.name, body.reason.strip())
    return {'ok': True}


class Decide(BaseModel):
    approve: bool


@router.post('/manage/late/{late_id}')
def decide_late(late_id: str, body: Decide, actor: Actor = Depends(ready)):
    need(actor, 'latemgmt')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM late_requests WHERE id=?', (late_id,)).fetchone()
        if not row:
            raise HTTPException(404, '요청을 찾을 수 없습니다.')
        _scoped_event(conn, actor, row['event_id'])
        _scoped_member(conn, actor, row['member_id'])
        conn.execute('UPDATE late_requests SET status=?, decided=? WHERE id=?',
                     ('approved' if body.approve else 'rejected', now_ms(), late_id))
        before = _att_status(conn, row['event_id'], row['member_id'])
        if body.approve:
            conn.execute("INSERT OR IGNORE INTO attendance(event_id, member_id, status, checked_at, note) "
                         "VALUES(?,?,'excused',?,?)", (row['event_id'], row['member_id'], now_ms(), f'지각 사유 승인 · {actor.name}'))
        else:
            conn.execute("DELETE FROM attendance WHERE event_id=? AND member_id=? AND status='excused'",
                         (row['event_id'], row['member_id']))
        _log_att(conn, row['event_id'], row['member_id'], before, _att_status(conn, row['event_id'], row['member_id']),
                 'late', actor.name, '지각 사유 승인' if body.approve else '지각 사유 반려')
    return {'ok': True}


# ---------------------------------------------------------------- attendance corrections

class ChangeRequest(BaseModel):
    eventId: str = Field(min_length=1, max_length=60)
    to: Literal['present', 'excused']
    reason: str = Field(min_length=1, max_length=500)


@router.post('/att-changes', status_code=201)
def request_change(body: ChangeRequest, actor: Actor = Depends(ready)):
    """A member asks staff to correct their own attendance for an event that has started."""
    need_member(actor)
    need(actor, 'correction')
    reason = body.reason.strip()
    if not reason:
        raise HTTPException(422, '정정 사유를 작성해 주십시오.')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM events WHERE id=?', (body.eventId,)).fetchone()
        if not row or not applies(dict(row), actor.chapter_id):
            raise HTTPException(404, '정정을 신청할 수 있는 일정이 아닙니다.')
        if now_ms() < row['starts_at']:
            raise HTTPException(409, '아직 시작하지 않은 일정입니다. 늦는 경우 지각 사유를 제출해 주십시오.')
        before = _att_status(conn, row['id'], actor.id)
        if before in ('present', 'manual') or (before == 'excused' and body.to == 'excused'):
            raise HTTPException(409, f"현재 출결이 이미 '{ATT_STATUS_LABEL[before]}'입니다.")
        if conn.execute("SELECT 1 FROM att_changes WHERE event_id=? AND member_id=? AND status='pending'",
                        (row['id'], actor.id)).fetchone():
            raise HTTPException(409, '이 일정에 처리 대기 중인 정정 신청이 있습니다.')
        cid = str(uuid4())
        conn.execute("INSERT INTO att_changes(id, event_id, member_id, from_status, to_status, reason, status, created) "
                     "VALUES(?,?,?,?,?,?,'pending',?)", (cid, row['id'], actor.id, before, body.to, reason, now_ms()))
        return _change_out(conn.execute('SELECT * FROM att_changes WHERE id=?', (cid,)).fetchone())


@router.delete('/att-changes/{change_id}')
def cancel_change(change_id: str, actor: Actor = Depends(ready)):
    need_member(actor)
    with db() as conn:
        conn.execute("DELETE FROM att_changes WHERE id=? AND member_id=? AND status='pending'", (change_id, actor.id))
    return {'ok': True}


class ChangeDecision(BaseModel):
    approve: bool
    note: str = Field(default='', max_length=300)


@router.post('/manage/att-changes/{change_id}')
def decide_change(change_id: str, body: ChangeDecision, actor: Actor = Depends(ready)):
    need(actor, 'corrmgmt')
    note = body.note.strip()
    if not body.approve and not note:
        raise HTTPException(422, '반려 사유를 작성해 주십시오.')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM att_changes WHERE id=?', (change_id,)).fetchone()
        if not row:
            raise HTTPException(404, '정정 신청을 찾을 수 없습니다.')
        _scoped_event(conn, actor, row['event_id'])
        _scoped_member(conn, actor, row['member_id'])
        if row['status'] != 'pending':
            raise HTTPException(409, '이미 처리된 신청입니다.')
        conn.execute('UPDATE att_changes SET status=?, decided=?, decided_by=?, decide_note=? WHERE id=?',
                     ('approved' if body.approve else 'rejected', now_ms(), actor.name, note, change_id))
        if body.approve:
            before = _att_status(conn, row['event_id'], row['member_id'])
            after = 'manual' if row['to_status'] == 'present' else 'excused'
            _apply_att(conn, row['event_id'], row['member_id'], after, f'출결 정정 승인 · {actor.name}')
            _log_att(conn, row['event_id'], row['member_id'], before, after, 'correction', actor.name, row['reason'])
        return _change_out(conn.execute('SELECT * FROM att_changes WHERE id=?', (change_id,)).fetchone())


@router.get('/manage/att-log')
def attendance_log(eventId: str = '', memberId: str = '', actor: Actor = Depends(ready)):
    """Change history for one cell of the board (or a whole event / member)."""
    need_any(actor, ('board', 'corrmgmt'))
    if not eventId and not memberId:
        raise HTTPException(422, '일정이나 회원을 지정해 주십시오.')
    with db() as conn:
        if eventId:
            _scoped_event(conn, actor, eventId)
        if memberId:
            _scoped_member(conn, actor, memberId)
        sql, args = 'SELECT * FROM att_log WHERE 1=1', []
        if eventId:
            sql += ' AND event_id=?'; args.append(eventId)
        if memberId:
            sql += ' AND member_id=?'; args.append(memberId)
        rows = conn.execute(sql + ' ORDER BY at DESC LIMIT 200', args).fetchall()
        out = []
        for r in rows:
            m = conn.execute('SELECT chapter_id FROM members WHERE id=?', (r['member_id'],)).fetchone()
            if actor.sees_all_chapters or (m and m['chapter_id'] == actor.chapter_id):
                out.append(_log_out(r))
        return {'log': out}


class EventBody(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=1, max_length=80)
    kind: Literal['chapter', 'lecture', 'mt', 'closing', 'run', 'etc']
    required: bool = True
    chapterId: int | None = None
    startsAt: int = Field(gt=0)
    endsAt: int = Field(gt=0)
    placeName: str = Field(default='', max_length=120)
    address: str = Field(default='', max_length=200)
    lat: float | None = Field(default=None, ge=-90, le=90)
    lng: float | None = Field(default=None, ge=-180, le=180)
    radius_m: int = Field(default=200, ge=20, le=5000)
    requireLocation: bool = True
    open_before_min: int = Field(default=30, ge=0, le=720)
    close_after_min: int = Field(default=15, ge=0, le=720)
    notice: str = Field(default='', max_length=2000)
    updatedAt: int | None = None


def _event_values(conn, actor: Actor, body: EventBody) -> dict:
    title = body.title.strip()
    if not title:
        raise HTTPException(422, '일정 이름을 입력해 주십시오.')
    if body.endsAt <= body.startsAt:
        raise HTTPException(422, '종료 시간은 시작 시간보다 뒤여야 합니다.')
    if (body.lat is None) != (body.lng is None):
        raise HTTPException(422, '좌표는 위도와 경도를 함께 입력해 주십시오.')
    if body.requireLocation and body.lat is None:
        raise HTTPException(422, '위치 확인을 하려면 좌표가 필요합니다. 좌표를 넣거나 위치 확인을 꺼 주십시오.')
    if body.chapterId is not None and not conn.execute('SELECT 1 FROM chapters WHERE id=?', (body.chapterId,)).fetchone():
        raise HTTPException(422, '없는 지부입니다.')
    if not actor.sees_all_chapters and body.chapterId != actor.chapter_id:
        raise HTTPException(403, '내 지부 일정만 만들거나 고칠 수 있습니다.')
    return {'title': title, 'kind': body.kind, 'required': int(body.required), 'chapter_id': body.chapterId,
            'starts_at': body.startsAt, 'ends_at': body.endsAt, 'place_name': body.placeName.strip(),
            'address': body.address.strip(), 'lat': body.lat, 'lng': body.lng, 'radius_m': body.radius_m,
            'require_location': int(body.requireLocation), 'open_before_min': body.open_before_min,
            'close_after_min': body.close_after_min, 'notice': body.notice.strip()}


@router.post('/manage/events', status_code=201)
def create_event(body: EventBody, actor: Actor = Depends(ready)):
    need(actor, 'events')
    with db() as conn:
        values = _event_values(conn, actor, body)
        values.update(id=str(uuid4()), qr_secret=secrets.token_hex(16), updated=now_ms())
        cols = ', '.join(values)
        conn.execute(f'INSERT INTO events({cols}) VALUES({", ".join("?" * len(values))})', list(values.values()))
        return event_out(values, _chapters(conn))


@router.put('/manage/events/{event_id}')
def update_event(event_id: str, body: EventBody, actor: Actor = Depends(ready)):
    need(actor, 'events')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = _scoped_event(conn, actor, event_id)
        if body.updatedAt != current['updated']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        values = _event_values(conn, actor, body)
        values['updated'] = bump(current['updated'])
        conn.execute(f'UPDATE events SET {", ".join(k + "=?" for k in values)} WHERE id=?', [*values.values(), event_id])
        return event_out({**current, **values}, _chapters(conn))


@router.delete('/manage/events/{event_id}')
def delete_event(event_id: str, updatedAt: int, actor: Actor = Depends(ready)):
    need(actor, 'events')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = _scoped_event(conn, actor, event_id)
        if updatedAt != current['updated']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        conn.execute('DELETE FROM events WHERE id=?', (event_id,))
    return {'ok': True}


# ---------------------------------------------------------------- members, roles and grants

def _hash_new(password: str) -> tuple[str, str]:
    salt = secrets.token_hex(16)
    return salt, password_hash(password, salt)


def _role_from_text(text: str) -> tuple[str, str]:
    """Roster '운영진' column -> (role, title). '중앙' anywhere wins; any other staff word is chapter staff."""
    text = ' '.join(text.split())
    if not text:
        return 'member', ''
    if '중앙' in text:
        return 'central', text
    if any(word in text for word in ('지부', '운영진', '지부장', '임원')):
        return 'chapter', text
    return 'member', text


def _chapter_by_name(conn, name: str):
    name = name.strip()
    if not name:
        return None
    short = name[:-2] if name.endswith('지부') and len(name) > 2 else name
    return conn.execute('SELECT * FROM chapters WHERE name IN (?,?) OR code=?', (name, short, name.upper())).fetchone()


def _new_initial_id(conn, code: str, last4: str) -> str:
    base = (code + last4).lower()
    candidate, n = base, 1
    while conn.execute('SELECT 1 FROM members WHERE initial_id=? OR login_id=?', (candidate, candidate)).fetchone():
        n += 1
        candidate = f'{base}-{n}'
    return candidate


class RosterRow(BaseModel):
    model_config = ConfigDict(extra='forbid')
    chapter: str = Field(default='', max_length=30)
    name: str = Field(default='', max_length=40)
    school: str = Field(default='', max_length=80)
    phone: str = Field(default='', max_length=40)
    staff: str = Field(default='', max_length=40)


class Roster(BaseModel):
    rows: list[RosterRow] = Field(min_length=1, max_length=1000)


@router.post('/members/import')
def import_members(body: Roster, actor: Actor = Depends(ready)):
    """Create accounts from roster rows. The phone number is used only to derive the initial ID and
    password (last 4 digits) and is not stored. Rows matching an existing member are skipped."""
    need_super(actor)
    results = []
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        for row in body.rows:
            name = ''.join(row.name.split())
            digits = re.sub(r'\D', '', row.phone)
            chapter = _chapter_by_name(conn, row.chapter)
            item = {'name': name, 'chapter': row.chapter.strip()}
            if not name:
                results.append({**item, 'status': 'error', 'message': '이름이 비어 있습니다.'})
                continue
            if not chapter:
                results.append({**item, 'status': 'error', 'message': '없는 지부입니다. 포털 설정에서 지부를 먼저 추가해 주십시오.'})
                continue
            if len(digits) < 4:
                results.append({**item, 'status': 'error', 'message': '연락처가 없거나 4자리보다 짧습니다.'})
                continue
            last4 = digits[-4:]
            base = (chapter['code'] + last4).lower()
            existing = conn.execute("SELECT login_id, must_change FROM members WHERE name=? AND chapter_id=? "
                                    "AND (initial_id=? OR initial_id LIKE ?)", (name, chapter['id'], base, base + '-%')).fetchone()
            if existing:
                results.append({**item, 'status': 'skipped', 'loginId': existing['login_id'].upper() if existing['must_change'] else '',
                                'message': '이미 등록된 회원입니다.'})
                continue
            role, title = _role_from_text(row.staff)
            initial = _new_initial_id(conn, chapter['code'], last4)
            salt, hashed = _hash_new(last4)
            ts = now_ms()
            conn.execute('INSERT INTO members(id, name, chapter_id, school, role, title, login_id, initial_id, salt, password, '
                         'must_change, memo, created, updated) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?)',
                         (str(uuid4()), name, chapter['id'], row.school.strip(), role, title, initial, initial, salt, hashed,
                          '', ts, ts))
            results.append({**item, 'status': 'created', 'loginId': initial.upper(), 'role': role,
                            'message': '' if initial == base else '같은 지부에 뒷자리가 같은 회원이 있어 번호를 붙였습니다.'})
    summary = {s: sum(r['status'] == s for r in results) for s in ('created', 'skipped', 'error')}
    return {'summary': summary, 'results': results}


def _members_payload(conn, actor: Actor) -> list[dict]:
    grants: dict[str, list[str]] = {}
    for r in conn.execute('SELECT member_id, tab FROM grants'):
        grants.setdefault(r['member_id'], []).append(r['tab'])
    out = []
    for m in conn.execute('SELECT m.*, c.name AS chapter FROM members m LEFT JOIN chapters c ON c.id=m.chapter_id '
                          'ORDER BY c.sort, m.name'):
        m = dict(m)
        if not (actor.sees_all_chapters or m['chapter_id'] == actor.chapter_id):
            continue
        item = public_member(m, full=True)
        if not actor.is_super:
            item.pop('loginId')
        item['grants'] = grants.get(m['id'], []) if actor.is_super else []
        out.append(item)
    return out


@router.get('/members')
def list_members(actor: Actor = Depends(ready)):
    need(actor, 'members')
    with db() as conn:
        return {'members': _members_payload(conn, actor), 'presidentId': read_portal(conn)['presidentId']}


class MemberBody(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=40)
    chapterId: int | None = None
    school: str = Field(default='', max_length=80)
    memo: str = Field(default='', max_length=300)
    role: Literal['member', 'chapter', 'central'] | None = None
    title: str | None = Field(default=None, max_length=40)
    grants: list[str] | None = Field(default=None, max_length=len(TABS))
    updatedAt: int | None = None


def _apply_member(conn, actor: Actor, member_id: str, body: MemberBody, current: dict | None):
    name = ''.join(body.name.split())
    if not name:
        raise HTTPException(422, '이름을 입력해 주십시오.')
    if body.chapterId is not None and not conn.execute('SELECT 1 FROM chapters WHERE id=?', (body.chapterId,)).fetchone():
        raise HTTPException(422, '없는 지부입니다.')
    if not actor.sees_all_chapters and body.chapterId != actor.chapter_id:
        raise HTTPException(403, '내 지부 회원만 관리할 수 있습니다.')
    sensitive = body.role is not None or body.title is not None or body.grants is not None
    if sensitive and not actor.is_super:
        raise HTTPException(403, '역할과 권한은 대표자 또는 관리자만 바꿀 수 있습니다.')
    role = body.role if body.role is not None else (current['role'] if current else 'member')
    title = body.title.strip() if body.title is not None else (current['title'] if current else '')
    ts = bump(current['updated']) if current else now_ms()
    conn.execute('UPDATE members SET name=?, chapter_id=?, school=?, memo=?, role=?, title=?, updated=? WHERE id=?',
                 (name, body.chapterId, body.school.strip(), body.memo.strip(), role, title, ts, member_id))
    if body.grants is not None:
        bad = set(body.grants) - set(TAB_IDS)
        if bad:
            raise HTTPException(422, '없는 메뉴입니다: ' + ', '.join(sorted(bad)))
        conn.execute('DELETE FROM grants WHERE member_id=?', (member_id,))
        for tab in sorted(set(body.grants)):
            conn.execute('INSERT INTO grants(member_id, tab) VALUES(?,?)', (member_id, tab))


def _temp_password() -> str:
    alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
    return ''.join(secrets.choice(alphabet) for _ in range(10))


@router.post('/members', status_code=201)
def create_member(body: MemberBody, actor: Actor = Depends(ready)):
    """Add one member without a phone number: a temporary ID and password are issued and shown once."""
    need(actor, 'members')
    member_id = str(uuid4())
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        code = 'm'
        if body.chapterId is not None:
            row = conn.execute('SELECT code FROM chapters WHERE id=?', (body.chapterId,)).fetchone()
            code = row['code'].lower() if row else 'm'
        initial = _new_initial_id(conn, code, secrets.token_hex(2))
        password = _temp_password()
        salt, hashed = _hash_new(password)
        ts = now_ms()
        conn.execute("INSERT INTO members(id, name, chapter_id, login_id, initial_id, salt, password, must_change, created, updated) "
                     "VALUES(?,?,?,?,?,?,?,1,?,?)", (member_id, '-', body.chapterId, initial, initial, salt, hashed, ts, ts))
        _apply_member(conn, actor, member_id, body, None)
        return {'id': member_id, 'loginId': initial.upper(), 'password': password}


@router.put('/members/{member_id}')
def update_member(member_id: str, body: MemberBody, actor: Actor = Depends(ready)):
    need(actor, 'members')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = _scoped_member(conn, actor, member_id)
        if body.updatedAt != current['updated']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        _apply_member(conn, actor, member_id, body, current)
    return {'ok': True}


@router.post('/members/{member_id}/reset')
def reset_member(member_id: str, actor: Actor = Depends(ready)):
    """Issue a one-time password; the member must choose a new ID and password at next login."""
    need_super(actor)
    password = _temp_password()
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        m = _member_row(conn, member_id)
        if not m:
            raise HTTPException(404, '회원을 찾을 수 없습니다.')
        salt, hashed = _hash_new(password)
        conn.execute('UPDATE members SET salt=?, password=?, must_change=1, updated=? WHERE id=?',
                     (salt, hashed, bump(m['updated']), member_id))
        conn.execute('DELETE FROM member_sessions WHERE member_id=?', (member_id,))
    return {'loginId': m['login_id'].upper(), 'password': password}


@router.delete('/members/{member_id}')
def delete_member(member_id: str, updatedAt: int, actor: Actor = Depends(ready)):
    need_super(actor)
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        m = _member_row(conn, member_id)
        if not m:
            raise HTTPException(404, '회원을 찾을 수 없습니다.')
        if updatedAt != m['updated']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        portal = read_portal(conn)
        if portal['presidentId'] == member_id:
            raise HTTPException(409, '대표자는 삭제할 수 없습니다. 대표자를 먼저 변경해 주십시오.')
        conn.execute('DELETE FROM members WHERE id=?', (member_id,))
    return {'ok': True}


# ---------------------------------------------------------------- portal settings (admin / representative)

class TabConf(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: bool
    access: Literal['all', 'staff', 'central', 'granted']


class AttendanceConf(BaseModel):
    model_config = ConfigDict(extra='forbid')
    requiredTotal: int = Field(ge=1, le=100)
    ratioNum: int = Field(ge=1, le=100)
    ratioDen: int = Field(ge=1, le=100)
    qrPeriodSec: int = Field(ge=10, le=600)
    qrValidWindows: int = Field(ge=1, le=20)


class PortalSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    presidentId: str | None = None
    tabs: dict[str, TabConf]
    attendance: AttendanceConf
    updatedAt: int | None = None


@router.get('/settings')
def get_portal_settings(actor: Actor = Depends(ready)):
    need_super(actor)
    with db() as conn:
        data = read_portal(conn)
        chapters = [dict(r) for r in conn.execute('SELECT id, name, code, sort FROM chapters ORDER BY sort, name')]
    return {**data, 'tabList': [{'id': t[0], 'label': t[1], 'defaultAccess': t[2], 'chapterScoped': t[3]} for t in TABS],
            'accessLabels': ACCESS, 'chapters': chapters}


@router.put('/settings')
def update_portal_settings(body: PortalSettings, actor: Actor = Depends(ready)):
    need_super(actor)
    if set(body.tabs) != set(TAB_IDS):
        raise HTTPException(422, '메뉴 목록이 올바르지 않습니다.')
    if not body.tabs['home'].enabled:
        raise HTTPException(422, '홈 메뉴는 끌 수 없습니다.')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        if body.presidentId is not None and not conn.execute('SELECT 1 FROM members WHERE id=?', (body.presidentId,)).fetchone():
            raise HTTPException(422, '대표자로 지정할 회원을 찾을 수 없습니다.')
        data = {'presidentId': body.presidentId, 'tabs': {k: v.model_dump() for k, v in body.tabs.items()},
                'attendance': body.attendance.model_dump()}
        return write_portal(conn, data, body.updatedAt)


class ChapterBody(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=20)
    code: str = Field(pattern=r'^[A-Za-z]{1,3}$')


@router.post('/chapters', status_code=201)
def create_chapter(body: ChapterBody, actor: Actor = Depends(ready)):
    need_super(actor)
    with db() as conn:
        try:
            sort = conn.execute('SELECT coalesce(max(sort), 0) + 1 FROM chapters').fetchone()[0]
            cur = conn.execute('INSERT INTO chapters(name, code, sort) VALUES(?,?,?)', (body.name.strip(), body.code.upper(), sort))
        except server.sqlite3.IntegrityError:
            raise HTTPException(409, '이미 있는 지부 이름이나 코드입니다.')
        return {'id': cur.lastrowid}


@router.delete('/chapters/{chapter_id}')
def delete_chapter(chapter_id: int, actor: Actor = Depends(ready)):
    need_super(actor)
    with db() as conn:
        if conn.execute('SELECT 1 FROM members WHERE chapter_id=?', (chapter_id,)).fetchone():
            raise HTTPException(409, '소속 회원이 있는 지부는 지울 수 없습니다.')
        try:
            conn.execute('DELETE FROM chapters WHERE id=?', (chapter_id,))
        except server.sqlite3.IntegrityError:
            raise HTTPException(409, '이 지부를 대상으로 한 일정이 있습니다. 일정을 먼저 고치거나 삭제해 주십시오.')
    return {'ok': True}


# ---------------------------------------------------------------- receipts

RECEIPT_STATUS = {'pending': '승인 대기', 'approved': '승인', 'rejected': '반려', 'paid': '지급 완료'}


def _receipt_out(r: dict, chapters: dict) -> dict:
    return {'id': r['id'], 'memberId': r['member_id'], 'memberName': r['member_name'], 'chapterId': r['chapter_id'],
            'chapter': chapters.get(r['chapter_id']), 'usedOn': r['used_on'], 'amount': r['amount'], 'vendor': r['vendor'],
            'purpose': r['purpose'], 'memo': r['memo'], 'bank': r['bank'],
            'fileUrl': f"/api/portal/receipt-files/{r['file_id']}" if r['file_id'] else None, 'fileId': r['file_id'],
            'status': r['status'], 'decidedBy': r['decided_by'], 'decidedAt': r['decided_at'],
            'rejectReason': r['reject_reason'], 'paidAt': r['paid_at'], 'createdAt': r['created'], 'updatedAt': r['updated']}


def _can_see_receipt(actor: Actor, r) -> bool:
    # Staff see their chapter's claims (central: all). A member granted the tab sees only their own.
    return actor.is_super or r['member_id'] == actor.id or (
        actor.role in ('chapter', 'central') and actor.scope(r['chapter_id']))


@router.get('/receipts')
def list_receipts(actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    with db() as conn:
        chapters = _chapters(conn)
        rows = [_receipt_out(dict(r), chapters) for r in conn.execute('SELECT * FROM receipts ORDER BY created DESC')
                if _can_see_receipt(actor, r)]
    return {'receipts': rows, 'canDecide': actor.is_super, 'statusLabels': RECEIPT_STATUS}


@router.post('/receipt-files', status_code=201)
def upload_receipt_file(file: UploadFile = File(...), actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    raw = file.file.read(MAX_RECEIPT_FILE + 1)
    if len(raw) > MAX_RECEIPT_FILE:
        raise HTTPException(413, '영수증 사진은 10MB 이하여야 합니다.')
    try:
        data = encode_webp(raw)
    except ValueError:
        raise HTTPException(422, '올바른 JPG·PNG·WebP 사진을 선택해 주십시오.')
    file_id = str(uuid4())
    with db() as conn:
        conn.execute('INSERT INTO receipt_files(id, owner, data, created) VALUES(?,?,?,?)',
                     (file_id, actor.id or 'admin:' + actor.admin, data, time.time()))
        conn.execute('DELETE FROM receipt_files WHERE created<? AND id NOT IN '
                     '(SELECT file_id FROM receipts WHERE file_id IS NOT NULL)', (time.time() - ORPHAN_FILE_SECONDS,))
    return {'id': file_id, 'url': f'/api/portal/receipt-files/{file_id}'}


@router.get('/receipt-files/{file_id}')
def receipt_file(file_id: str, actor: Actor = Depends(ready)):
    with db() as conn:
        row = conn.execute('SELECT owner, data FROM receipt_files WHERE id=?', (file_id,)).fetchone()
        receipt = conn.execute('SELECT * FROM receipts WHERE file_id=?', (file_id,)).fetchone()
    owner = actor.id or 'admin:' + actor.admin
    if not row or not ((receipt and _can_see_receipt(actor, receipt)) or row['owner'] == owner):
        raise HTTPException(404)
    return Response(row['data'], media_type='image/webp', headers={'Cache-Control': 'private, no-store'})


class ReceiptBody(BaseModel):
    model_config = ConfigDict(extra='forbid')
    usedOn: date
    amount: int = Field(ge=1, le=100_000_000)
    vendor: str = Field(min_length=1, max_length=80)
    purpose: str = Field(min_length=1, max_length=120)
    memo: str = Field(default='', max_length=1000)
    bank: str = Field(default='', max_length=120)
    fileId: str | None = Field(default=None, max_length=40)
    updatedAt: int | None = None


def _check_file(conn, actor: Actor, file_id: str | None, receipt_id: str | None):
    if not file_id:
        return
    row = conn.execute('SELECT owner FROM receipt_files WHERE id=?', (file_id,)).fetchone()
    used = conn.execute('SELECT id FROM receipts WHERE file_id=? AND id<>?', (file_id, receipt_id or '')).fetchone()
    if not row or used or row['owner'] != (actor.id or 'admin:' + actor.admin):
        raise HTTPException(422, '영수증 사진을 다시 첨부해 주십시오.')


@router.post('/receipts', status_code=201)
def create_receipt(body: ReceiptBody, actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    need_member(actor)
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        _check_file(conn, actor, body.fileId, None)
        ts = now_ms()
        rid = str(uuid4())
        conn.execute("INSERT INTO receipts(id, member_id, member_name, chapter_id, used_on, amount, vendor, purpose, memo, bank, "
                     "file_id, status, created, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)",
                     (rid, actor.id, actor.name, actor.chapter_id, body.usedOn.isoformat(), body.amount, body.vendor.strip(),
                      body.purpose.strip(), body.memo.strip(), body.bank.strip(), body.fileId, ts, ts))
        return _receipt_out(dict(conn.execute('SELECT * FROM receipts WHERE id=?', (rid,)).fetchone()), _chapters(conn))


def _own_pending(conn, actor: Actor, receipt_id: str, updated: int | None) -> dict:
    row = conn.execute('SELECT * FROM receipts WHERE id=?', (receipt_id,)).fetchone()
    if not row or not _can_see_receipt(actor, row):
        raise HTTPException(404, '청구를 찾을 수 없습니다.')
    if row['member_id'] != actor.id and not actor.is_super:
        raise HTTPException(403, '본인 청구만 고치거나 취소할 수 있습니다.')
    if row['status'] not in ('pending', 'rejected'):
        raise HTTPException(409, '승인된 청구는 고치거나 취소할 수 없습니다.')
    if updated != row['updated']:
        raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
    return dict(row)


@router.put('/receipts/{receipt_id}')
def update_receipt(receipt_id: str, body: ReceiptBody, actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = _own_pending(conn, actor, receipt_id, body.updatedAt)
        if body.fileId != current['file_id']:
            _check_file(conn, actor, body.fileId, receipt_id)
        conn.execute("UPDATE receipts SET used_on=?, amount=?, vendor=?, purpose=?, memo=?, bank=?, file_id=?, "
                     "status='pending', reject_reason='', decided_by='', decided_at=NULL, updated=? WHERE id=?",
                     (body.usedOn.isoformat(), body.amount, body.vendor.strip(), body.purpose.strip(), body.memo.strip(),
                      body.bank.strip(), body.fileId, bump(current['updated']), receipt_id))
        if current['file_id'] and current['file_id'] != body.fileId:
            conn.execute('DELETE FROM receipt_files WHERE id=?', (current['file_id'],))
        return _receipt_out(dict(conn.execute('SELECT * FROM receipts WHERE id=?', (receipt_id,)).fetchone()), _chapters(conn))


@router.delete('/receipts/{receipt_id}')
def delete_receipt(receipt_id: str, updatedAt: int, actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = _own_pending(conn, actor, receipt_id, updatedAt)
        conn.execute('DELETE FROM receipts WHERE id=?', (receipt_id,))
        if current['file_id']:
            conn.execute('DELETE FROM receipt_files WHERE id=?', (current['file_id'],))
    return {'ok': True}


class ReceiptDecision(BaseModel):
    action: Literal['approve', 'reject', 'paid', 'reopen']
    reason: str = Field(default='', max_length=300)
    updatedAt: int


@router.post('/receipts/{receipt_id}/decide')
def decide_receipt(receipt_id: str, body: ReceiptDecision, actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    need_super(actor)
    allowed = {'approve': ('pending', 'rejected'), 'reject': ('pending', 'approved'), 'paid': ('approved',),
               'reopen': ('approved', 'rejected', 'paid')}
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        row = conn.execute('SELECT * FROM receipts WHERE id=?', (receipt_id,)).fetchone()
        if not row:
            raise HTTPException(404, '청구를 찾을 수 없습니다.')
        if body.updatedAt != row['updated']:
            raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
        if row['status'] not in allowed[body.action]:
            raise HTTPException(409, f"'{RECEIPT_STATUS[row['status']]}' 상태에서는 할 수 없는 처리입니다.")
        if body.action == 'reject' and not body.reason.strip():
            raise HTTPException(422, '반려 사유를 작성해 주십시오.')
        ts = bump(row['updated'])
        if body.action == 'approve':
            conn.execute("UPDATE receipts SET status='approved', decided_by=?, decided_at=?, reject_reason='', updated=? WHERE id=?",
                         (actor.name, ts, ts, receipt_id))
        elif body.action == 'reject':
            conn.execute("UPDATE receipts SET status='rejected', decided_by=?, decided_at=?, reject_reason=?, updated=? WHERE id=?",
                         (actor.name, ts, body.reason.strip(), ts, receipt_id))
        elif body.action == 'paid':
            conn.execute("UPDATE receipts SET status='paid', paid_at=?, updated=? WHERE id=?", (ts, ts, receipt_id))
        else:
            conn.execute("UPDATE receipts SET status='pending', decided_by='', decided_at=NULL, paid_at=NULL, "
                         "reject_reason='', updated=? WHERE id=?", (ts, receipt_id))
        return _receipt_out(dict(conn.execute('SELECT * FROM receipts WHERE id=?', (receipt_id,)).fetchone()), _chapters(conn))


@router.get('/receipts.csv')
def export_receipts(actor: Actor = Depends(ready)):
    need(actor, 'receipts')
    with db() as conn:
        chapters = _chapters(conn)
        rows = [r for r in conn.execute('SELECT * FROM receipts ORDER BY used_on, created') if _can_see_receipt(actor, r)]
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(['사용일', '지부', '청구자', '사용처', '행사·용도', '금액', '상태', '처리자', '반려 사유', '메모'])
    for r in rows:
        writer.writerow([r['used_on'], chapters.get(r['chapter_id'], '중앙'), r['member_name'], r['vendor'], r['purpose'],
                         r['amount'], RECEIPT_STATUS[r['status']], r['decided_by'], r['reject_reason'], r['memo']])
    return Response('﻿' + out.getvalue(), media_type='text/csv; charset=utf-8',
                    headers={'Content-Disposition': "attachment; filename*=UTF-8''VODA-receipts.csv"})


# ---------------------------------------------------------------- meetings, agendas, docs (staff posts)

POST_KINDS = {'meetings': 'meetings', 'agendas': 'agendas', 'docs': 'docs'}


class AgendaItem(BaseModel):
    model_config = ConfigDict(extra='forbid')
    title: str = Field(min_length=1, max_length=120)
    proposer: str = Field(default='', max_length=40)
    detail: str = Field(default='', max_length=3000)
    decision: str = Field(default='', max_length=2000)
    owner: str = Field(default='', max_length=40)
    due: str = Field(default='', max_length=20)


class StaffPost(BaseModel):
    model_config = ConfigDict(extra='forbid')
    chapterId: int | None = None
    title: str = Field(min_length=1, max_length=120)
    body: str = Field(default='', max_length=20000)
    startsAt: int | None = None          # meetings
    place: str = Field(default='', max_length=120)
    link: str = Field(default='', max_length=2000)
    meetingDate: str = Field(default='', max_length=20)   # agendas
    items: list[AgendaItem] = Field(default_factory=list, max_length=50)
    updatedAt: int | None = None


def _post_out(conn, actor: Actor, r: dict, chapters: dict) -> dict:
    data = json.loads(r['data'])
    author_name = data.pop('authorName', '')
    out = {**data, 'id': r['id'], 'chapterId': r['chapter_id'], 'chapter': chapters.get(r['chapter_id']),
           'author': author_name, 'mine': r['author'] == _author_key(actor),
           'createdAt': r['created'], 'updatedAt': r['updated']}
    if r['kind'] == 'meetings':
        answers = [dict(a) for a in conn.execute('SELECT s.member_id, s.answer, s.comment, m.name FROM rsvps s '
                                                  'JOIN members m ON m.id=s.member_id WHERE s.post_id=? ORDER BY m.name', (r['id'],))]
        out['rsvps'] = [{'memberId': a['member_id'], 'name': a['name'], 'answer': a['answer'], 'comment': a['comment']} for a in answers]
        mine = next((a for a in answers if a['member_id'] == actor.id), None)
        out['myAnswer'] = mine['answer'] if mine else None
    return out


def _author_key(actor: Actor) -> str:
    return actor.id or 'admin:' + actor.admin


def _post_values(kind: str, body: StaffPost) -> dict:
    title = body.title.strip()
    if not title:
        raise HTTPException(422, '제목을 입력해 주십시오.')
    if kind == 'meetings':
        if not body.startsAt:
            raise HTTPException(422, '회의 일시를 입력해 주십시오.')
        if body.link:
            server.validate_link(body.link, '회의 링크')
        return {'title': title, 'body': body.body.strip(), 'startsAt': body.startsAt, 'place': body.place.strip(),
                'link': body.link.strip()}
    if kind == 'agendas':
        return {'title': title, 'body': body.body.strip(), 'meetingDate': body.meetingDate.strip(),
                'items': [{k: v.strip() for k, v in item.model_dump().items()} for item in body.items]}
    if not body.link.strip() and not body.body.strip():
        raise HTTPException(422, '자료 링크나 설명을 입력해 주십시오.')
    if body.link:
        server.validate_link(body.link, '자료 링크')
    return {'title': title, 'body': body.body.strip(), 'link': body.link.strip()}


def _check_post_chapter(conn, actor: Actor, chapter_id):
    if chapter_id is not None and not conn.execute('SELECT 1 FROM chapters WHERE id=?', (chapter_id,)).fetchone():
        raise HTTPException(422, '없는 지부입니다.')
    if not actor.sees_all_chapters and chapter_id is not None and chapter_id != actor.chapter_id:
        raise HTTPException(403, '내 지부나 운영진 전체 대상으로만 쓸 수 있습니다.')


@router.get('/posts/{kind}')
def list_posts(kind: Literal['meetings', 'agendas', 'docs'], actor: Actor = Depends(ready)):
    need(actor, kind)
    with db() as conn:
        chapters = _chapters(conn)
        order = "json_extract(data, '$.startsAt') DESC" if kind == 'meetings' else 'created DESC'
        rows = [dict(r) for r in conn.execute(f'SELECT * FROM staff_posts WHERE kind=? ORDER BY {order}', (kind,))]
        return {'posts': [_post_out(conn, actor, r, chapters) for r in rows if actor.scope(r['chapter_id'])],
                'canEditAll': actor.is_super}


@router.post('/posts/{kind}', status_code=201)
def create_post(kind: Literal['meetings', 'agendas', 'docs'], body: StaffPost, actor: Actor = Depends(ready)):
    need(actor, kind)
    with db() as conn:
        _check_post_chapter(conn, actor, body.chapterId)
        ts = now_ms()
        pid = str(uuid4())
        values = {**_post_values(kind, body), 'authorName': actor.name}
        conn.execute('INSERT INTO staff_posts(id, kind, chapter_id, data, author, created, updated) VALUES(?,?,?,?,?,?,?)',
                     (pid, kind, body.chapterId, json.dumps(values, ensure_ascii=False), _author_key(actor), ts, ts))
        return _post_out(conn, actor, dict(conn.execute('SELECT * FROM staff_posts WHERE id=?', (pid,)).fetchone()), _chapters(conn))


def _editable_post(conn, actor: Actor, kind: str, post_id: str, updated: int | None) -> dict:
    row = conn.execute('SELECT * FROM staff_posts WHERE id=? AND kind=?', (post_id, kind)).fetchone()
    if not row or not actor.scope(row['chapter_id']):
        raise HTTPException(404, '글을 찾을 수 없습니다.')
    if not (actor.is_super or row['author'] == _author_key(actor) or actor.role == 'central'):
        raise HTTPException(403, '작성자, 중앙 운영진, 대표자만 고칠 수 있습니다.')
    if updated != row['updated']:
        raise HTTPException(409, '다른 곳에서 먼저 수정되었습니다.')
    return dict(row)


@router.put('/posts/{kind}/{post_id}')
def update_post(kind: Literal['meetings', 'agendas', 'docs'], post_id: str, body: StaffPost, actor: Actor = Depends(ready)):
    need(actor, kind)
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        current = _editable_post(conn, actor, kind, post_id, body.updatedAt)
        _check_post_chapter(conn, actor, body.chapterId)
        values = {**_post_values(kind, body), 'authorName': json.loads(current['data']).get('authorName', '')}
        conn.execute('UPDATE staff_posts SET chapter_id=?, data=?, updated=? WHERE id=?',
                     (body.chapterId, json.dumps(values, ensure_ascii=False), bump(current['updated']), post_id))
        return _post_out(conn, actor, dict(conn.execute('SELECT * FROM staff_posts WHERE id=?', (post_id,)).fetchone()), _chapters(conn))


@router.delete('/posts/{kind}/{post_id}')
def delete_post(kind: Literal['meetings', 'agendas', 'docs'], post_id: str, updatedAt: int, actor: Actor = Depends(ready)):
    need(actor, kind)
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        _editable_post(conn, actor, kind, post_id, updatedAt)
        conn.execute('DELETE FROM staff_posts WHERE id=?', (post_id,))
    return {'ok': True}


class Rsvp(BaseModel):
    answer: Literal['yes', 'no', 'maybe']
    comment: str = Field(default='', max_length=200)


@router.put('/posts/meetings/{post_id}/rsvp')
def answer_meeting(post_id: str, body: Rsvp, actor: Actor = Depends(ready)):
    need(actor, 'meetings')
    need_member(actor)
    with db() as conn:
        row = conn.execute("SELECT chapter_id FROM staff_posts WHERE id=? AND kind='meetings'", (post_id,)).fetchone()
        if not row or not actor.scope(row['chapter_id']):
            raise HTTPException(404, '회의를 찾을 수 없습니다.')
        conn.execute('INSERT INTO rsvps(post_id, member_id, answer, comment, updated) VALUES(?,?,?,?,?) '
                     'ON CONFLICT(post_id, member_id) DO UPDATE SET answer=excluded.answer, comment=excluded.comment, '
                     'updated=excluded.updated', (post_id, actor.id, body.answer, body.comment.strip(), now_ms()))
    return {'ok': True}


# ---------------------------------------------------------------- attendance bulk edit and sheet import

class BulkItem(BaseModel):
    memberId: str = Field(min_length=1, max_length=60)
    status: Literal['manual', 'excused', 'absent']


class BulkAttendance(BaseModel):
    eventId: str = Field(min_length=1, max_length=60)
    items: list[BulkItem] = Field(min_length=1, max_length=1000)
    reason: str = Field(default='', max_length=300)


@router.put('/manage/attendance/bulk')
def set_attendance_bulk(body: BulkAttendance, actor: Actor = Depends(ready)):
    """Staff edit many members of one event at once (출석 직접 수정)."""
    need(actor, 'attedit')
    changed = 0
    with db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        e = _scoped_event(conn, actor, body.eventId)
        for item in body.items:
            m = _scoped_member(conn, actor, item.memberId)
            if not applies(e, m['chapter_id']):
                raise HTTPException(422, f"{m['name']} 님의 지부 일정이 아닙니다.")
            before = _att_status(conn, e['id'], m['id'])
            if before == item.status or (item.status == 'manual' and before == 'present'):
                continue
            note = {'manual': '운영진 직접 수정', 'excused': '운영진 사유 인정', 'absent': ''}[item.status]
            _apply_att(conn, e['id'], m['id'], item.status, f'{note} · {actor.name}' if note else '')
            _log_att(conn, e['id'], m['id'], before, item.status, 'staff', actor.name, body.reason.strip())
            changed += 1
    return {'ok': True, 'changed': changed}


SHEET_PRIVATE = ('연락처', '전화', '휴대', 'phone', 'mobile')
MAX_SHEET_FILE = 5 * 1024 * 1024
MAX_SHEET_ROWS, MAX_SHEET_COLS = 2000, 80
XLSX_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
XLSX_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'


def _col_index(ref: str) -> int:
    n = 0
    for ch in ref:
        if not ch.isalpha():
            break
        n = n * 26 + (ord(ch.upper()) - 64)
    return n - 1


def _cell_text(value: str) -> str:
    value = (value or '').strip()
    if re.fullmatch(r'-?\d+\.0+', value):
        value = value.split('.')[0]
    return value


def _xlsx_sheets(raw: bytes) -> dict[str, list[list[str]]]:
    """Read every worksheet of an .xlsx with the standard library only (values, not formulas)."""
    import zipfile
    import xml.etree.ElementTree as ET
    try:
        z = zipfile.ZipFile(io.BytesIO(raw))
        if sum(i.file_size for i in z.infolist()) > 80 * 1024 * 1024:
            raise HTTPException(413, '압축을 푼 파일이 너무 큽니다.')
        shared = []
        if 'xl/sharedStrings.xml' in z.namelist():
            for si in ET.fromstring(z.read('xl/sharedStrings.xml')).iter(f'{{{XLSX_NS}}}si'):
                shared.append(''.join(t.text or '' for t in si.iter(f'{{{XLSX_NS}}}t')))
        rels = {r.get('Id'): r.get('Target') for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))}
        out = {}
        for sheet in ET.fromstring(z.read('xl/workbook.xml')).iter(f'{{{XLSX_NS}}}sheet'):
            target = rels.get(sheet.get(f'{{{XLSX_REL}}}id'), '')
            path = target.lstrip('/') if target.startswith('/') else 'xl/' + target
            if path not in z.namelist():
                continue
            rows = []
            for row in ET.fromstring(z.read(path)).iter(f'{{{XLSX_NS}}}row'):
                cells = {}
                for c in row.iter(f'{{{XLSX_NS}}}c'):
                    col = _col_index(c.get('r', 'A'))
                    if col >= MAX_SHEET_COLS:
                        continue
                    kind, v = c.get('t'), c.find(f'{{{XLSX_NS}}}v')
                    if kind == 's':
                        text = shared[int(v.text)] if v is not None and v.text else ''
                    elif kind == 'inlineStr':
                        text = ''.join(t.text or '' for t in c.iter(f'{{{XLSX_NS}}}t'))
                    else:
                        text = v.text if v is not None and v.text else ''
                    cells[col] = _cell_text(text)
                rows.append([cells.get(i, '') for i in range(max(cells) + 1)] if cells else [])
                if len(rows) > MAX_SHEET_ROWS:
                    break
            out[sheet.get('name') or f'Sheet{len(out) + 1}'] = rows
        return out
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(422, '엑셀 파일을 읽을 수 없습니다. .xlsx 형식인지 확인해 주십시오.')


def _csv_rows(text: str) -> list[list[str]]:
    text = text.lstrip('﻿')
    delim = '\t' if text.count('\t') > text.count(',') else ','
    return [[_cell_text(c) for c in row[:MAX_SHEET_COLS]] for row in csv.reader(io.StringIO(text), delimiter=delim)][:MAX_SHEET_ROWS + 1]


def _decode(raw: bytes) -> str:
    for enc in ('utf-8-sig', 'cp949'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise HTTPException(422, '파일 인코딩을 읽을 수 없습니다. UTF-8 CSV로 저장해 주십시오.')


def _google_csv(url: str) -> bytes:
    """Fetch a link-shared Google Sheet as CSV. Only docs.google.com sheet IDs are accepted."""
    import urllib.request
    m = re.search(r'docs\.google\.com/spreadsheets/d/([A-Za-z0-9_-]{20,})', url)
    if not m:
        raise HTTPException(422, '구글 시트 주소(docs.google.com/spreadsheets/d/...)를 입력해 주십시오.')
    gid = re.search(r'[#?&]gid=(\d+)', url)
    export = f'https://docs.google.com/spreadsheets/d/{m.group(1)}/export?format=csv' + (f'&gid={gid.group(1)}' if gid else '')
    try:
        with urllib.request.urlopen(urllib.request.Request(export, headers={'User-Agent': 'voda-portal'}), timeout=15) as res:
            kind = res.headers.get('Content-Type', '')
            raw = res.read(MAX_SHEET_FILE + 1)
    except Exception:
        raise HTTPException(422, '구글 시트를 가져오지 못했습니다. 공유 설정을 "링크가 있는 모든 사용자"로 바꾸거나, 파일로 내려받아 올려 주십시오.')
    if 'text/csv' not in kind or len(raw) > MAX_SHEET_FILE:
        raise HTTPException(422, '구글 시트를 가져오지 못했습니다. 공유 설정을 "링크가 있는 모든 사용자"로 바꾸거나, 파일로 내려받아 올려 주십시오.')
    return raw


def _sheet_out(rows: list[list[str]], sheets: list[str], sheet: str) -> dict:
    rows = [r for r in rows if any(c.strip() for c in r)]
    if len(rows) < 2:
        raise HTTPException(422, '제목 줄과 회원 줄이 있는 표가 필요합니다.')
    width = min(max(len(r) for r in rows), MAX_SHEET_COLS)
    rows = [(r + [''] * width)[:width] for r in rows]
    headers = [h.strip() or f'{i + 1}열' for i, h in enumerate(rows[0])]
    # Phone columns are dropped here so they never reach the browser or the request log.
    keep = [i for i, h in enumerate(headers) if not any(p in h.lower() for p in SHEET_PRIVATE)]
    return {'headers': [headers[i] for i in keep], 'rows': [[r[i] for i in keep] for r in rows[1:MAX_SHEET_ROWS + 1]],
            'dropped': [headers[i] for i in range(width) if i not in keep], 'sheets': sheets, 'sheet': sheet}


@router.post('/manage/att-import/parse')
async def parse_attendance_sheet(request: Request, actor: Actor = Depends(ready)):
    """Turn an uploaded .xlsx/.csv, a Google Sheet link or pasted cells into a header + rows table."""
    need(actor, 'attimport')
    if request.headers.get('content-type', '').startswith('multipart/'):
        form = await request.form()
        upload, sheet = form.get('file'), str(form.get('sheet') or '')
        if upload is None or not hasattr(upload, 'read'):
            raise HTTPException(422, '파일을 선택해 주십시오.')
        raw = await upload.read()
        if len(raw) > MAX_SHEET_FILE:
            raise HTTPException(413, '파일은 5MB 이하여야 합니다.')
        name = (upload.filename or '').lower()
        if name.endswith('.xlsx') or raw[:2] == b'PK':
            book = _xlsx_sheets(raw)
            if not book:
                raise HTTPException(422, '엑셀 파일에 시트가 없습니다.')
            pick = sheet if sheet in book else next(iter(book))
            return _sheet_out(book[pick], list(book), pick)
        if name.endswith('.xls'):
            raise HTTPException(422, '.xls(예전 형식)는 읽을 수 없습니다. 엑셀에서 .xlsx 또는 CSV로 저장해 주십시오.')
        return _sheet_out(_csv_rows(_decode(raw)), [], '')
    body = await request.json()
    if body.get('url'):
        return _sheet_out(_csv_rows(_decode(_google_csv(str(body['url'])))), [], '')
    text = str(body.get('text') or '')
    if not text.strip():
        raise HTTPException(422, '파일, 구글 시트 주소 또는 붙여넣은 표가 필요합니다.')
    return _sheet_out(_csv_rows(text), [], '')


PRESENT_WORDS = {'1', 'o', '○', '◯', 'v', '✓', 'y', 'yes', 'true', '출', '출석', '참석', '참여'}
EXCUSED_WORDS = {'△', '사', '사유', '공결', '사유인정', '인정', 'e', 'excused'}
ABSENT_WORDS = {'0', 'x', '×', 'n', 'no', 'false', '결', '결석', '불참', '미참여'}


def _sheet_status(value: str, blank_absent: bool) -> str | None:
    v = re.sub(r'\s+', '', value or '').lower()
    if not v:
        return 'absent' if blank_absent else None
    if v in PRESENT_WORDS:
        return 'manual'
    if v in EXCUSED_WORDS:
        return 'excused'
    if v in ABSENT_WORDS:
        return 'absent'
    return 'unknown'


class ImportColumn(BaseModel):
    col: int = Field(ge=0, lt=MAX_SHEET_COLS)
    mode: Literal['seq', 'event', 'create']
    seq: int | None = Field(default=None, ge=1, le=50)       # n-th chapter meeting of each member's chapter
    eventId: str | None = Field(default=None, max_length=60)
    kind: Literal['chapter', 'lecture', 'mt', 'closing', 'run', 'etc'] = 'etc'
    title: str = Field(default='', max_length=60)
    on: date | None = None                                   # date for a new event
    perChapter: bool = False
    required: bool = True


class ImportBody(BaseModel):
    headers: list[str] = Field(max_length=MAX_SHEET_COLS)
    rows: list[list[str]] = Field(min_length=1, max_length=MAX_SHEET_ROWS)
    nameCol: int = Field(ge=0, lt=MAX_SHEET_COLS)
    chapterCol: int | None = Field(default=None, ge=0, lt=MAX_SHEET_COLS)
    schoolCol: int | None = Field(default=None, ge=0, lt=MAX_SHEET_COLS)
    columns: list[ImportColumn] = Field(min_length=1, max_length=MAX_SHEET_COLS)
    blankAbsent: bool = False
    dryRun: bool = True
    source: str = Field(default='', max_length=120)


def _norm(s: str) -> str:
    return re.sub(r'\s+', '', s or '')


def _same_school(stored: str, text: str) -> bool:
    """Loose school match so '고려대' in a sheet matches '고려대학교' in the roster."""
    a, b = _norm(stored), _norm(text)
    return bool(a and b) and (a == b or a.startswith(b) or b.startswith(a))


@router.post('/manage/att-import')
def import_attendance(body: ImportBody, actor: Actor = Depends(ready)):
    """Preview (dryRun) or apply attendance from a sheet. Blank cells change nothing unless blankAbsent."""
    need(actor, 'attimport')
    if any(c.mode == 'create' for c in body.columns) and not actor.can('events'):
        raise HTTPException(403, "새 일정을 만들려면 '일정 관리' 권한이 필요합니다.")
    cell = lambda row, i: row[i].strip() if i is not None and i < len(row) else ''
    with db() as conn:
        if not body.dryRun:
            conn.execute('BEGIN IMMEDIATE')
        chapters = {r['id']: dict(r) for r in conn.execute('SELECT id, name, code FROM chapters')}
        ch_by_text = {}
        for c in chapters.values():
            ch_by_text[_norm(c['name'])] = c['id']
            ch_by_text[c['code'].lower()] = c['id']
            ch_by_text[_norm(c['name']).removesuffix('지부')] = c['id']
        members = [dict(r) for r in conn.execute('SELECT id, name, chapter_id, school FROM members')
                   if actor.sees_all_chapters or r['chapter_id'] == actor.chapter_id]
        by_name = {}
        for m in members:
            by_name.setdefault(_norm(m['name']), []).append(m)
        events = [e for e in _events(conn) if actor.scope(e['chapter_id'])]
        ev_by_id = {e['id']: e for e in events}
        chapter_meetings = {}
        for e in events:
            if e['kind'] == 'chapter':
                for cid in (chapters if e['chapter_id'] is None else [e['chapter_id']]):
                    chapter_meetings.setdefault(cid, []).append(e)

        unmatched, matched = [], []
        for idx, row in enumerate(body.rows):
            name = _norm(cell(row, body.nameCol))
            if not name:
                continue
            ch_text = _norm(cell(row, body.chapterCol)).lower() if body.chapterCol is not None else ''
            ch_id = ch_by_text.get(ch_text, ch_by_text.get(ch_text.removesuffix('지부'))) if ch_text else None
            cands = by_name.get(name, [])
            if ch_text:
                cands = [m for m in cands if m['chapter_id'] == ch_id]
            school = cell(row, body.schoolCol) if body.schoolCol is not None else ''
            same_name = len(cands)
            if same_name > 1 and school:
                # Same name in the same chapter: tell them apart by school when the sheet has one.
                cands = [m for m in cands if _same_school(m.get('school') or '', school)]
            if len(cands) != 1:
                if same_name > 1 and not school:
                    reason = '같은 이름이 여러 명(학교 열을 지정하면 구분됩니다)'
                elif same_name > 1:
                    reason = '같은 이름이 여러 명(학교로도 구분되지 않음)'
                else:
                    reason = '명단에 없음' if not by_name.get(name) else '지부가 다름'
                unmatched.append({'row': idx + 2, 'name': cell(row, body.nameCol), 'chapter': cell(row, body.chapterCol), 'reason': reason})
                continue
            matched.append((row, cands[0]))

        created, planned, missing, unknown = [], {}, {}, []
        summary = {'members': len(matched), 'changes': 0, 'unchanged': 0, 'blank': 0, 'created': 0}
        changes = []

        def target_event(col: ImportColumn, m: dict):
            if col.mode == 'event':
                e = ev_by_id.get(col.eventId or '')
                return e if e and applies(e, m['chapter_id']) else None
            if col.mode == 'seq':
                lst = chapter_meetings.get(m['chapter_id'], [])
                return lst[col.seq - 1] if col.seq and len(lst) >= col.seq else None
            key = (col.col, m['chapter_id'] if col.perChapter else None)
            if key not in planned:
                if not col.on:
                    raise HTTPException(422, f"'{body.headers[col.col] if col.col < len(body.headers) else col.col}' 열의 새 일정 날짜를 입력해 주십시오.")
                cname = chapters.get(m['chapter_id'], {}).get('name', '') if col.perChapter else ''
                title = (col.title or (body.headers[col.col] if col.col < len(body.headers) else '일정')).strip()
                title = f'{cname} {title}'.strip() if cname and not title.startswith(cname) else title
                from datetime import datetime
                from zoneinfo import ZoneInfo
                start = int(datetime(col.on.year, col.on.month, col.on.day, 19, 0, tzinfo=ZoneInfo('Asia/Seoul')).timestamp() * 1000)
                values = {'id': str(uuid4()), 'title': title[:80], 'kind': col.kind, 'required': int(col.required),
                          'chapter_id': key[1], 'starts_at': start, 'ends_at': start + 2 * 3600 * 1000, 'place_name': '',
                          'address': '', 'lat': None, 'lng': None, 'radius_m': 200, 'require_location': 0,
                          'open_before_min': 30, 'close_after_min': 15, 'notice': '출석 파일 반영으로 만든 일정입니다.',
                          'qr_secret': secrets.token_hex(16), 'updated': now_ms()}
                if key[1] is not None and not actor.scope(key[1]) or key[1] is None and not actor.sees_all_chapters:
                    planned[key] = None
                else:
                    if not body.dryRun:
                        conn.execute(f'INSERT INTO events({", ".join(values)}) VALUES({", ".join("?" * len(values))})', list(values.values()))
                    created.append({'title': values['title'], 'date': col.on.isoformat(), 'chapterId': key[1]})
                    planned[key] = values
            return planned[key]

        for col in body.columns:
            header = body.headers[col.col] if col.col < len(body.headers) else f'{col.col + 1}열'
            for row, m in matched:
                want = _sheet_status(cell(row, col.col), body.blankAbsent)
                if want is None:
                    summary['blank'] += 1
                    continue
                if want == 'unknown':
                    if len(unknown) < 50:
                        unknown.append({'column': header, 'name': m['name'], 'value': cell(row, col.col)})
                    continue
                e = target_event(col, m)
                if not e:
                    missing.setdefault(header, set()).add(chapters.get(m['chapter_id'], {}).get('name', '지부 없음'))
                    continue
                before = 'absent' if e['id'] not in ev_by_id and col.mode == 'create' else _att_status(conn, e['id'], m['id'])
                if before == want or (want == 'manual' and before == 'present'):
                    summary['unchanged'] += 1
                    continue
                summary['changes'] += 1
                if len(changes) < 300:
                    changes.append({'member': m['name'], 'chapter': chapters.get(m['chapter_id'], {}).get('name', ''),
                                    'event': e['title'], 'column': header, 'from': before, 'to': want})
                if not body.dryRun:
                    note = '' if want == 'absent' else f'파일 반영 · {actor.name}'
                    _apply_att(conn, e['id'], m['id'], want, note)
                    _log_att(conn, e['id'], m['id'], before, want, 'import', actor.name, body.source.strip() or '출석 파일 반영')
        summary['created'] = len(created)
        return {'dryRun': body.dryRun, 'summary': summary, 'changes': changes, 'unmatched': unmatched,
                'missing': [{'column': k, 'chapters': sorted(v)} for k, v in missing.items()],
                'unknown': unknown, 'created': created}
