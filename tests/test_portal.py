"""Member portal: accounts, roles, tab permissions, attendance and staff work."""
import io
import time

from PIL import Image

import portal
from server import app, db, set_admin
from test_backend import HEADERS, PASSWORD, authenticated, new_client

set_admin('tester', PASSWORD)

# Fictional roster rows (names and numbers are made up for tests).
ROSTER = [
    {'chapter': '서부', 'name': '가나다', 'school': '테스트대', 'phone': '010-1111-2222', 'staff': ''},
    {'chapter': '서부', 'name': '라마바', 'school': '테스트대', 'phone': '010-3333-2222', 'staff': ''},
    {'chapter': '동부', 'name': '사아자', 'school': '테스트대', 'phone': '010-5555-2222', 'staff': '중앙운영진'},
    {'chapter': '동부', 'name': '차카타', 'school': '테스트대', 'phone': '010-7777-4444', 'staff': '지부장'},
    {'chapter': '동부', 'name': '파하가', 'school': '테스트대', 'phone': '010-8888-6666', 'staff': ''},
    {'chapter': '남부', 'name': '연락처없음', 'school': '', 'phone': '', 'staff': ''},
]


def admin_client():
    return authenticated()


def member_login(login_id, password):
    client = new_client()
    response = client.post('/api/portal/login', json={'loginId': login_id, 'password': password}, headers=HEADERS)
    assert response.status_code == 200, response.text
    return client


def setup_account(client, login_id, password='새비밀번호-2026'):
    response = client.post('/api/portal/account/setup', json={'loginId': login_id, 'password': password}, headers=HEADERS)
    assert response.status_code == 200, response.text
    return client


def member_id(name):
    with db() as conn:
        return conn.execute('SELECT id FROM members WHERE name=?', (name,)).fetchone()['id']


def portal_settings(client):
    return client.get('/api/portal/settings').json()


def save_settings(client, data):
    body = {k: data[k] for k in ('presidentId', 'tabs', 'attendance', 'updatedAt')}
    response = client.put('/api/portal/settings', json=body, headers=HEADERS)
    assert response.status_code == 200, response.text
    return response.json()


_imported = {}


def imported():
    if not _imported:
        admin = admin_client()
        response = admin.post('/api/portal/members/import', json={'rows': ROSTER}, headers=HEADERS)
        assert response.status_code == 200, response.text
        _imported.update({r['name']: r for r in response.json()['results']})
    return _imported


def test_import_creates_chapter_code_ids_and_never_stores_phone():
    rows = imported()
    assert rows['가나다']['loginId'] == 'W2222'
    assert rows['라마바']['loginId'] == 'W2222-2'          # same chapter, same last 4 digits
    assert rows['사아자']['loginId'] == 'E2222'            # other chapter: no clash
    assert rows['사아자']['role'] == 'central' and rows['차카타']['role'] == 'chapter'
    assert rows['연락처없음']['status'] == 'error'
    again = admin_client().post('/api/portal/members/import', json={'rows': ROSTER[:1]}, headers=HEADERS).json()
    assert again['summary'] == {'created': 0, 'skipped': 1, 'error': 0}
    with db() as conn:
        dump = '\n'.join(conn.iterdump())
    assert '1111-2222' not in dump and '01011112222' not in dump


def test_import_and_settings_are_admin_or_president_only():
    imported()
    visitor = new_client()
    assert visitor.post('/api/portal/members/import', json={'rows': ROSTER}, headers=HEADERS).status_code == 401
    client = setup_account(member_login('E4444', '4444'), 'chakata')
    assert client.post('/api/portal/members/import', json={'rows': ROSTER}, headers=HEADERS).status_code == 403
    assert client.get('/api/portal/settings').status_code == 403


def test_first_login_requires_new_id_and_password():
    imported()
    client = member_login('w2222', '2222')                  # ID is case-insensitive
    me = client.get('/api/portal/me').json()
    assert me['mustChange'] and me['tabs'] == []
    assert client.get('/api/portal/dashboard').status_code == 403
    bad = client.post('/api/portal/account/setup', json={'loginId': 'w2222', 'password': 'long-enough-1'}, headers=HEADERS)
    assert bad.status_code == 422
    assert client.post('/api/portal/account/setup', json={'loginId': 'ganada', 'password': 'short'}, headers=HEADERS).status_code == 422
    setup_account(client, 'ganada', 'ganada-pass-2026')
    assert client.get('/api/portal/dashboard').status_code == 200
    assert new_client().post('/api/portal/login', json={'loginId': 'W2222', 'password': '2222'}, headers=HEADERS).status_code == 401
    member_login('ganada', 'ganada-pass-2026')
    # Later changes need the current password.
    assert client.post('/api/portal/account/setup', json={'loginId': 'ganada2', 'password': 'another-pass-1',
                                                           'currentPassword': 'wrong'}, headers=HEADERS).status_code == 403


def test_member_login_rate_limit_per_id():
    imported()
    for i in range(10):
        c = new_client()
        assert c.post('/api/portal/login', json={'loginId': 'e6666', 'password': f'wrong{i}'}, headers=HEADERS).status_code == 401
    assert new_client().post('/api/portal/login', json={'loginId': 'e6666', 'password': '6666'}, headers=HEADERS).status_code == 429
    with db() as conn:
        conn.execute("DELETE FROM attempts WHERE address LIKE 'portal-id:%'")


def test_tabs_follow_role_grants_and_switches():
    imported()
    admin = admin_client()
    member = setup_account(member_login('E6666', '6666'), 'pahaga')
    tabs = {t['id'] for t in member.get('/api/portal/me').json()['tabs']}
    assert tabs == {'home', 'schedule', 'attendance', 'late', 'correction'}
    assert member.get('/api/portal/receipts').status_code == 403
    admin_tabs = {t['id'] for t in admin.get('/api/portal/me').json()['tabs']}
    assert admin_tabs == set(portal.TAB_IDS)
    # A grant opens one staff tab to one member.
    detail = admin.get('/api/portal/members').json()['members']
    pahaga = next(m for m in detail if m['name'] == '파하가')
    body = {'name': pahaga['name'], 'chapterId': pahaga['chapterId'], 'school': pahaga['school'], 'memo': '',
            'grants': ['receipts'], 'updatedAt': pahaga['updatedAt']}
    assert admin.put(f"/api/portal/members/{pahaga['id']}", json=body, headers=HEADERS).status_code == 200
    assert 'receipts' in {t['id'] for t in member.get('/api/portal/me').json()['tabs']}
    # Switching the tab off hides it from everyone but the admin/representative.
    data = portal_settings(admin)
    data['tabs']['receipts']['enabled'] = False
    data = save_settings(admin, data)
    assert member.get('/api/portal/receipts').status_code == 403
    data['tabs']['receipts']['enabled'] = True
    data['tabs']['late']['access'] = 'granted'
    save_settings(admin, data)
    assert 'late' not in {t['id'] for t in member.get('/api/portal/me').json()['tabs']}
    data = portal_settings(admin)
    data['tabs']['late']['access'] = 'all'
    save_settings(admin, data)


def test_representative_has_full_power_until_replaced():
    imported()
    admin = admin_client()
    rep = setup_account(member_login('W2222-2', '2222'), 'ramaba')
    assert rep.get('/api/portal/settings').status_code == 403
    data = portal_settings(admin)
    data['presidentId'] = member_id('라마바')
    data = save_settings(admin, data)
    me = rep.get('/api/portal/me').json()
    assert me['isPresident'] and me['isSuper'] and {t['id'] for t in me['tabs']} == set(portal.TAB_IDS)
    data = portal_settings(rep)                          # the representative edits settings too
    data['presidentId'] = member_id('사아자')
    save_settings(rep, data)
    assert rep.get('/api/portal/settings').status_code == 403       # lost power on handover
    assert not rep.get('/api/portal/me').json()['isSuper']
    assert admin.get('/api/portal/settings').status_code == 200      # admin keeps everything
    data = portal_settings(admin)
    data['presidentId'] = None
    save_settings(admin, data)


def _make_event(client, **extra):
    start = int(time.time() * 1000) + 5 * 60000
    body = {'title': '테스트 모임', 'kind': 'chapter', 'chapterId': None, 'startsAt': start, 'endsAt': start + 7200000,
            'requireLocation': True, 'lat': 37.55, 'lng': 126.94, 'radius_m': 200,
            'open_before_min': 30, 'close_after_min': 15, **extra}
    response = client.post('/api/portal/manage/events', json=body, headers=HEADERS)
    assert response.status_code == 201, response.text
    return response.json()


def test_qr_check_in_location_device_and_late_flow():
    imported()
    admin = admin_client()
    event = _make_event(admin)
    qr = admin.get(f"/api/portal/manage/qr/{event['id']}").json()
    with db() as conn:
        login = conn.execute("SELECT login_id FROM members WHERE name='가나다'").fetchone()['login_id']
    assert login == 'ganada'
    member = member_login(login, 'ganada-pass-2026')
    far = {'eventId': event['id'], 'code': qr['code'], 'lat': 37.60, 'lng': 126.94, 'accuracy': 10, 'device': 'dev-1'}
    assert member.post('/api/portal/checkin', json=far, headers=HEADERS).status_code == 409
    assert member.post('/api/portal/checkin', json={**far, 'code': 'bad'}, headers=HEADERS).status_code == 409
    near = {**far, 'lat': 37.5501}
    result = member.post('/api/portal/checkin', json=near, headers=HEADERS)
    assert result.status_code == 200 and not result.json()['already'], result.text
    assert member.post('/api/portal/checkin', json=near, headers=HEADERS).json()['already']
    other = setup_account(member_login('E2222', '2222'), 'saaja')
    assert other.post('/api/portal/checkin', json=near, headers=HEADERS).status_code == 409   # same device
    # Late note -> staff approval counts as attendance.
    assert other.post('/api/portal/late', json={'eventId': event['id'], 'reason': '수업 보강', 'eta': '19:20'}, headers=HEADERS).status_code == 200
    late = admin.get('/api/portal/manage/overview').json()['late']
    note = next(l for l in late if l['eventId'] == event['id'])
    assert admin.post(f"/api/portal/manage/late/{note['id']}", json={'approve': True}, headers=HEADERS).status_code == 200
    mine = other.get('/api/portal/dashboard').json()['events']
    assert next(e for e in mine if e['id'] == event['id'])['attendance']['status'] == 'excused'


def test_chapter_staff_see_only_their_chapter():
    imported()
    admin = admin_client()
    west = admin.get('/api/portal/me').json()['chapters']
    west_id = next(c['id'] for c in west if c['name'] == '서부')
    east_id = next(c['id'] for c in west if c['name'] == '동부')
    west_event = _make_event(admin, chapterId=west_id, title='서부 모임')
    staff = setup_account(member_login('E4444', '4444'), 'chakata') if _fresh('차카타') else member_login('chakata', '새비밀번호-2026')
    overview = staff.get('/api/portal/manage/overview').json()
    assert all(m['chapterId'] == east_id for m in overview['members'])
    assert west_event['id'] not in {e['id'] for e in overview['events']}
    assert staff.get(f"/api/portal/manage/qr/{west_event['id']}").status_code == 404
    body = {'title': '서부 일정', 'kind': 'chapter', 'chapterId': west_id, 'startsAt': 1, 'endsAt': 2, 'requireLocation': False}
    assert staff.post('/api/portal/manage/events', json=body, headers=HEADERS).status_code == 403
    assert staff.post('/api/portal/manage/events', json={**body, 'chapterId': east_id}, headers=HEADERS).status_code == 201


def test_attendance_correction_request_approval_and_history():
    imported()
    admin = admin_client()
    past = int(time.time() * 1000) - 3 * 3600000
    event = _make_event(admin, startsAt=past, endsAt=past + 7200000, requireLocation=False, title='지난 모임')
    future = _make_event(admin, title='다음 모임')
    member = member_login('pahaga', '새비밀번호-2026')
    ask = {'eventId': event['id'], 'to': 'present', 'reason': 'QR 스캔 오류로 출석이 누락되었습니다.'}
    assert member.post('/api/portal/att-changes', json={**ask, 'eventId': future['id']}, headers=HEADERS).status_code == 409
    created = member.post('/api/portal/att-changes', json=ask, headers=HEADERS)
    assert created.status_code == 201, created.text
    assert created.json()['from'] == 'absent' and created.json()['status'] == 'pending'
    assert member.post('/api/portal/att-changes', json=ask, headers=HEADERS).status_code == 409   # one pending at a time
    change_id = created.json()['id']
    # Members cannot decide; staff of the member's chapter can, and a rejection needs a reason.
    assert member.post(f'/api/portal/manage/att-changes/{change_id}', json={'approve': True}, headers=HEADERS).status_code == 403
    staff = member_login('chakata', '새비밀번호-2026')
    assert any(c['id'] == change_id for c in staff.get('/api/portal/manage/overview').json()['changes'])
    assert staff.post(f'/api/portal/manage/att-changes/{change_id}', json={'approve': False}, headers=HEADERS).status_code == 422
    decided = staff.post(f'/api/portal/manage/att-changes/{change_id}', json={'approve': True}, headers=HEADERS)
    assert decided.status_code == 200 and decided.json()['status'] == 'approved', decided.text
    mine = member.get('/api/portal/dashboard').json()
    assert next(e for e in mine['events'] if e['id'] == event['id'])['attendance']['status'] == 'manual'
    assert mine['changes'][0]['status'] == 'approved'
    assert member.post('/api/portal/att-changes', json=ask, headers=HEADERS).status_code == 409   # already present
    # Staff can switch it back to absent with a reason; every change is in the history.
    mid = member_id('파하가')
    body = {'eventId': event['id'], 'memberId': mid, 'status': 'absent', 'reason': '현장 확인 결과 불참'}
    assert staff.put('/api/portal/manage/attendance', json=body, headers=HEADERS).status_code == 200
    log = staff.get('/api/portal/manage/att-log', params={'eventId': event['id'], 'memberId': mid}).json()['log']
    assert [(r['from'], r['to'], r['source']) for r in log] == [('manual', 'absent', 'staff'), ('absent', 'manual', 'correction')]
    assert log[0]['note'] == '현장 확인 결과 불참' and log[0]['actor'] == '차카타'
    assert member.get('/api/portal/manage/att-log', params={'eventId': event['id']}).status_code == 403


def _fresh(name):
    with db() as conn:
        return conn.execute('SELECT must_change FROM members WHERE name=?', (name,)).fetchone()['must_change'] == 1


def test_receipts_flow_privacy_and_approval():
    imported()
    admin = admin_client()
    staff = member_login('chakata', '새비밀번호-2026') if not _fresh('차카타') else setup_account(member_login('E4444', '4444'), 'chakata')
    raw = io.BytesIO()
    Image.new('RGB', (30, 30), 'white').save(raw, format='PNG')
    up = staff.post('/api/portal/receipt-files', files={'file': ('r.png', raw.getvalue(), 'image/png')}, headers=HEADERS)
    assert up.status_code == 201, up.text
    body = {'usedOn': '2026-12-01', 'amount': 32000, 'vendor': '테스트 카페', 'purpose': '지부모임 다과', 'fileId': up.json()['id']}
    created = staff.post('/api/portal/receipts', json=body, headers=HEADERS)
    assert created.status_code == 201, created.text
    receipt = created.json()
    assert new_client().get(receipt['fileUrl']).status_code == 401           # file is never public
    assert staff.get(receipt['fileUrl']).status_code == 200
    plain = member_login('pahaga', '새비밀번호-2026')
    assert plain.get(receipt['fileUrl']).status_code in (403, 404)
    # Only the admin/representative decides.
    decision = {'action': 'approve', 'updatedAt': receipt['updatedAt']}
    assert staff.post(f"/api/portal/receipts/{receipt['id']}/decide", json=decision, headers=HEADERS).status_code == 403
    assert admin.post(f"/api/portal/receipts/{receipt['id']}/decide", json={**decision, 'action': 'reject'}, headers=HEADERS).status_code == 422
    approved = admin.post(f"/api/portal/receipts/{receipt['id']}/decide", json=decision, headers=HEADERS)
    assert approved.status_code == 200 and approved.json()['status'] == 'approved'
    assert staff.delete(f"/api/portal/receipts/{receipt['id']}", params={'updatedAt': approved.json()['updatedAt']}, headers=HEADERS).status_code == 409
    paid = admin.post(f"/api/portal/receipts/{receipt['id']}/decide", json={'action': 'paid', 'updatedAt': approved.json()['updatedAt']}, headers=HEADERS)
    assert paid.json()['status'] == 'paid'
    csv_text = admin.get('/api/portal/receipts.csv').text
    assert '테스트 카페' in csv_text and '지급 완료' in csv_text


def test_staff_posts_scope_and_meeting_rsvp():
    imported()
    admin = admin_client()
    chapters = {c['name']: c['id'] for c in admin.get('/api/portal/me').json()['chapters']}
    staff = member_login('chakata', '새비밀번호-2026') if not _fresh('차카타') else setup_account(member_login('E4444', '4444'), 'chakata')
    west_only = admin.post('/api/portal/posts/agendas', json={'chapterId': chapters['서부'], 'title': '서부 운영 회의',
                                                               'items': [{'title': '예산', 'decision': '보류'}]}, headers=HEADERS)
    assert west_only.status_code == 201, west_only.text
    shared = admin.post('/api/portal/posts/meetings', json={'chapterId': None, 'title': '전체 운영진 회의',
                                                            'startsAt': int(time.time() * 1000) + 86400000,
                                                            'link': 'https://meet.example.org/x'}, headers=HEADERS)
    assert shared.status_code == 201, shared.text
    titles = {p['title'] for p in staff.get('/api/portal/posts/agendas').json()['posts']}
    assert '서부 운영 회의' not in titles
    meeting = next(p for p in staff.get('/api/portal/posts/meetings').json()['posts'] if p['title'] == '전체 운영진 회의')
    assert staff.put(f"/api/portal/posts/meetings/{meeting['id']}/rsvp", json={'answer': 'yes'}, headers=HEADERS).status_code == 200
    again = next(p for p in admin.get('/api/portal/posts/meetings').json()['posts'] if p['id'] == meeting['id'])
    assert again['rsvps'][0]['answer'] == 'yes'
    # Chapter staff may not edit someone else's post.
    edit = {'chapterId': None, 'title': '바꿈', 'startsAt': meeting['startsAt'], 'updatedAt': meeting['updatedAt']}
    assert staff.put(f"/api/portal/posts/meetings/{meeting['id']}", json=edit, headers=HEADERS).status_code == 403
    assert staff.post('/api/portal/posts/docs', json={'chapterId': chapters['서부'], 'title': 'x', 'link': 'https://a.example'},
                      headers=HEADERS).status_code == 403
    assert staff.post('/api/portal/posts/docs', json={'chapterId': None, 'title': 'x', 'link': 'javascript:alert(1)'},
                      headers=HEADERS).status_code == 422


def test_reset_issues_one_time_password():
    imported()
    admin = admin_client()
    mid = member_id('파하가')
    issued = admin.post(f'/api/portal/members/{mid}/reset', headers=HEADERS).json()
    client = member_login(issued['loginId'], issued['password'])
    assert client.get('/api/portal/me').json()['mustChange']
    setup_account(client, 'pahaga-new')


def _xlsx(rows):
    """Minimal .xlsx (shared strings + numbers) built with the standard library."""
    import zipfile
    from xml.sax.saxutils import escape
    strings, cells_xml = [], []
    for r, row in enumerate(rows, start=1):
        cells = []
        for c, value in enumerate(row):
            ref = chr(65 + c) + str(r)
            if isinstance(value, (int, float)):
                cells.append(f'<c r="{ref}"><v>{value}</v></c>')
            elif value != '':
                strings.append(value)
                cells.append(f'<c r="{ref}" t="s"><v>{len(strings) - 1}</v></c>')
        cells_xml.append(f'<row r="{r}">{"".join(cells)}</row>')
    ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('xl/workbook.xml', f'<workbook xmlns="{ns}" xmlns:r="{rel}"><sheets><sheet name="26-2 명단" sheetId="1" r:id="rId1"/></sheets></workbook>')
        z.writestr('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>')
        z.writestr('xl/sharedStrings.xml', f'<sst xmlns="{ns}">' + ''.join(f'<si><t>{escape(t)}</t></si>' for t in strings) + '</sst>')
        z.writestr('xl/worksheets/sheet1.xml', f'<worksheet xmlns="{ns}"><sheetData>{"".join(cells_xml)}</sheetData></worksheet>')
    return buf.getvalue()


def test_attendance_sheet_parse_drops_phone_columns():
    imported()
    admin = admin_client()
    raw = _xlsx([['지부', '이름', '연락처', '1회차 지부모임', '10월 MT'],
                 ['서부', '가나다', '010-0000-0000', 1, ''],
                 ['동부', '파하가', '010-0000-0001', 0, 'O']])
    parsed = admin.post('/api/portal/manage/att-import/parse', files={'file': ('출석.xlsx', raw)}, headers=HEADERS)
    assert parsed.status_code == 200, parsed.text
    data = parsed.json()
    assert data['headers'] == ['지부', '이름', '1회차 지부모임', '10월 MT'] and data['dropped'] == ['연락처']
    assert data['rows'][0] == ['서부', '가나다', '1', ''] and data['sheets'] == ['26-2 명단']
    assert '010' not in parsed.text
    pasted = admin.post('/api/portal/manage/att-import/parse', json={'text': '지부\t이름\t전화번호\n서부\t가나다\t010-1\n'}, headers=HEADERS).json()
    assert pasted['headers'] == ['지부', '이름'] and pasted['rows'] == [['서부', '가나다']]
    bad = admin.post('/api/portal/manage/att-import/parse', json={'url': 'https://example.com/x'}, headers=HEADERS)
    assert bad.status_code == 422
    member = member_login('ganada', 'ganada-pass-2026')
    assert member.post('/api/portal/manage/att-import/parse', json={'text': 'a\tb\n1\t2'}, headers=HEADERS).status_code == 403


def test_attendance_import_preview_apply_and_bulk_edit():
    imported()
    admin = admin_client()
    chapters = admin.get('/api/portal/me').json()['chapters']
    east = next(c['id'] for c in chapters if c['name'] == '동부')
    past = int(time.time() * 1000) - 5 * 86400000
    lecture = _make_event(admin, startsAt=past, endsAt=past + 7200000, requireLocation=False, title='11월 연사 강연', kind='lecture')
    headers = ['지부', '이름', '연사 강연', '1회차 지부모임', '비고']
    rows = [['동부', '파하가', 'O', '1', ''], ['동부', '사아자', '', '사유', ''], ['서부', '없는사람', '1', '1', ''], ['동부', '차카타', '?', '0', '']]
    body = {'headers': headers, 'rows': rows, 'nameCol': 1, 'chapterCol': 0, 'source': '출석.xlsx',
            'columns': [{'col': 2, 'mode': 'event', 'eventId': lecture['id']},
                        {'col': 3, 'mode': 'create', 'kind': 'chapter', 'perChapter': True, 'on': '2026-09-10'}]}
    preview = admin.post('/api/portal/manage/att-import', json=body, headers=HEADERS)
    assert preview.status_code == 200, preview.text
    p = preview.json()
    assert p['dryRun'] and p['summary']['members'] == 3 and p['unmatched'][0]['name'] == '없는사람'
    assert p['unknown'] == [{'column': '연사 강연', 'name': '차카타', 'value': '?'}]
    assert p['summary']['blank'] == 1          # 사아자's blank lecture cell changes nothing
    assert [c['title'] for c in p['created']] == ['동부 1회차 지부모임']
    with db() as conn:
        assert not conn.execute("SELECT 1 FROM events WHERE title='동부 1회차 지부모임'").fetchone()   # preview writes nothing
    applied = admin.post('/api/portal/manage/att-import', json={**body, 'dryRun': False}, headers=HEADERS).json()
    assert applied['summary'] == p['summary']
    with db() as conn:
        ev = conn.execute("SELECT * FROM events WHERE title='동부 1회차 지부모임'").fetchone()
        assert ev['chapter_id'] == east and not ev['require_location']
        status = {r['name']: r['status'] for r in conn.execute(
            'SELECT m.name, a.status FROM attendance a JOIN members m ON m.id=a.member_id WHERE a.event_id=?', (ev['id'],))}
        assert status == {'파하가': 'manual', '사아자': 'excused'}
        log = conn.execute("SELECT * FROM att_log WHERE source='import' AND note='출석.xlsx'").fetchall()
        assert len(log) == 3
    again = admin.post('/api/portal/manage/att-import', json={**body, 'columns': body['columns'][:1]}, headers=HEADERS).json()
    assert again['summary']['changes'] == 0 and again['summary']['unchanged'] == 1
    # Chapter staff edit several members of one event at once; members of another chapter are refused.
    staff = member_login('chakata', '새비밀번호-2026')
    ids = {n: member_id(n) for n in ('파하가', '사아자', '가나다')}
    edit = {'eventId': ev['id'], 'reason': '현장 명단 대조', 'items': [{'memberId': ids['파하가'], 'status': 'absent'},
                                                                      {'memberId': ids['사아자'], 'status': 'manual'}]}
    result = staff.put('/api/portal/manage/attendance/bulk', json=edit, headers=HEADERS)
    assert result.status_code == 200 and result.json()['changed'] == 2, result.text
    outsider = {**edit, 'items': [{'memberId': ids['가나다'], 'status': 'manual'}]}
    assert staff.put('/api/portal/manage/attendance/bulk', json=outsider, headers=HEADERS).status_code == 404
    with db() as conn:
        assert conn.execute('SELECT status FROM attendance WHERE event_id=? AND member_id=?', (ev['id'], ids['사아자'])).fetchone()['status'] == 'manual'
        assert not conn.execute('SELECT 1 FROM attendance WHERE event_id=? AND member_id=?', (ev['id'], ids['파하가'])).fetchone()


def test_portal_page_and_robots():
    client = new_client()
    assert client.get('/portal?s=a&c=b', follow_redirects=False).headers['location'] == '/portal/?s=a&c=b'
    assert client.get('/portal/').status_code == 200
    assert 'Disallow: /portal' in client.get('/robots.txt').text


def test_attendance_import_tells_same_name_members_apart_by_school():
    imported()
    admin = admin_client()
    twins = [{'chapter': '남부', 'name': '동명이', 'school': '가상대학교', 'phone': '010-1212-3434', 'staff': ''},
             {'chapter': '남부', 'name': '동명이', 'school': '나상대학교', 'phone': '010-5656-7878', 'staff': ''}]
    assert admin.post('/api/portal/members/import', json={'rows': twins}, headers=HEADERS).json()['summary']['created'] == 2
    past = int(time.time() * 1000) - 3 * 86400000
    event = _make_event(admin, startsAt=past, endsAt=past + 7200000, requireLocation=False, title='학교 대조 강연', kind='lecture')
    headers = ['지부', '이름', '학교', '학교 대조 강연']
    rows = [['남부', '동명이', '가상대', 'O'], ['남부', '동명이', '없는대학교', 'O']]
    body = {'headers': headers, 'rows': rows, 'nameCol': 1, 'chapterCol': 0,
            'columns': [{'col': 3, 'mode': 'event', 'eventId': event['id']}]}
    no_school = admin.post('/api/portal/manage/att-import', json=body, headers=HEADERS).json()
    assert no_school['summary']['members'] == 0
    assert no_school['unmatched'][0]['reason'] == '같은 이름이 여러 명(학교 열을 지정하면 구분됩니다)'
    applied = admin.post('/api/portal/manage/att-import', json={**body, 'schoolCol': 2, 'dryRun': False}, headers=HEADERS).json()
    assert applied['summary']['members'] == 1 and applied['summary']['changes'] == 1
    assert applied['unmatched'] == [{'row': 3, 'name': '동명이', 'chapter': '남부', 'reason': '같은 이름이 여러 명(학교로도 구분되지 않음)'}]
    with db() as conn:
        got = conn.execute('SELECT m.school FROM attendance a JOIN members m ON m.id=a.member_id WHERE a.event_id=?',
                           (event['id'],)).fetchall()
    assert [r['school'] for r in got] == ['가상대학교']
