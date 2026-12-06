/* VODA member portal: attendance (QR check-in, late notes, completion), staff work and admin settings.
   Talks to /api/portal on the same origin. Every value from the server goes through esc() before it is
   placed in a template string; nothing is inserted unescaped. */
(() => {
'use strict';

/* ============================== basics ============================== */
const KINDS = { chapter: '지부모임', lecture: '연사 강연', mt: 'MT', closing: '종강 총회', run: '대학생런', etc: '기타' };
const ST_LABEL = { present: '출석', excused: '사유 인정', manual: '출석(수동)', absent: '결석', open: '출석 가능', closed: '출석 마감', upcoming: '예정' };
const CELL_TXT = { present: '출', excused: '사', manual: '수', absent: '결' };
const ROLE_LABEL = { member: '회원', chapter: '지부 운영진', central: '중앙 운영진' };
const RECEIPT_ST = { pending: ['승인 대기', 'b-warn'], approved: ['승인', 'b-ok'], rejected: ['반려', 'b-bad'], paid: ['지급 완료', 'b-manual'] };
const LOGO = '/portal/logo-light.webp';
const MASCOT = '/portal/mascot.webp';
const $app = document.getElementById('app');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }
};
const sstore = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch (e) { } },
  del(k) { try { sessionStorage.removeItem(k); } catch (e) { } }
};
const uid = () => (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'x' + Math.random().toString(16).slice(2) + Date.now().toString(16);
let clockOffset = 0;
const now = () => Date.now() + clockOffset;
const MIN = 60e3, HOUR = 3600e3, DAY = 864e5, WEEK = 7 * DAY;

const ICONS = {
  pin: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  cal: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  qr: '<rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><path d="M14 14h2v2h-2zM18 18h2v2h-2zM14 18v2M18 14h2"/>',
  msg: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9.5h8M8 12.5h5"/>',
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  map: '<path d="M9 4l6 2 5-2v14l-5 2-6-2-5 2V6z"/><path d="M9 4v14M15 6v14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  locate: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'
};
const ic = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ''}</svg>`;

/* Korea time formatting */
const FMT = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
function kp(ms) { const o = {}; for (const p of FMT.formatToParts(new Date(ms))) o[p.type] = p.value; if (o.hour === '24') o.hour = '00'; return o; }
const fDate = ms => { const p = kp(ms); return `${+p.month}월 ${+p.day}일 (${p.weekday})`; };
const fMD = ms => { const p = kp(ms); return `${+p.month}/${+p.day}`; };
const fTime = ms => { const p = kp(ms); return `${p.hour}:${p.minute}`; };
const fFull = ms => `${fDate(ms)} ${fTime(ms)}`;
const fRange = e => { const a = e.startsAt, b = e.endsAt; return fTime(a) + '–' + (b - a > 20 * HOUR ? fMD(b) + ' ' : '') + fTime(b); };
const toInput = ms => { const p = kp(ms); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; };
const fromInput = v => v ? Date.parse(v + ':00+09:00') : null;
const won = n => Number(n || 0).toLocaleString('ko-KR') + '원';
const normName = v => String(v || '').replace(/\s/g, '');

/* ============================== attendance rules ============================== */
function timing(e) { const st = e.startsAt; return { st, en: e.endsAt, open: st - e.open_before_min * MIN, close: st + e.close_after_min * MIN }; }
function sState(e, att, t = now()) {
  if (att) return att.status;
  const k = timing(e);
  if (t < k.open) return 'upcoming';
  if (t <= k.close) return 'open';
  if (t < k.en) return 'closed';
  return 'absent';
}
/* Completion: threshold = floor(total × num/den). Optional events (e.g. 대학생런) add to the count only. */
function completion(events, attended, settings, t = now()) {
  const total = +settings.requiredTotal || 11, num = +settings.ratioNum || 2, den = +settings.ratioDen || 3;
  const threshold = Math.floor(total * num / den);
  let aReq = 0, aOpt = 0, resolvedReq = 0, remOpt = 0;
  for (const e of events) {
    const has = attended.has(e.id), ended = e.endsAt <= t;
    if (e.required) { if (has) aReq++; if (has || ended) resolvedReq++; }
    else { if (has) aOpt++; else if (!ended) remOpt++; }
  }
  const attendedN = aReq + aOpt, remReq = Math.max(0, total - resolvedReq);
  const need = Math.max(0, threshold - attendedN), slack = remReq + remOpt - need;
  return { total, threshold, num, den, attended: attendedN, aReq, aOpt, remReq, remOpt, need, slack, done: need === 0, possible: slack >= 0 };
}
function verdict(c) {
  if (c.done) return { tone: 'ok', short: '수료', main: `<b>수료 기준 달성!</b> ${c.attended}회 출석으로 기준 ${c.threshold}회를 충족했습니다.`, sub: '' };
  if (!c.possible) return { tone: 'bad', short: '불가', main: `<b>남은 일정을 모두 출석해도 ${-c.slack}회가 부족합니다.</b>`, sub: '운영진과 협의해 주십시오.' };
  const opt = c.remOpt ? `선택 일정(대학생런 등) ${c.remOpt}회도 출석하면 인정됩니다.` : '';
  if (c.need <= c.remReq) return {
    tone: c.slack === 0 ? 'warn' : 'ok', short: c.slack === 0 ? '위험' : '가능',
    main: `남은 정규 일정 <b>${c.remReq}회 중 ${c.need}회</b> 더 출석하면 수료입니다.`,
    sub: (c.slack === 0 ? '이제 한 번도 빠지면 안 됩니다. ' : '') + opt
  };
  return { tone: 'warn', short: '위험', main: `남은 정규 <b>${c.remReq}회를 모두 출석하고 선택 일정도 ${c.need - c.remReq}회</b> 참석해야 수료할 수 있습니다.`, sub: '' };
}

/* ============================== server ============================== */
async function api(path, opt = {}) {
  const headers = {};
  const init = { method: opt.method || 'GET', credentials: 'same-origin', headers };
  if (init.method !== 'GET') headers['X-Voda-Request'] = '1';
  if (opt.form) init.body = opt.form;
  else if (opt.body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opt.body); }
  let res;
  try { res = await fetch(path, init); }
  catch (e) { throw Object.assign(new Error('서버에 연결할 수 없습니다. 인터넷 연결을 확인해 주십시오.'), { code: 'NET' }); }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    let msg = data && data.detail;
    if (Array.isArray(msg)) msg = '입력값을 확인해 주십시오: ' + msg.map(d => (d.loc || []).slice(1).join('.') || d.msg).join(', ');
    if (typeof msg !== 'string') msg = res.status === 413 ? '파일이 너무 큽니다.' : `요청에 실패했습니다 (${res.status}).`;
    throw Object.assign(new Error(msg), { status: res.status, code: res.status === 401 ? 'AUTH' : '' });
  }
  return data;
}
const P = '/api/portal';

/* ============================== state ============================== */
const S = {
  me: null, tab: 'home', dash: null, adm: null, members: null, receipts: null, posts: {}, settings: null,
  qrSid: null, qr: null, lateSid: null, loginMode: 'member', loginErr: '', pending: null,
  filt: { ch: '', q: '' }, mfilt: { ch: '', q: '' }, rfilt: '', presQ: '', edit: { sid: null, draft: {}, q: '' }, imp: null, impSrc: 'file'
};
function deviceId() { let d = store.get('voda_device'); if (!d) { d = uid(); store.set('voda_device', d); } return d; }
const chapters = () => (S.me && S.me.chapters) || [];
const chName = id => id == null ? '전체' : ((chapters().find(c => c.id === id) || {}).name || '?');
const chOptions = (val, allLabel) => `<option value="">${esc(allLabel)}</option>` + chapters().map(c =>
  `<option value="${c.id}" ${String(val) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
const can = tab => !!(S.me && S.me.tabs.some(t => t.id === tab));
const isMember = () => S.me && S.me.kind === 'member';

/* ============================== common UI ============================== */
function toast(msg, kind = '') {
  const el = document.createElement('div'); el.className = kind; el.textContent = msg;
  const box = document.getElementById('toast'); box.appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 5200 : 3200);
}
function sheet(title, html, opt = {}) {
  closeSheet();
  const w = document.createElement('div'); w.className = 'sheet-wrap'; w.id = 'sheet';
  w.innerHTML = `<div class="sheet ${opt.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="sheet-h"><h3>${esc(title)}</h3>${opt.noClose ? '' : `<button class="x" data-act="close-sheet" aria-label="닫기">${ic('x')}</button>`}</div>
    <div class="sheet-b">${html}</div></div>`;
  if (!opt.noClose) w.addEventListener('click', e => { if (e.target === w) closeSheet(); });
  document.body.appendChild(w);
  const f = w.querySelector('[autofocus]'); if (f) setTimeout(() => f.focus(), 60);
  return w;
}
function closeSheet() { stopCamera(); const w = document.getElementById('sheet'); if (w) w.remove(); }
function ask(msg, ok = '확인', danger = false) {
  return new Promise(res => {
    const w = sheet('확인', `<p>${esc(msg)}</p><div class="acts" style="justify-content:flex-end">
      <button class="btn" data-act="ask-no">취소</button><button class="btn ${danger ? 'navy' : 'pri'}" data-act="ask-yes">${esc(ok)}</button></div>`);
    w.addEventListener('click', e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      if (b.dataset.act === 'ask-yes') { closeSheet(); res(true); }
      else if (b.dataset.act === 'ask-no' || b.dataset.act === 'close-sheet') { closeSheet(); res(false); }
    });
  });
}
function handleErr(e) {
  if (e && e.code === 'AUTH') { S.me = null; closeSheet(); stopTimers(); S.loginErr = '로그인이 만료되었습니다. 다시 로그인해 주십시오.'; renderLogin(); return; }
  toast((e && e.message) || '문제가 발생했습니다.', 'err');
}
async function busy(btn, fn) {
  if (btn) { if (btn.disabled) return; btn.disabled = true; }
  try { return await fn(); } catch (e) { handleErr(e); } finally { if (btn && btn.isConnected) btn.disabled = false; }
}
function download(name, text, mime) {
  try {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (e) { toast('파일을 만들지 못했습니다.', 'err'); }
}
async function copyText(text, msg = '복사했습니다.') {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch (e) { sheet('복사하기', `<p class="small mute">아래 내용을 길게 눌러 복사해 주십시오.</p><textarea readonly style="margin-top:10px;min-height:160px">${esc(text)}</textarea>`); }
}
const kindChip = e => `<span class="chip">${esc(KINDS[e.kind] || e.kind)}</span>${e.required ? '' : '<span class="chip teal">선택</span>'}`;
const mapUrl = e => (e.lat != null && e.lng != null)
  ? `https://map.kakao.com/link/map/${encodeURIComponent(e.placeName || e.title)},${e.lat},${e.lng}`
  : `https://map.naver.com/p/search/${encodeURIComponent(e.address || e.placeName || '')}`;
const gcalTime = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const gcalUrl = e => 'https://calendar.google.com/calendar/render?action=TEMPLATE'
  + '&text=' + encodeURIComponent('[VODA] ' + e.title)
  + '&dates=' + gcalTime(e.startsAt) + '/' + gcalTime(e.endsAt)
  + '&location=' + encodeURIComponent([e.placeName, e.address].filter(Boolean).join(', '))
  + '&details=' + encodeURIComponent((e.notice ? e.notice + '\n\n' : '') + '출석 가능: 시작 ' + e.open_before_min + '분 전 ~ 시작 ' + e.close_after_min + '분 후')
  + '&ctz=Asia/Seoul';
const stateBadge = st => `<span class="chip b-${st}">${ST_LABEL[st] || st}</span>`;
const scopeChip = id => `<span class="chip">${id == null ? '운영진 전체' : esc(chName(id))}</span>`;

/* ============================== calendar (.ics) ============================== */
function icsEsc(s) { return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
function icsFold(line) {
  const enc = new TextEncoder(); let out = '', cur = '', bytes = 0;
  for (const ch of line) { const b = enc.encode(ch).length; if (bytes + b > 73) { out += cur + '\r\n '; cur = ''; bytes = 1; } cur += ch; bytes += b; }
  return out + cur;
}
function buildIcs(events) {
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//VODA//Portal//KO', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:VODA', 'X-WR-TIMEZONE:Asia/Seoul'];
  const stamp = gcalTime(Date.now());
  for (const e of events) {
    const desc = [e.notice, `출석 가능: 시작 ${e.open_before_min}분 전 ~ 시작 ${e.close_after_min}분 후`, e.required ? '' : '선택 일정 (출석하면 인정)'].filter(Boolean).join('\n');
    L.push('BEGIN:VEVENT', 'UID:' + e.id + '@voda-portal', 'DTSTAMP:' + stamp, 'DTSTART:' + gcalTime(e.startsAt), 'DTEND:' + gcalTime(e.endsAt),
      'SUMMARY:' + icsEsc('[VODA] ' + e.title), 'LOCATION:' + icsEsc([e.placeName, e.address].filter(Boolean).join(', ')), 'DESCRIPTION:' + icsEsc(desc),
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEsc('내일 VODA ' + e.title), 'TRIGGER:-P1D', 'END:VALARM',
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEsc('1시간 뒤 VODA ' + e.title), 'TRIGGER:-PT1H', 'END:VALARM', 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.map(icsFold).join('\r\n') + '\r\n';
}

/* ============================== QR ============================== */
function qrSvg(text) {
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  const n = q.getModuleCount(), m = 2; let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + m},${r + m}h1v1h-1z`;
  return `<svg viewBox="0 0 ${n + 2 * m} ${n + 2 * m}" shape-rendering="crispEdges" role="img" aria-label="출석 QR 코드"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#0E1B2E"/></svg>`;
}
const baseUrl = () => location.origin + '/portal/';
const qrLink = (sid, code) => `${baseUrl()}?s=${encodeURIComponent(sid)}&c=${encodeURIComponent(code)}`;

/* In-app scanner: live camera when possible, otherwise a photo. */
let scanStream = null, scanTimer = 0, decP = null;
function loadScript(src) { return new Promise((res, rej) => { const el = document.createElement('script'); el.src = src; el.onload = res; el.onerror = rej; document.head.appendChild(el); }); }
function getDecoder() {
  if (decP) return decP;
  decP = (async () => {
    if ('BarcodeDetector' in window) {
      try {
        const f = await BarcodeDetector.getSupportedFormats();
        if (f.includes('qr_code')) { const bd = new BarcodeDetector({ formats: ['qr_code'] }); return async cv => { try { const r = await bd.detect(cv); return r[0] ? r[0].rawValue : null; } catch (e) { return null; } }; }
      } catch (e) { }
    }
    if (!window.jsQR) await loadScript('https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js').catch(() => loadScript('https://unpkg.com/jsqr@1.4.0/dist/jsQR.js'));
    if (!window.jsQR) throw new Error('QR 판독기를 불러오지 못했습니다. 인터넷 연결을 확인해 주십시오.');
    return async (cv, hard) => { const d = cv.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, cv.width, cv.height); const r = window.jsQR(d.data, d.width, d.height, { inversionAttempts: hard ? 'attemptBoth' : 'dontInvert' }); return r ? r.data : null; };
  })();
  decP.catch(() => { decP = null; });
  return decP;
}
function stopCamera() { clearTimeout(scanTimer); if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; } }
const scanMsg = m => { const el = document.getElementById('scan-msg'); if (el) el.textContent = m; };
function parseScan(text) {
  try { const u = new URL(text); const s = u.searchParams.get('s'), c = u.searchParams.get('c'); if (s && c) return { s, c }; } catch (e) { }
  return null;
}
function onScanned(text) {
  const p = parseScan(text);
  if (!p) { scanMsg('VODA 출석 QR이 아닙니다. 운영진 화면의 QR을 촬영해 주십시오.'); return false; }
  stopCamera(); doCheckIn(p.s, p.c); return true;
}
async function openScanner() {
  sheet('QR 스캔', `<div class="scanbox" id="scanbox"><video id="scan-v" playsinline muted></video><i></i></div>
    <p class="small" id="scan-msg" style="margin-top:10px">카메라를 켜는 중…</p>
    <label class="btn pri block" style="margin-top:12px">${ic('qr')}사진 찍어서 스캔<input type="file" accept="image/*" capture="environment" data-chg="scan-file" style="display:none"></label>
    <p class="help">실시간 카메라가 안 되면 사진으로 찍어도 됩니다. QR이 화면 가운데에 크게 나오게 촬영해 주십시오.</p>`);
  const v = document.getElementById('scan-v');
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no camera api');
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    if (!document.getElementById('scan-v')) return stopCamera();
    v.srcObject = scanStream; await v.play();
    scanMsg('운영진 화면의 QR을 네모 안에 맞춰 주십시오.');
    const dec = await getDecoder();
    const cv = document.createElement('canvas');
    const tick = async () => {
      if (!scanStream) return;
      if (v.readyState >= 2 && v.videoWidth) {
        const k = Math.min(1, 800 / Math.max(v.videoWidth, v.videoHeight));
        cv.width = Math.round(v.videoWidth * k); cv.height = Math.round(v.videoHeight * k);
        cv.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, cv.width, cv.height);
        const t = await dec(cv, false); if (t && onScanned(t)) return;
      }
      scanTimer = setTimeout(tick, 200);
    };
    tick();
  } catch (e) {
    stopCamera();
    const box = document.getElementById('scanbox'); if (box) box.classList.add('hide');
    scanMsg('실시간 카메라를 쓸 수 없습니다 (권한 거부 등). 아래 "사진 찍어서 스캔"을 눌러 주십시오.');
  }
}
async function scanPhoto(file) {
  if (!file) return;
  scanMsg('사진에서 QR을 찾는 중…');
  try {
    const dec = await getDecoder();
    const url = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const cv = document.createElement('canvas');
    for (const max of [1200, 800, 1800, 500]) {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
      cv.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, cv.width, cv.height);
      const t = await dec(cv, true);
      if (t) { URL.revokeObjectURL(url); onScanned(t); return; }
    }
    URL.revokeObjectURL(url);
    scanMsg('사진에서 QR을 찾지 못했습니다. QR이 가운데에 크게, 흔들리지 않게 다시 촬영해 주십시오.');
  } catch (e) { scanMsg(e.message || '사진을 읽지 못했습니다.'); }
}

/* ============================== sign in ============================== */
function renderLogin() {
  stopTimers();
  const m = S.loginMode === 'member';
  $app.innerHTML = `<div class="login">
  <div class="band"><div class="wrap narrow">
    <div><a href="/" aria-label="VODA 홈페이지로"><img class="lg" src="${LOGO}" alt="VODA" width="103" height="30"></a><h1>멤버 포털</h1><p style="color:rgba(255,255,255,.78);margin-top:6px">출석체크, 일정, 운영 업무를 한곳에서.</p></div>
    <div class="badge" aria-hidden="true"><img src="${MASCOT}" alt="" width="179" height="240"></div>
  </div></div>
  <div class="wrap narrow" style="padding-bottom:40px"><div class="card">
    ${S.pending && m ? `<div class="pending">${ic('qr')}<span>QR을 스캔했습니다. 로그인하면 바로 출석 처리됩니다.</span></div>` : ''}
    <div class="seg" role="group" aria-label="로그인 종류">
      <button type="button" data-act="login-mode" data-v="member" aria-pressed="${m}">회원</button>
      <button type="button" data-act="login-mode" data-v="admin" aria-pressed="${!m}">관리자</button>
    </div>
    <form data-form="login" novalidate>
      <label class="f"><span>아이디</span><input name="user" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus ${m ? 'placeholder="처음이라면 지부 코드 + 전화번호 뒷자리 (예: W1234)"' : ''}></label>
      <label class="f"><span>비밀번호</span><input name="pw" type="password" autocomplete="current-password" required></label>
      ${S.loginErr ? `<p class="errmsg" role="alert">${esc(S.loginErr)}</p>` : ''}
      <button class="btn pri block" type="submit">로그인</button>
    </form>
  </div>
  <p class="small mute" style="text-align:center;margin-top:16px">${m ? '처음 로그인하면 아이디와 비밀번호를 새로 정합니다.<br>지부 코드: 동부 E · 서부 W · 남부 S · 북부 N · 중부 C' : '관리자 계정은 서버에서 manage.py로 생성합니다.'}</p>
  <p class="small" style="text-align:center;margin-top:10px"><a href="/">VODA 홈페이지로 돌아가기</a></p>
  </div></div>`;
}
async function doLogin(user, pw) {
  S.loginErr = '';
  try {
    if (S.loginMode === 'member') await api(P + '/login', { method: 'POST', body: { loginId: user, password: pw } });
    else { await api(P + '/logout', { method: 'POST' }); await api('/api/auth/login', { method: 'POST', body: { username: user, password: pw } }); }
  } catch (e) { S.loginErr = e.message; renderLogin(); return; }
  await boot();
}
async function logout() {
  try { await api(P + '/logout', { method: 'POST' }); } catch (e) { }
  S.me = null; S.dash = S.adm = S.members = S.receipts = S.settings = null; S.posts = {}; S.qrSid = null;
  closeSheet(); stopTimers(); S.loginErr = ''; renderLogin();
}
function renderSetup() {
  stopTimers();
  const m = S.me.member;
  $app.innerHTML = `<div class="login"><div class="band"><div class="wrap narrow"><div>
    <img class="lg" src="${LOGO}" alt="VODA" width="103" height="30"><h1>계정 설정</h1>
    <p style="color:rgba(255,255,255,.78);margin-top:6px">${esc(m.name)} 님, 처음 받은 아이디(${esc(m.loginId.toUpperCase())})와 비밀번호를 새로 정해 주십시오.</p></div></div></div>
  <div class="wrap narrow" style="padding-bottom:40px"><form class="card" data-form="setup" novalidate>
    <label class="f"><span>새 아이디</span><input name="loginId" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus><p class="help">영문 소문자·숫자·._- 4~30자</p></label>
    <label class="f"><span>새 비밀번호</span><input name="pw" type="password" autocomplete="new-password" required><p class="help">8자 이상, 아이디와 다르게</p></label>
    <label class="f"><span>새 비밀번호 확인</span><input name="pw2" type="password" autocomplete="new-password" required></label>
    <button class="btn pri block" type="submit">저장하고 시작하기</button>
    <button class="btn ghost block" type="button" data-act="logout" style="margin-top:8px">로그아웃</button>
  </form></div></div>`;
}
function accountSheet() {
  const m = S.me.member;
  sheet('내 계정', `<dl class="kv" style="margin-bottom:16px"><dt>이름</dt><dd>${esc(m.name)}</dd><dt>지부</dt><dd>${esc(m.chapter || '없음')}</dd>
    <dt>역할</dt><dd>${esc(roleText())}</dd><dt>아이디</dt><dd>${esc(m.loginId)}</dd></dl>
    <form data-form="account" novalidate>
      <label class="f"><span>아이디</span><input name="loginId" value="${esc(m.loginId)}" autocapitalize="off" spellcheck="false" required></label>
      <label class="f"><span>새 비밀번호</span><input name="pw" type="password" autocomplete="new-password" required></label>
      <label class="f"><span>현재 비밀번호</span><input name="cur" type="password" autocomplete="current-password" required></label>
      <button class="btn pri block" type="submit">변경</button></form>`);
}
function roleText() {
  const me = S.me;
  if (me.isAdmin) return '관리자';
  const parts = [];
  if (me.isPresident) parts.push('대표자');
  if (me.member.title) parts.push(me.member.title); else parts.push(ROLE_LABEL[me.member.role]);
  return parts.join(' · ');
}

/* ============================== shell ============================== */
function allTabs() {
  // The admin account has no personal attendance, so member-only views are left out for it.
  const personal = ['home', 'schedule', 'attendance', 'late', 'correction'];
  const tabs = S.me.tabs.filter(t => isMember() || !personal.includes(t.id));
  if (S.me.isSuper) tabs.push({ id: 'settings', label: '포털 설정' });
  return tabs;
}
/* Menu tree: 대분류 (section) > 중분류 (group) > 소분류 (tab). Tabs stay the permission unit;
   the tree only arranges what the server says this person may open. */
const MENU = [
  { id: 'my', label: '내 활동', groups: [{ label: '홈', tabs: ['home'] }, { label: '일정', tabs: ['schedule'] }, { label: '출결', tabs: ['attendance', 'late', 'correction'] }] },
  { id: 'att', label: '출결 관리', groups: [{ label: '현장 출석', tabs: ['checkin'] }, { label: '출결 기록', tabs: ['board', 'attedit', 'attimport'] }, { label: '요청 처리', tabs: ['latemgmt', 'corrmgmt'] }, { label: '일정', tabs: ['events'] }] },
  { id: 'ops', label: '운영 업무', groups: [{ label: '회의', tabs: ['meetings', 'agendas'] }, { label: '재정', tabs: ['receipts'] }, { label: '자료', tabs: ['docs'] }] },
  { id: 'admin', label: '포털 관리', groups: [{ label: '회원', tabs: ['members'] }, { label: '설정', tabs: ['settings'] }] },
];
function menuTree() {
  const tabs = allTabs(), byId = new Map(tabs.map(t => [t.id, t])), placed = new Set();
  const tree = MENU.map(sec => ({ ...sec, groups: sec.groups.map(g => {
    const items = g.tabs.filter(id => byId.has(id)).map(id => { placed.add(id); return byId.get(id); });
    return { label: g.label, items };
  }).filter(g => g.items.length) })).filter(sec => sec.groups.length);
  const rest = tabs.filter(t => !placed.has(t.id));
  if (rest.length) tree.push({ id: 'etc', label: '기타', groups: [{ label: '기타', items: rest }] });
  return tree;
}
function menuPath(tree, tab) {
  for (const sec of tree) for (const g of sec.groups) { const it = g.items.find(t => t.id === tab); if (it) return { sec, g, it }; }
  return null;
}
function tabBadges() {
  const n = {};
  if (S.adm) {
    n.latemgmt = S.adm.late.filter(l => l.status === 'pending').length;
    n.corrmgmt = (S.adm.changes || []).filter(c => c.status === 'pending').length;
  }
  if (S.receipts && S.me.isSuper) n.receipts = S.receipts.receipts.filter(r => r.status === 'pending').length;
  return n;
}
function megaMenu(tree, focusSec) {
  const cur = menuPath(tree, S.tab), active = tree.find(x => x.id === focusSec) || (cur && cur.sec) || tree[0], badges = tabBadges();
  const b = id => badges[id] ? `<span class="badge-n">${badges[id]}</span>` : '';
  return `<div class="mega" id="mega" role="dialog" aria-modal="true" aria-label="전체 메뉴">
    <div class="mega-in">
      <div class="mega-side"><div class="mega-head"><img src="${LOGO}" alt="VODA" width="82" height="24"><button class="btn sm onband" data-act="menu-close" aria-label="메뉴 닫기">${ic('x')}</button></div>
        <ul class="mega-secs" role="tablist" aria-orientation="vertical">${tree.map(sec => `<li><button role="tab" data-act="menu-sec" data-v="${sec.id}" aria-selected="${sec === active}">${esc(sec.label)}${sec.groups.some(g => g.items.some(t => badges[t.id])) ? '<i class="mega-dot" aria-hidden="true"></i>' : ''}</button></li>`).join('')}</ul></div>
      <div class="mega-cols" role="tabpanel" aria-label="${esc(active.label)}">${active.groups.map(g => `<section class="mega-col"><h3>${esc(g.label)}</h3>
        <ul>${g.items.map(t => `<li><button data-act="tab" data-v="${t.id}" ${S.tab === t.id ? 'aria-current="page"' : ''}>${esc(t.label)}${b(t.id)}</button></li>`).join('')}</ul></section>`).join('')}</div>
    </div></div>`;
}
function openMenu(secId) {
  const old = document.getElementById('mega'); if (old) old.remove();
  document.body.insertAdjacentHTML('beforeend', megaMenu(menuTree(), secId));
  document.body.classList.add('no-scroll');
  const btn = document.querySelector('#mega [aria-selected=true]'); if (btn) btn.focus();
}
function closeMenu(restore = true) {
  const m = document.getElementById('mega'); if (!m) return;
  m.remove(); document.body.classList.remove('no-scroll');
  if (restore) { const b = document.querySelector('[data-act=menu-open]'); if (b) b.focus(); }
}
const VIEWS = {
  home: () => needDash(partHome), schedule: () => needDash(partSched), attendance: () => needDash(partAtt), late: () => needDash(partLate),
  correction: () => needDash(partCorrection),
  checkin: () => needAdm(admQrList), board: () => needAdm(admBoard), latemgmt: () => needAdm(admLate), corrmgmt: () => needAdm(admCorr), attedit: () => needAdm(admEdit), attimport: () => needAdm(admImport), events: () => needAdm(admSess),
  members: viewMembers, receipts: viewReceipts, meetings: () => viewPosts('meetings'), agendas: () => viewPosts('agendas'),
  docs: () => viewPosts('docs'), settings: viewSettings
};
function needDash(fn) {
  if (!isMember()) return `<div class="card empty">관리자 계정에는 개인 출결이 없습니다. 위 메뉴에서 운영 기능을 사용하십시오.</div>`;
  return S.dash ? fn() : '<div class="spin" role="status"></div>';
}
function needAdm(fn) { return S.adm ? fn() : '<div class="spin" role="status"></div>'; }
function render() {
  if (!S.me) return renderLogin();
  if (S.qrSid) return renderQr();
  const tabs = allTabs();
  if (!tabs.some(t => t.id === S.tab)) S.tab = tabs[0] ? tabs[0].id : 'home';
  const tree = menuTree(), path = menuPath(tree, S.tab), badges = tabBadges();
  const badge = id => badges[id] ? `<span class="badge-n">${badges[id]}</span>` : '';
  const secBadge = sec => sec.groups.some(g => g.items.some(t => badges[t.id])) ? '<i class="mega-dot" aria-hidden="true"></i>' : '';
  const subItems = path ? path.sec.groups.map(g => (g.items.length > 1 || g.label !== g.items[0].label ? `<span class="sub-g" aria-hidden="true">${esc(g.label)}</span>` : '') +
    g.items.map(t => `<button data-act="tab" data-v="${t.id}" ${S.tab === t.id ? 'aria-current="page"' : ''}>${esc(t.label)}${badge(t.id)}</button>`).join('')).join('<i class="sub-sep" aria-hidden="true"></i>') : '';
  const gw = document.querySelector('.gwrap'); const keep = gw ? [gw.scrollLeft, gw.scrollTop] : null;
  const strip = document.querySelector('.subnav-in'); const keepStrip = strip ? strip.scrollLeft : 0;
  $app.innerHTML = `<div class="band"><div class="wrap">
    <div class="top"><a href="/" aria-label="VODA 홈페이지로"><img class="logo" src="${LOGO}" alt="VODA" width="82" height="24"></a>
      <span class="chip onband">${esc(roleText())}</span>
      <div class="who"><span class="hide-sm">${esc(S.me.name)}${S.me.member && S.me.member.chapter ? ' · ' + esc(S.me.member.chapter) : ''}</span>
      ${isMember() ? `<button class="btn sm onband" data-act="account" aria-label="내 계정">${ic('user')}</button>` : ''}
      <button class="btn sm onband" data-act="refresh" aria-label="새로고침">${ic('refresh')}</button>
      <button class="btn sm onband" data-act="logout" aria-label="로그아웃">${ic('logout')}</button></div></div>
    <nav class="atabs secs" aria-label="포털 대분류 메뉴"><button class="menu-all" data-act="menu-open" aria-haspopup="dialog" aria-label="전체 메뉴 열기">${ic('menu')}<span>전체 메뉴</span></button>
      ${tree.map(sec => `<button data-act="sec" data-v="${sec.id}" ${path && path.sec === sec ? 'aria-current="true"' : ''}>${esc(sec.label)}${secBadge(sec)}</button>`).join('')}</nav>
    ${S.tab === 'home' && isMember() && S.dash ? partHero() : ''}
  </div></div>
  ${subItems ? `<nav class="subnav" aria-label="${esc(path.sec.label)} 메뉴"><div class="wrap"><div class="subnav-in">${subItems}</div></div></nav>` : ''}
  <main class="wrap">${path ? `<div class="crumb"><p><span>${esc(path.sec.label)}</span><span aria-hidden="true">›</span><span>${esc(path.g.label)}</span></p><h1>${esc(path.it.label)}</h1></div>` : ''}${VIEWS[S.tab]()}</main>`;
  if (keep) { const g = document.querySelector('.gwrap'); if (g) { g.scrollLeft = keep[0]; g.scrollTop = keep[1]; } }
  const ns = document.querySelector('.subnav-in'); if (ns) { ns.scrollLeft = keepStrip; const cur = ns.querySelector('[aria-current]'); if (cur && !keepStrip) cur.scrollIntoView({ block: 'nearest', inline: 'center' }); }
  startTimers();
}
async function loadTab(tab, silent) {
  try {
    if (['home', 'schedule', 'attendance', 'late', 'correction'].includes(tab) && isMember()) {
      const d = await api(P + '/dashboard'); clockOffset = d.now - Date.now(); S.dash = d;
    } else if (['checkin', 'board', 'latemgmt', 'corrmgmt', 'attedit', 'attimport', 'events'].includes(tab)) {
      const d = await api(P + '/manage/overview'); clockOffset = d.now - Date.now(); S.adm = indexAdm(d);
    } else if (tab === 'members') S.members = await api(P + '/members');
    else if (tab === 'receipts') S.receipts = await api(P + '/receipts');
    else if (['meetings', 'agendas', 'docs'].includes(tab)) S.posts[tab] = await api(P + '/posts/' + tab);
    else if (tab === 'settings') {
      S.settings = await api(P + '/settings');
      if (can('members')) S.members = await api(P + '/members');
    }
    if (S.tab === tab && !S.qrSid) render();
  } catch (e) { if (!silent || e.code === 'AUTH') handleErr(e); }
}
function indexAdm(d) {
  d.att = new Map(d.attendance.map(x => [x.eventId + '|' + x.memberId, x]));
  d.mById = new Map(d.members.map(m => [m.id, m]));
  d.eById = new Map(d.events.map(e => [e.id, e]));
  return d;
}
async function boot() {
  try {
    const me = await api(P + '/me');
    S.me = me; clockOffset = me.now - Date.now();
  } catch (e) {
    S.me = null;
    if (e.code !== 'AUTH') S.loginErr = e.message;
    return renderLogin();
  }
  if (S.me.mustChange) return renderSetup();
  const saved = sstore.get('voda_portal_tab');
  S.tab = allTabs().some(t => t.id === saved) ? saved : (allTabs()[0] || { id: 'home' }).id;
  render();
  await loadTab(S.tab);
  processPending();
}

/* ============================== member views ============================== */
const myAttSet = () => new Set(S.dash.events.filter(e => e.attendance).map(e => e.id));
function partHero() {
  const d = S.dash, c = completion(d.events, myAttSet(), d.settings), v = verdict(c);
  let stamps = '';
  for (let i = 1; i <= c.total; i++) {
    const on = i <= c.attended, goal = i === c.threshold;
    stamps += `<div class="stamp ${on ? 'on' : ''} ${goal ? 'goal' : ''}" title="${i}회${goal ? ' · 수료 기준' : ''}">${on ? ic('check') : i}</div>`;
  }
  return `<section class="hero" aria-label="수료 현황"><div class="narrow" style="margin-left:0">
    <div class="lead"><span class="big num">${c.attended}<small>회 출석</small></span>
    <span class="of">수료 기준 ${c.threshold}회 · 정규 ${c.total}회의 ${c.num}/${c.den}, 소수점 버림</span></div>
    <div class="stamps">${stamps}</div>
    <div class="legend"><span><i style="background:var(--teal)"></i>출석</span><span><i style="border:2px solid #fff"></i>수료 기준 칸</span>${c.aOpt ? `<span>선택 일정 출석 ${c.aOpt}회 포함</span>` : ''}</div>
    <div class="verdict ${v.tone}"><p>${v.main}</p>${v.sub ? `<p>${esc(v.sub)}</p>` : ''}</div></div>
  </section>`;
}
function partHome() {
  const d = S.dash, t = now();
  const live = d.events.filter(e => { const st = sState(e, e.attendance, t); const k = timing(e); return st === 'open' || st === 'closed' || (e.attendance && t >= k.open && t < k.en); });
  const next = d.events.find(e => e.endsAt > t && !live.includes(e));
  let html = '<div class="narrow" style="margin-left:0">';
  for (const e of live) {
    const st = sState(e, e.attendance, t), k = timing(e);
    html += `<section class="sect"><div class="card now-card">
      <h3>${st === 'open' ? '<span class="dot"></span>지금 출석할 수 있습니다' : e.attendance ? ic('check') + ' 출석 완료' : ic('alert') + ' 출석 시간이 지났습니다'}</h3>
      <p style="margin-top:6px"><b>${esc(e.title)}</b> · <span class="nw">${fTime(k.st)} 시작</span> · <span class="nw">${fTime(k.close)} 출석 마감</span></p>
      ${e.attendance ? `<p class="mute small" style="margin-top:4px">${ST_LABEL[e.attendance.status]} · ${fTime(e.attendance.checkedAt)}</p>`
        : st === 'open' ? `<p class="small" style="margin-top:8px">현장 화면의 QR 코드를 <b>휴대폰 카메라</b>로 스캔하십시오. 위치 권한을 허용해야 출석 처리됩니다.</p>
          <div class="acts"><button class="btn pri" data-act="scan">${ic('qr')}앱에서 QR 스캔</button></div>`
        : `<p class="small" style="margin-top:8px">${e.late ? '지각 사유: ' + ({ pending: '확인 대기 중', approved: '승인됨', rejected: '반려됨' })[e.late.status] : '늦었다면 지각 사유를 남겨 주십시오. 운영진이 확인하면 출석으로 처리됩니다.'}</p>
          ${e.late ? '' : `<div class="acts"><button class="btn" data-act="go-late" data-s="${esc(e.id)}">${ic('msg')}지각 사유 남기기</button></div>`}`}
    </div></section>`;
  }
  if (!live.some(e => sState(e, e.attendance, t) === 'open')) html += `<section class="sect"><button class="btn block" data-act="scan">${ic('qr')}QR 스캔해서 출석</button></section>`;
  if (next) html += `<section class="sect"><h2>다음 모임</h2>${eventCard(next, true)}</section>`;
  else if (!live.length) html += `<section class="sect"><div class="card empty">등록된 다음 일정이 없습니다.</div></section>`;
  return html + '</div>';
}
function eventCard(e, withLate) {
  const st = e.startsAt, p = kp(st);
  return `<article class="card ev"><div class="date-blk"><div class="m">${+p.month}월</div><div class="d">${+p.day}</div><div class="w">${p.weekday}요일</div></div>
    <div><div class="row" style="gap:6px"><h3>${esc(e.title)}</h3>${kindChip(e)}</div>
      <p class="meta">${ic('clock')}<span>${fDate(st)} ${fRange(e)}<br><span class="small">출석: ${fTime(st - e.open_before_min * MIN)} ~ ${fTime(st + e.close_after_min * MIN)}</span></span></p>
      ${e.placeName || e.address ? `<p class="meta">${ic('pin')}<span>${esc(e.placeName || '')}${e.address ? `<br><span class="small">${esc(e.address)}</span>` : ''}</span></p>` : ''}
      ${e.notice ? `<p class="notice preline">${esc(e.notice)}</p>` : ''}
      <div class="acts">${e.placeName || e.address || e.lat != null ? `<a class="btn sm" href="${esc(mapUrl(e))}" target="_blank" rel="noopener">${ic('map')}지도</a>` : ''}
        <a class="btn sm" href="${esc(gcalUrl(e))}" target="_blank" rel="noopener">${ic('cal')}구글 캘린더</a>
        ${withLate && !e.attendance ? `<button class="btn sm" data-act="go-late" data-s="${esc(e.id)}">${ic('msg')}늦을 것 같습니다</button>` : ''}</div>
    </div></article>`;
}
function partSched() {
  const d = S.dash, t = now();
  const up = d.events.filter(e => e.endsAt > t), past = d.events.filter(e => e.endsAt <= t).reverse();
  return `<div class="narrow" style="margin-left:0"><section class="sect"><div class="card"><h3>내 캘린더에 전체 일정 넣기</h3>
      <p class="small mute" style="margin-top:6px">파일을 열면 휴대폰·구글·아웃룩 캘린더에 VODA 일정이 한 번에 들어갑니다. 모임 <b>하루 전</b>과 <b>1시간 전</b>에 알림이 옵니다. 일정이 바뀌면 다시 받아 주십시오.</p>
      <div class="acts"><button class="btn pri" data-act="ics">${ic('download')}전체 일정 받기 (.ics)</button></div></div></section>
    <section class="sect"><h2>다가오는 일정 ${up.length}</h2>${up.length ? `<div class="stack-y">${up.map(e => eventCard(e, true)).join('')}</div>` : '<div class="card empty">다가오는 일정이 없습니다.</div>'}</section>
    ${past.length ? `<details class="more"><summary>지난 일정 ${past.length}개</summary><div class="stack-y">${past.map(e => eventCard(e, false)).join('')}</div></details>` : ''}</div>`;
}
function partAtt() {
  const d = S.dash, t = now(), c = completion(d.events, myAttSet(), d.settings);
  const cnt = { present: 0, excused: 0, manual: 0, absent: 0 };
  const rows = d.events.map(e => {
    const st = sState(e, e.attendance, t); if (cnt[st] != null) cnt[st]++;
    const k = timing(e);
    return `<div class="li"><div class="d num">${fMD(k.st)}<small>${kp(k.st).weekday}요일</small></div>
      <div><div class="t">${esc(e.title)}</div><div class="s">${esc(KINDS[e.kind])}${e.required ? '' : ' · 선택'} · ${fTime(k.st)}</div></div>
      <div class="r">${stateBadge(st)}${e.attendance ? `<div class="s num">${fTime(e.attendance.checkedAt)}${e.attendance.status === 'present' ? ' 체크' : ''}</div>` : ''}${corrOk(e, t) && can('correction') ? `<div class="s"><button class="btn sm ghost" data-act="go-corr" data-s="${esc(e.id)}">정정 신청</button></div>` : ''}</div></div>`;
  }).join('');
  return `<div class="narrow" style="margin-left:0"><section class="sect"><div class="stats">
      <div class="stat"><div class="n num">${c.attended}<span class="small mute"> / ${c.threshold}</span></div><div class="l">출석 / 수료 기준</div></div>
      <div class="stat"><div class="n num">${cnt.present + cnt.manual}</div><div class="l">출석</div></div>
      <div class="stat"><div class="n num">${cnt.excused}</div><div class="l">사유 인정</div></div>
      <div class="stat"><div class="n num">${cnt.absent}</div><div class="l">결석</div></div></div>
    <div class="verdict ${verdict(c).tone}" style="background:var(--navy);color:#fff;margin:0 0 14px"><p>${verdict(c).main}</p></div>
    <div class="list">${rows || '<div class="empty">아직 일정이 없습니다.</div>'}</div>
    <p class="small mute" style="margin-top:10px">출석 시간은 QR로 체크한 시각입니다. 사유 인정은 지각 사유가 승인된 경우입니다. 출결이 실제와 다르면 "정정 신청"으로 운영진에게 변경을 요청하십시오.</p></section></div>`;
}
function partLate() {
  const d = S.dash, t = now();
  const avail = d.events.filter(e => e.endsAt > t && !e.attendance);
  const sel = avail.find(e => e.id === S.lateSid) || avail[0];
  const mine = d.events.filter(e => e.late).sort((a, b) => b.late.createdAt - a.late.createdAt);
  const LS = { pending: ['확인 대기', 'b-warn'], approved: ['승인 · 출석 처리됨', 'b-ok'], rejected: ['반려', 'b-bad'] };
  return `<div class="narrow" style="margin-left:0"><section class="sect"><h2>지각 사유 알리기</h2>
    ${avail.length ? `<form class="card" data-form="late">
      <label class="f"><span>어느 일정에 늦습니까?</span><select name="sid" data-chg="late-sid">${avail.map(e => `<option value="${esc(e.id)}" ${e === sel ? 'selected' : ''}>${esc(fMD(e.startsAt) + ' ' + e.title + ' (' + fTime(e.startsAt) + ')')}</option>`).join('')}</select></label>
      ${sel && sel.late ? `<p class="small" style="margin:-4px 0 12px">이미 보낸 사유가 있습니다: <span class="chip ${LS[sel.late.status][1]}">${LS[sel.late.status][0]}</span> 다시 보내면 새 사유로 바뀝니다.</p>` : ''}
      <label class="f"><span>사유</span><textarea name="reason" maxlength="300" required placeholder="예: 수업이 18:50에 끝나서 15분 정도 늦습니다.">${esc(sel && sel.late && sel.late.status !== 'approved' ? sel.late.reason : '')}</textarea></label>
      <label class="f"><span>도착 예상 시간 (선택)</span><input type="time" name="eta" value="${esc(sel && sel.late && sel.late.eta || '')}"></label>
      <button class="btn pri block" type="submit" ${sel && sel.late && sel.late.status === 'approved' ? 'disabled' : ''}>${sel && sel.late ? '사유 다시 보내기' : '운영진에게 보내기'}</button>
      <p class="help">운영진이 확인하면 출석으로 처리됩니다. 제때 도착하면 그냥 QR로 출석해도 됩니다.</p>
    </form>` : `<div class="card empty">사유를 남길 수 있는 일정이 없습니다.</div>`}</section>
    <section class="sect"><h2>보낸 사유</h2>${mine.length ? `<div class="list">${mine.map(e => `<div class="li"><div class="d num">${fMD(e.startsAt)}<small>${kp(e.startsAt).weekday}요일</small></div>
      <div><div class="t">${esc(e.title)}</div><div class="s">${esc(e.late.reason)}${e.late.eta ? ' · ' + esc(e.late.eta) + ' 도착 예정' : ''}</div></div>
      <div class="r"><span class="chip ${LS[e.late.status][1]}">${LS[e.late.status][0]}</span>${e.late.status === 'pending' ? `<div class="s"><button class="btn sm ghost" data-act="late-cancel" data-s="${esc(e.id)}">취소</button></div>` : ''}</div></div>`).join('')}</div>`
      : '<div class="card empty">보낸 사유가 없습니다.</div>'}</section></div>`;
}

/* attendance corrections (member) */
const CH_ST = { pending: ['처리 대기', 'b-warn'], approved: ['승인 · 반영됨', 'b-ok'], rejected: ['반려', 'b-bad'] };
const ATT_LBL = { present: '출석', manual: '출석(수동)', excused: '사유 인정', absent: '결석' };
const attOf = e => e.attendance ? e.attendance.status : 'absent';
function corrOk(e, t = now()) {
  if (t < e.startsAt || ['present', 'manual'].includes(attOf(e))) return false;
  return !(S.dash.changes || []).some(c => c.eventId === e.id && c.status === 'pending');
}
function partCorrection() {
  const d = S.dash, t = now();
  const avail = d.events.filter(e => corrOk(e, t)).reverse();
  const sel = avail.find(e => e.id === S.corrSid) || avail[0];
  const evById = new Map(d.events.map(e => [e.id, e]));
  const mine = d.changes || [];
  return `<div class="narrow" style="margin-left:0"><section class="sect"><h2>신청서 작성</h2>
    <p class="small mute" style="margin:6px 0 12px">출석했는데 결석으로 기록되었거나, 사유가 있어 결석한 일정의 출결 변경을 운영진에게 요청합니다. 운영진이 승인하면 출결에 바로 반영됩니다.</p>
    ${avail.length ? `<form class="card" data-form="corr" novalidate>
      <label class="f"><span>정정할 일정</span><select name="sid" data-chg="corr-sid">${avail.map(e => `<option value="${esc(e.id)}" ${e === sel ? 'selected' : ''}>${esc(fMD(e.startsAt) + ' ' + e.title + ' · 현재 ' + ATT_LBL[attOf(e)])}</option>`).join('')}</select></label>
      <fieldset class="f choice"><legend>변경 요청</legend><div class="choice-row">
        <label><input type="radio" name="to" value="present" checked> 출석으로 변경</label>
        ${sel && attOf(sel) !== 'excused' ? '<label><input type="radio" name="to" value="excused"> 사유 인정(결석 사유 제출)</label>' : ''}</div></fieldset>
      <label class="f"><span>사유</span><textarea name="reason" maxlength="500" required placeholder="예: 19:05에 도착했으나 QR 스캔 오류로 출석이 기록되지 않았습니다. 지부장 확인 가능합니다."></textarea><p class="help">확인할 수 있는 근거(도착 시각, 확인해 줄 운영진 등)를 함께 작성해 주십시오.</p></label>
      <button class="btn pri block" type="submit">정정 신청 제출</button>
    </form>` : '<div class="card empty">정정을 신청할 수 있는 일정이 없습니다.</div>'}</section>
    <section class="sect"><h2>신청 내역</h2>${mine.length ? `<div class="list">${mine.map(c => { const e = evById.get(c.eventId); return `<div class="li"><div class="d num">${e ? fMD(e.startsAt) : '-'}<small>${e ? kp(e.startsAt).weekday + '요일' : ''}</small></div>
      <div><div class="t">${esc(e ? e.title : '삭제된 일정')}</div><div class="s">${esc(ATT_LBL[c.from])} → ${esc(ATT_LBL[c.to === 'present' ? 'present' : 'excused'])} · ${esc(c.reason)}</div>
      ${c.status !== 'pending' ? `<div class="s">${esc(c.decidedBy)} 처리${c.decideNote ? ' · ' + esc(c.decideNote) : ''}</div>` : ''}</div>
      <div class="r"><span class="chip ${CH_ST[c.status][1]}">${CH_ST[c.status][0]}</span>${c.status === 'pending' ? `<div class="s"><button class="btn sm ghost" data-act="corr-cancel" data-id="${esc(c.id)}">취소</button></div>` : ''}</div></div>`; }).join('')}</div>`
      : '<div class="card empty">신청 내역이 없습니다.</div>'}</section></div>`;
}

/* check-in */
function getLoc() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('이 브라우저는 위치 기능을 지원하지 않습니다'));
    navigator.geolocation.getCurrentPosition(
      p => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
      e => rej(new Error(e.code === 1 ? '위치 권한이 꺼져 있습니다' : e.code === 3 ? '위치 확인 시간이 초과되었습니다' : '위치를 가져올 수 없습니다')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 });
  });
}
function locLine(r, e) {
  if (r.already) return '이미 기록된 출석입니다.';
  if (r.distanceM != null) return `위치 확인됨 · 모임 장소에서 ${r.distanceM}m`;
  if (e && e.requireLocation === false) return '위치 확인 안 함 · 이 일정은 위치 확인을 꺼 두었습니다.';
  return '위치 확인 안 함 · 이 일정은 장소 좌표가 아직 등록되지 않았습니다.';
}
function checkSheet(o) {
  if (o.state === 'loading') return sheet('출석 체크', `<div class="result"><div class="spin" role="status"></div><p>${esc(o.msg)}</p></div>`, { noClose: true });
  if (o.state === 'ok') {
    const r = o.r;
    return sheet('출석 체크', `<div class="result"><div class="ring">${ic('check')}</div>
      <h3>${r.already ? '이미 출석했습니다' : '출석 완료!'}</h3><p><b>${esc(r.title)}</b></p>
      <p class="mute num">${fFull(r.checkedAt)}</p><p class="small mute">${esc(locLine(r, o.e))}</p>
      <div class="acts" style="justify-content:center"><button class="btn pri" data-act="close-sheet">확인</button></div></div>`);
  }
  return sheet('출석 체크', `<div class="result"><div class="ring bad">${ic('x')}</div><h3>출석하지 못했습니다</h3>
    <p>${esc(o.msg)}</p><div class="acts" style="justify-content:center">
    <button class="btn" data-act="close-sheet">닫기</button><button class="btn pri" data-act="retry-check" data-s="${esc(o.sid)}" data-c="${esc(o.code)}">다시 시도</button></div></div>`);
}
async function doCheckIn(sid, code) {
  checkSheet({ state: 'loading', msg: '위치를 확인하고 있습니다…' });
  let loc = null, locErr = '';
  const e = S.dash && S.dash.events.find(x => x.id === sid);
  try { loc = await getLoc(); } catch (er) { locErr = er.message; }
  checkSheet({ state: 'loading', msg: '출석을 확인하고 있습니다…' });
  try {
    const r = await api(P + '/checkin', { method: 'POST', body: { eventId: sid, code, lat: loc ? loc.lat : null, lng: loc ? loc.lng : null, accuracy: loc ? Math.min(loc.acc, 100000) : null, device: deviceId() } });
    checkSheet({ state: 'ok', r, e });
    loadTab('home', true);
  } catch (er) {
    if (er.code === 'AUTH') { closeSheet(); return handleErr(er); }
    let msg = er.message || '알 수 없는 오류';
    if (locErr && /위치/.test(msg)) msg += ` (${locErr}. 브라우저 주소창의 자물쇠 → 위치 허용)`;
    checkSheet({ state: 'fail', msg, sid, code });
  }
}
function processPending() {
  if (!S.pending || !S.me) return;
  const p = S.pending; S.pending = null; sstore.del('voda_pending');
  if (!isMember()) { toast('관리자 계정으로는 출석할 수 없습니다. 회원 계정으로 로그인한 뒤 QR을 다시 스캔해 주십시오.', 'err'); return; }
  doCheckIn(p.s, p.c);
}

/* ============================== attendance management ============================== */
const pApplies = (e, m) => e.chapterId == null || e.chapterId === m.chapterId;
function pComp(m) {
  const a = S.adm, mine = a.events.filter(e => pApplies(e, m));
  const set = new Set(mine.filter(e => a.att.has(e.id + '|' + m.id)).map(e => e.id));
  return completion(mine, set, a.settings);
}
function sessCount(e) {
  const a = S.adm;
  return { n: a.attendance.filter(x => x.eventId === e.id).length, total: a.members.filter(m => pApplies(e, m)).length };
}
function admQrList() {
  const a = S.adm, t = now();
  const live = a.events.filter(e => { const k = timing(e); return t >= k.open - 2 * HOUR && t < k.en; });
  const up = a.events.filter(e => timing(e).open - 2 * HOUR > t).slice(0, 6);
  const past = a.events.filter(e => e.endsAt <= t).slice(-4).reverse();
  const card = e => {
    const k = timing(e), c = sessCount(e), st = t < k.open ? 'upcoming' : t <= k.close ? 'open' : t < k.en ? 'closed' : 'absent';
    return `<article class="card sess"><div class="spread"><div class="row" style="gap:6px">${kindChip(e)}<span class="chip">${esc(chName(e.chapterId))}</span></div>
      ${st === 'open' ? '<span class="chip b-open">출석 받는 중</span>' : st === 'closed' ? '<span class="chip b-warn">출석 마감</span>' : ''}</div>
      <h3>${esc(e.title)}</h3><p class="small mute">${fDate(k.st)} ${fRange(e)} · ${esc(e.placeName || '장소 미정')}</p>
      <p class="small mute">출석 ${fTime(k.open)} ~ ${fTime(k.close)}${e.requireLocation ? (e.lat != null ? ` · 반경 ${e.radius_m}m` : ' · <b style="color:var(--danger)">좌표 없음(위치 확인 안 함)</b>') : ' · 위치 확인 안 함'}</p>
      <div class="spread small"><span>출석 <b class="num">${c.n}</b> / ${c.total}명</span></div>
      <div class="bar"><i style="width:${c.total ? Math.round(c.n / c.total * 100) : 0}%"></i></div>
      <div class="acts">${can('checkin') ? `<button class="btn ${st === 'open' || st === 'upcoming' ? 'pri' : ''}" data-act="qr-open" data-s="${esc(e.id)}">${ic('qr')}QR 띄우기</button>` : ''}
      ${can('board') ? `<button class="btn sm ghost" data-act="board-for" data-s="${esc(e.id)}">출결 보기</button>` : ''}</div></article>`;
  };
  return `<p class="lead-text">모임 장소의 화면(노트북·빔프로젝터)에 QR을 띄우면, 회원이 휴대폰으로 스캔해서 출석합니다. QR은 ${a.settings.qrPeriodSec}초마다 바뀌어서 사진으로 공유해도 금방 쓸 수 없습니다.</p>
    ${live.length ? `<section><h2 style="margin-bottom:10px">지금·오늘</h2><div class="sess-grid">${live.map(card).join('')}</div></section>` : `<div class="card empty">지금 진행 중인 일정이 없습니다.</div>`}
    ${up.length ? `<section class="sect"><h2 style="margin-bottom:10px">다가오는 일정</h2><div class="sess-grid">${up.map(card).join('')}</div></section>` : ''}
    ${past.length ? `<section class="sect"><h2 style="margin-bottom:10px">최근 지난 일정</h2><div class="sess-grid">${past.map(card).join('')}</div></section>` : ''}`;
}
function boardData() {
  const a = S.adm, f = S.filt, ch = f.ch === '' ? null : +f.ch, q = normName(f.q);
  return {
    events: a.events.filter(e => ch == null || e.chapterId == null || e.chapterId === ch),
    people: a.members.filter(m => (ch == null || m.chapterId === ch) && (!q || m.name.includes(q)))
  };
}
function cellState(e, m, t) {
  if (!pApplies(e, m)) return 'na';
  const x = S.adm.att.get(e.id + '|' + m.id);
  if (x) return x.status;
  return e.endsAt <= t ? 'absent' : 'future';
}
function admBoard() {
  const a = S.adm, t = now(), { events, people } = boardData();
  const comps = people.map(m => [m, pComp(m)]);
  const cnt = { ok: 0, warn: 0, bad: 0, done: 0 };
  for (const [, c] of comps) { const v = verdict(c); if (c.done) cnt.done++; else if (v.tone === 'bad') cnt.bad++; else if (v.tone === 'warn') cnt.warn++; else cnt.ok++; }
  const head = events.map(e => `<th title="${esc(e.title)}"><span class="num">${fMD(e.startsAt)}</span><span class="th-kind">${esc((KINDS[e.kind] || '').replace('연사 ', '').replace('종강 ', ''))}${e.required ? '' : '*'}</span></th>`).join('');
  const rows = comps.map(([m, c]) => {
    const v = verdict(c);
    return `<tr><td class="nm"><b>${esc(m.name)}</b><small>${esc(chName(m.chapterId))}</small></td>${events.map(e => {
      const cs = cellState(e, m, t);
      return `<td>${cs === 'na' ? '<span class="cell na" aria-hidden="true"></span>' : `<button class="cell ${cs}" data-act="cell" data-s="${esc(e.id)}" data-p="${esc(m.id)}" aria-label="${esc(m.name + ' ' + e.title + ' ' + (ST_LABEL[cs] || '예정'))}">${CELL_TXT[cs] || '·'}</button>`}</td>`;
    }).join('')}<td class="sum">${c.attended}<span class="mute small">/${c.threshold}</span></td>
      <td style="padding:6px 12px"><span class="chip ${c.done ? 'b-ok' : v.tone === 'bad' ? 'b-bad' : v.tone === 'warn' ? 'b-warn' : ''}">${c.done ? '수료' : v.short}${!c.done && c.possible ? ` ${c.need}/${c.remReq}` : ''}</span></td></tr>`;
  }).join('');
  return `<div class="stats"><div class="stat"><div class="n num">${people.length}</div><div class="l">회원</div></div>
    <div class="stat"><div class="n num">${cnt.done}</div><div class="l">수료 기준 달성</div></div>
    <div class="stat"><div class="n num">${cnt.ok}</div><div class="l">여유 있음</div></div>
    <div class="stat"><div class="n num" style="color:var(--warn)">${cnt.warn}</div><div class="l">위험 (더 빠지면 안 됨)</div></div>
    <div class="stat"><div class="n num" style="color:var(--danger)">${cnt.bad}</div><div class="l">수료 불가</div></div></div>
    <div class="toolbar">${a.canAllChapters ? `<select data-chg="filt-ch" aria-label="지부">${chOptions(S.filt.ch, '전체 지부')}</select>` : ''}
      <input class="grow" type="search" placeholder="이름 검색" value="${esc(S.filt.q)}" data-inp="filt-q" aria-label="이름 검색">
      <button class="btn sm" data-act="csv">${ic('download')}CSV</button><button class="btn sm" data-act="copy-board">${ic('copy')}표 복사</button></div>
    ${people.length ? `<div class="gwrap"><table class="g"><thead><tr><th class="nm">이름</th>${head}<th>출석</th><th>상태 (필요/남은)</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="card empty">회원이 없습니다. 회원 명단 메뉴에서 명단을 등록해 주십시오.</div>'}
    <p class="small mute" style="margin-top:10px">칸을 눌러 출석을 고칠 수 있습니다. 출=QR 출석 · 사=지각 사유 인정 · 수=운영진 수동 처리 · 결=결석 · *=선택 일정(분모 제외). 상태의 숫자는 "더 출석해야 하는 횟수/남은 정규 일정"입니다.</p>`;
}
function boardRows() {
  const t = now(), { events, people } = boardData();
  const head = ['이름', '지부', ...events.map(e => fMD(e.startsAt) + ' ' + e.title), '출석', '수료 기준', '상태'];
  const LBL = { present: '출석', excused: '사유', manual: '수동', absent: '결석', future: '예정', na: '-' };
  const rows = people.map(m => { const c = pComp(m), v = verdict(c); return [m.name, chName(m.chapterId), ...events.map(e => LBL[cellState(e, m, t)]), c.attended, c.threshold, c.done ? '수료' : v.short]; });
  return [head, ...rows];
}
function cellSheet(sid, pid) {
  const a = S.adm, e = a.eById.get(sid), m = a.mById.get(pid), x = a.att.get(sid + '|' + pid);
  const st = cellState(e, m, now()), late = a.late.find(l => l.eventId === sid && l.memberId === pid);
  const btn = (v, l, cls = '') => `<button class="btn block ${cls}" data-act="set-att" data-s="${esc(sid)}" data-p="${esc(pid)}" data-v="${v}" ${(x ? x.status === v : v === 'absent') ? 'disabled' : ''}>${l}</button>`;
  const pendCh = (a.changes || []).find(c => c.eventId === sid && c.memberId === pid && c.status === 'pending');
  sheet(m.name + ' · ' + e.title, `<p class="small mute">${fDate(e.startsAt)} ${fRange(e)}</p>
    <p style="margin:10px 0">지금 상태: ${stateBadge(st === 'future' ? 'upcoming' : st)}${x ? ` <span class="small mute num">${fTime(x.checkedAt)}${x.distanceM != null ? ` · ${x.distanceM}m` : ''}${x.note ? ' · ' + esc(x.note) : ''}</span>` : ''}</p>
    ${late ? `<p class="notice">지각 사유 (${({ pending: '대기', approved: '승인', rejected: '반려' })[late.status]}): ${esc(late.reason)}</p>` : ''}
    ${pendCh ? `<p class="notice">출결 정정 신청 (처리 대기): ${esc(ATT_LBL[pendCh.to])}로 변경 요청 · ${esc(pendCh.reason)}</p>` : ''}
    <label class="f" style="margin-top:14px"><span>변경 사유 (변경 이력에 기록)</span><input id="att-reason" maxlength="300" placeholder="예: 현장 확인 결과 출석"></label>
    <div class="stack-y">${btn('manual', '출석으로 변경 (수동)', 'pri')}${btn('excused', '사유 인정으로 변경 (출석으로 셈)')}${btn('absent', '결석으로 변경', 'danger')}</div>
    <h3 style="margin-top:18px">변경 이력</h3><div id="att-log" class="small mute" style="margin-top:6px">불러오는 중…</div>`);
  api(`${P}/manage/att-log?eventId=${encodeURIComponent(sid)}&memberId=${encodeURIComponent(pid)}`).then(r => {
    const box = document.getElementById('att-log'); if (!box) return;
    const SRC = { qr: 'QR 출석', staff: '운영진 변경', late: '지각 사유', correction: '정정 승인' };
    box.innerHTML = r.log.length ? `<ul class="att-log">${r.log.map(l => `<li><span class="num">${fFull(l.at)}</span> · ${esc(SRC[l.source] || l.source)} · <b>${esc(ATT_LBL[l.from])} → ${esc(ATT_LBL[l.to])}</b>${l.actor ? ' · ' + esc(l.actor) : ''}${l.note ? '<br>' + esc(l.note) : ''}</li>`).join('')}</ul>` : '변경 이력이 없습니다.';
  }).catch(() => { const box = document.getElementById('att-log'); if (box) box.textContent = '이력을 불러오지 못했습니다.'; });
}
function admLate() {
  const a = S.adm;
  const pend = a.late.filter(l => l.status === 'pending'), done = a.late.filter(l => l.status !== 'pending').slice(0, 40);
  const card = l => {
    const m = a.mById.get(l.memberId), e = a.eById.get(l.eventId); if (!m || !e) return '';
    return `<article class="card late-card"><div class="spread"><div><b>${esc(m.name)}</b> <span class="chip">${esc(chName(m.chapterId))}</span></div><span class="small mute num">${fFull(l.createdAt)}</span></div>
      <p class="small mute">${esc(e.title)} · ${fDate(e.startsAt)} ${fTime(e.startsAt)} 시작${l.eta ? ` · <b style="color:var(--ink)">${esc(l.eta)} 도착 예정</b>` : ''}</p>
      <p class="reason">${esc(l.reason)}</p>
      ${l.status === 'pending' ? `<div class="acts" style="margin-top:4px"><button class="btn pri" data-act="late-ok" data-id="${esc(l.id)}">${ic('check')}확인 · 출석 처리</button><button class="btn" data-act="late-no" data-id="${esc(l.id)}">반려</button></div>`
        : `<div class="spread"><span class="chip ${l.status === 'approved' ? 'b-ok' : 'b-bad'}">${l.status === 'approved' ? '승인 · 출석 처리됨' : '반려'}</span>
          <button class="btn sm ghost" data-act="${l.status === 'approved' ? 'late-no' : 'late-ok'}" data-id="${esc(l.id)}">${l.status === 'approved' ? '승인 취소(반려)' : '다시 승인'}</button></div>`}
    </article>`;
  };
  return `<section><h2 style="margin-bottom:10px">확인 대기 ${pend.length}</h2>${pend.length ? `<div class="sess-grid">${pend.map(card).join('')}</div>` : '<div class="card empty">기다리는 지각 사유가 없습니다.</div>'}</section>
    ${done.length ? `<section class="sect"><h2 style="margin-bottom:10px">처리한 사유</h2><div class="sess-grid">${done.map(card).join('')}</div></section>` : ''}`;
}
function admCorr() {
  const a = S.adm, changes = a.changes || [];
  const pend = changes.filter(c => c.status === 'pending'), done = changes.filter(c => c.status !== 'pending').slice(0, 40);
  const card = c => {
    const m = a.mById.get(c.memberId), e = a.eById.get(c.eventId); if (!m || !e) return '';
    return `<article class="card late-card"><div class="spread"><div><b>${esc(m.name)}</b> <span class="chip">${esc(chName(m.chapterId))}</span></div><span class="small mute num">${fFull(c.createdAt)}</span></div>
      <p class="small mute">${esc(e.title)} · ${fDate(e.startsAt)} ${fTime(e.startsAt)} 시작</p>
      <p class="small"><b>${esc(ATT_LBL[c.from])} → ${esc(ATT_LBL[c.to])}</b> 요청</p>
      <p class="reason">${esc(c.reason)}</p>
      ${c.status === 'pending' ? `<div class="acts" style="margin-top:4px"><button class="btn pri" data-act="corr-ok" data-id="${esc(c.id)}">${ic('check')}승인 · 반영</button><button class="btn" data-act="corr-no" data-id="${esc(c.id)}">반려</button><button class="btn ghost" data-act="cell" data-s="${esc(c.eventId)}" data-p="${esc(c.memberId)}">출결 기록 보기</button></div>`
        : `<div class="spread"><span class="chip ${CH_ST[c.status][1]}">${CH_ST[c.status][0]}</span><span class="small mute">${esc(c.decidedBy)}${c.decideNote ? ' · ' + esc(c.decideNote) : ''}</span></div>`}
    </article>`;
  };
  return `<p class="lead-text">회원이 제출한 출결 정정 신청입니다. 승인하면 출결표에 바로 반영되고 변경 이력이 남습니다. 승인 후 되돌리려면 출결표에서 해당 칸을 눌러 변경합니다.</p>
    <section><h2 style="margin-bottom:10px">처리 대기 ${pend.length}</h2>${pend.length ? `<div class="sess-grid">${pend.map(card).join('')}</div>` : '<div class="card empty">처리할 정정 신청이 없습니다.</div>'}</section>
    ${done.length ? `<section class="sect"><h2 style="margin-bottom:10px">처리한 신청</h2><div class="sess-grid">${done.map(card).join('')}</div></section>` : ''}`;
}
/* attendance: direct edit of one event (출석 직접 수정) */
const EDIT_OPTS = [['manual', '출석'], ['excused', '사유'], ['absent', '결석']];
function editState(e, m) { const x = S.adm.att.get(e.id + '|' + m.id); return x ? (x.status === 'present' ? 'manual' : x.status) : 'absent'; }
function admEdit() {
  const a = S.adm, t = now();
  const evs = a.events.slice().sort((x, y) => y.startsAt - x.startsAt);
  if (!evs.length) return '<div class="card empty">먼저 일정 관리에서 일정을 만들어 주십시오.</div>';
  const started = evs.filter(e => e.startsAt <= t);
  const e = a.eById.get(S.edit.sid) || started[0] || evs[evs.length - 1];
  if (S.edit.sid !== e.id) { S.edit = { sid: e.id, draft: {}, q: S.edit.q || '' }; }
  const q = normName(S.edit.q || '');
  const people = a.members.filter(m => pApplies(e, m) && (!q || m.name.includes(q)));
  const draft = S.edit.draft, nChanged = Object.keys(draft).length;
  const row = m => {
    const cur = editState(e, m), val = draft[m.id] || cur;
    return `<div class="edit-row${draft[m.id] ? ' changed' : ''}"><div class="edit-name"><b>${esc(m.name)}</b> <span class="small mute">${esc(chName(m.chapterId))}</span>${draft[m.id] ? `<span class="small" style="color:var(--tink)"> · ${esc(ATT_LBL[cur])} → ${esc(ATT_LBL[val])}</span>` : ''}</div>
      <div class="edit-opts" role="radiogroup" aria-label="${esc(m.name)} 출결">${EDIT_OPTS.map(([v, l]) => `<label class="opt opt-${v}"><input type="radio" name="st-${esc(m.id)}" value="${v}" data-chg="edit-st" data-m="${esc(m.id)}" data-cur="${cur}" ${val === v ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div></div>`;
  };
  return `<p class="lead-text">일정을 고른 뒤 회원별 출결을 바꾸고 저장합니다. 바꾼 칸만 저장되며, 모든 변경은 변경 이력에 기록됩니다.</p>
    <div class="card"><div class="grid2">
      <label class="f"><span>일정</span><select data-chg="edit-sid">${evs.map(x => `<option value="${esc(x.id)}" ${x === e ? 'selected' : ''}>${esc(fMD(x.startsAt) + ' ' + x.title + (x.startsAt > t ? ' (예정)' : ''))}</option>`).join('')}</select></label>
      <label class="f"><span>이름 검색</span><input type="search" value="${esc(S.edit.q || '')}" data-inp="edit-q" placeholder="이름"></label></div>
      <div class="acts" style="margin-top:0"><button class="btn sm" data-act="edit-all" data-v="manual">보이는 회원 모두 출석</button><button class="btn sm" data-act="edit-all" data-v="absent">보이는 회원 모두 결석</button>${nChanged ? '<button class="btn sm ghost" data-act="edit-reset">변경 취소</button>' : ''}</div></div>
    <form data-form="attedit" novalidate>
      <div class="edit-list">${people.map(row).join('') || '<div class="empty">해당 회원이 없습니다.</div>'}</div>
      <div class="edit-bar"><input name="reason" maxlength="300" placeholder="변경 사유 (선택, 변경 이력에 기록)" aria-label="변경 사유"><button class="btn pri" type="submit" ${nChanged ? '' : 'disabled'}>변경 ${nChanged}건 저장</button></div>
    </form>`;
}

/* attendance: import from a sheet (출석 파일 반영) */
const IMP_SKIP = /^(지부|지부명|이름|성명|학교|연락처|전화번호|운영진|비고|합계|번호|학번|전공|학과)$|회비|납부|톡방|초대|출석률/;
function impGuess(header) {
  const h = header.replace(/\s+/g, ''), m = h.match(/(\d+)회차/);
  const ev = h && S.adm.events.find(e => e.title.replace(/\s+/g, '') === h);
  if (ev) return { target: 'ev:' + ev.id };
  if (IMP_SKIP.test(h)) return { target: 'skip' };
  if (m && /지부|모임/.test(h)) {
    // Use the n-th chapter meeting when the portal already has that many; otherwise offer to create one per chapter.
    const perCh = {}; S.adm.events.filter(e => e.kind === 'chapter').forEach(e => { const k = e.chapterId == null ? 'all' : e.chapterId; perCh[k] = (perCh[k] || 0) + 1; });
    if (Object.values(perCh).some(n => n >= +m[1])) return { target: 'seq:' + m[1] };
    return { target: 'new', kind: 'chapter', required: true, perChapter: true, on: '' };
  }
  const kind = /MT|엠티/i.test(h) ? 'mt' : /강연|특강/.test(h) ? 'lecture' : /총회/.test(h) ? 'closing' : /RUN|런/i.test(h) ? 'run' : /회차|지부/.test(h) ? 'chapter' : 'etc';
  const near = S.adm.events.find(e => { const t = e.title.replace(/\s+/g, ''); return t.includes(h) || h.includes(t); });
  if (near) return { target: 'ev:' + near.id };
  return { target: 'new', kind, required: !['run', 'etc'].includes(kind), perChapter: kind === 'chapter', on: '' };
}
function impLoad(r, source) {
  const find = re => r.headers.findIndex(h => re.test(h.replace(/\s+/g, '')));
  S.imp = { ...r, source, nameCol: Math.max(0, find(/이름|성명/)), chapterCol: find(/지부/), schoolCol: find(/학교|대학/), blankAbsent: false, preview: null,
    cols: r.headers.map((h, i) => ({ col: i, ...impGuess(h) })) };
}
function impTargets(c) {
  const a = S.adm, seqs = Array.from({ length: 12 }, (_, i) => i + 1);
  return `<option value="skip" ${c.target === 'skip' ? 'selected' : ''}>반영 안 함</option>
    <optgroup label="지부모임 회차 (회원 지부별로 연결)">${seqs.map(n => `<option value="seq:${n}" ${c.target === 'seq:' + n ? 'selected' : ''}>${n}회차 지부모임</option>`).join('')}</optgroup>
    <optgroup label="등록된 일정">${a.events.map(e => `<option value="ev:${esc(e.id)}" ${c.target === 'ev:' + e.id ? 'selected' : ''}>${esc(fMD(e.startsAt) + ' ' + e.title)}</option>`).join('')}</optgroup>
    <option value="new" ${c.target === 'new' ? 'selected' : ''}>새 일정 만들기</option>`;
}
function impBody(dryRun) {
  const s = S.imp;
  const columns = s.cols.filter(c => c.target !== 'skip' && c.col !== s.nameCol && c.col !== s.chapterCol && c.col !== s.schoolCol).map(c => {
    if (c.target.startsWith('seq:')) return { col: c.col, mode: 'seq', seq: +c.target.slice(4) };
    if (c.target.startsWith('ev:')) return { col: c.col, mode: 'event', eventId: c.target.slice(3) };
    return { col: c.col, mode: 'create', kind: c.kind || 'etc', on: c.on || null, perChapter: !!c.perChapter, required: !!c.required, title: s.headers[c.col] };
  });
  if (!columns.length) throw new Error('반영할 출석 열을 하나 이상 선택해 주십시오.');
  return { headers: s.headers, rows: s.rows, nameCol: s.nameCol, chapterCol: s.chapterCol >= 0 ? s.chapterCol : null, schoolCol: s.schoolCol >= 0 ? s.schoolCol : null, columns, blankAbsent: s.blankAbsent, dryRun, source: s.source };
}
function impPreview(p) {
  const sm = p.summary;
  return `<section class="card" style="margin-top:16px"><h3>${p.dryRun ? '미리보기 결과' : '반영 완료'}</h3>
    <div class="stats" style="margin:12px 0">
      <div class="stat"><div class="n num">${sm.members}</div><div class="l">연결된 회원</div></div>
      <div class="stat"><div class="n num">${sm.changes}</div><div class="l">${p.dryRun ? '바뀔 출결' : '바뀐 출결'}</div></div>
      <div class="stat"><div class="n num">${sm.unchanged}</div><div class="l">이미 같음</div></div>
      <div class="stat"><div class="n num">${sm.created}</div><div class="l">${p.dryRun ? '새로 만들 일정' : '만든 일정'}</div></div></div>
    ${sm.blank ? `<p class="small mute">빈 칸 ${sm.blank}개는 변경하지 않았습니다.</p>` : ''}
    ${p.unmatched.length ? `<h4 class="sect-h">명단과 연결되지 않은 줄 ${p.unmatched.length}</h4><ul class="small">${p.unmatched.slice(0, 50).map(u => `<li>${u.row}행 ${esc(u.chapter)} ${esc(u.name)} · ${esc(u.reason)}</li>`).join('')}</ul>` : ''}
    ${p.missing.length ? `<h4 class="sect-h">연결할 일정이 없는 열</h4><ul class="small">${p.missing.map(x => `<li>${esc(x.column)} · ${esc(x.chapters.join(', '))} (일정 관리에서 일정을 만들거나 "새 일정 만들기"를 선택)</li>`).join('')}</ul>` : ''}
    ${p.unknown.length ? `<h4 class="sect-h">읽을 수 없는 값</h4><ul class="small">${p.unknown.map(x => `<li>${esc(x.column)} · ${esc(x.name)} · "${esc(x.value)}"</li>`).join('')}</ul>` : ''}
    ${p.created.length ? `<h4 class="sect-h">${p.dryRun ? '새로 만들 일정' : '만든 일정'}</h4><ul class="small">${p.created.map(x => `<li>${esc(x.date)} ${esc(x.title)}</li>`).join('')}</ul>` : ''}
    ${p.changes.length ? `<details class="more" ${p.dryRun ? 'open' : ''}><summary>변경 내역 ${sm.changes}건${sm.changes > p.changes.length ? ` (앞 ${p.changes.length}건 표시)` : ''}</summary><div class="tbl-wrap"><table class="issued"><thead><tr><th>회원</th><th>일정</th><th>변경</th></tr></thead><tbody>
      ${p.changes.map(c => `<tr><td>${esc(c.member)} <span class="small mute">${esc(c.chapter)}</span></td><td>${esc(c.event)}</td><td>${esc(ATT_LBL[c.from])} → <b>${esc(ATT_LBL[c.to])}</b></td></tr>`).join('')}</tbody></table></div></details>` : ''}
    ${p.dryRun && sm.changes + sm.created ? `<div class="acts"><button class="btn pri" data-act="imp-apply">${ic('check')}이대로 반영하기</button></div>` : ''}</section>`;
}
function admImport() {
  const s = S.imp;
  const src = S.impSrc || 'file';
  const source = `<div class="card"><div class="seg seg3" role="group" aria-label="가져올 방법">
      ${[['file', '파일 업로드'], ['url', '구글 시트 주소'], ['text', '붙여넣기']].map(([v, l]) => `<button type="button" data-act="imp-src" data-v="${v}" aria-pressed="${src === v}">${l}</button>`).join('')}</div>
    ${src === 'file' ? `<form data-form="imp-file" novalidate><label class="f"><span>엑셀(.xlsx) 또는 CSV 파일</span><input type="file" name="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required></label><button class="btn pri" type="submit">파일 읽기</button></form>`
      : src === 'url' ? `<form data-form="imp-url" novalidate><label class="f"><span>구글 시트 주소</span><input name="url" inputmode="url" placeholder="https://docs.google.com/spreadsheets/d/..." required><p class="help">시트 공유 설정이 "링크가 있는 모든 사용자 · 뷰어"여야 합니다. 주소에 시트 번호(gid)가 있으면 그 시트를 읽습니다. 공유가 어려우면 파일 → 다운로드 → .xlsx로 받아 파일 업로드를 사용하십시오.</p></label><button class="btn pri" type="submit">시트 읽기</button></form>`
      : `<form data-form="imp-text" novalidate><label class="f"><span>엑셀·구글 시트에서 제목 줄을 포함해 복사한 표</span><textarea name="text" style="min-height:160px" required placeholder="지부&#9;이름&#9;1회차 지부모임&#9;2회차 지부모임"></textarea></label><button class="btn pri" type="submit">표 읽기</button></form>`}
    <p class="small mute" style="margin-top:10px">출석은 1·O·출석, 결석은 0·X·결석, 사유 인정은 사유·공결·△로 적힌 값을 읽습니다. 연락처 열은 읽지 않습니다.</p></div>`;
  if (!s) return `<p class="lead-text">기존 출석부(엑셀 파일 또는 구글 시트)를 읽어 회원 출결에 한 번에 반영합니다. 반영 전에 미리보기로 바뀔 내용을 확인합니다.</p>${source}`;
  const col = i => s.rows.slice(0, 3).map(r => r[i]).filter(Boolean).join(', ');
  const hdrOpt = (sel, none) => (none ? `<option value="-1" ${sel < 0 ? 'selected' : ''}>없음</option>` : '') + s.headers.map((h, i) => `<option value="${i}" ${i === sel ? 'selected' : ''}>${esc(h)}</option>`).join('');
  const maps = s.cols.filter(c => c.col !== s.nameCol && c.col !== s.chapterCol && c.col !== s.schoolCol).map(c => `<div class="map-row${c.target === 'skip' ? ' off' : ''}">
      <div><b>${esc(s.headers[c.col])}</b><div class="small mute">${esc(col(c.col) || '빈 칸')}</div></div>
      <div><select data-chg="imp-target" data-c="${c.col}" aria-label="${esc(s.headers[c.col])} 연결 일정">${impTargets(c)}</select>
      ${c.target === 'new' ? `<div class="map-new"><select data-chg="imp-kind" data-c="${c.col}" aria-label="종류">${Object.entries(KINDS).map(([k, l]) => `<option value="${k}" ${c.kind === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
        <input type="date" value="${esc(c.on || '')}" data-chg="imp-on" data-c="${c.col}" aria-label="날짜">
        <label class="small"><input type="checkbox" data-chg="imp-per" data-c="${c.col}" ${c.perChapter ? 'checked' : ''}> 지부별로 만들기</label>
        <label class="small"><input type="checkbox" data-chg="imp-req" data-c="${c.col}" ${c.required ? 'checked' : ''}> 정규 일정</label></div>` : ''}</div></div>`).join('');
  return `<div class="spread" style="margin-bottom:12px"><p class="lead-text" style="margin:0">${esc(s.source)} · ${s.rows.length}줄${s.dropped.length ? ` · 제외한 열: ${esc(s.dropped.join(', '))}` : ''}</p><button class="btn sm ghost" data-act="imp-reset">다른 파일 읽기</button></div>
    ${s.sheets && s.sheets.length > 1 ? `<label class="f"><span>시트</span><select data-chg="imp-sheet">${s.sheets.map(n => `<option ${n === s.sheet ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>` : ''}
    <div class="card"><div class="grid3"><label class="f"><span>이름 열</span><select data-chg="imp-name">${hdrOpt(s.nameCol)}</select></label>
      <label class="f"><span>지부 열</span><select data-chg="imp-ch">${hdrOpt(s.chapterCol, true)}</select></label>
      <label class="f"><span>학교 열</span><select data-chg="imp-school">${hdrOpt(s.schoolCol, true)}</select></label></div>
      <p class="small mute" style="margin:-4px 0 12px">같은 지부에 이름이 같은 회원이 있으면 학교 열로 구분합니다.</p>
      <h3 style="margin:6px 0 10px">출석 열과 일정 연결</h3><div class="map-list">${maps}</div>
      <label class="small" style="display:flex;gap:8px;align-items:center;margin-top:14px"><input type="checkbox" data-chg="imp-blank" ${s.blankAbsent ? 'checked' : ''}> 빈 칸을 결석으로 처리 (선택하지 않으면 빈 칸은 바꾸지 않음)</label>
      <div class="acts"><button class="btn pri" data-act="imp-preview">미리보기</button></div></div>
    ${s.preview ? impPreview(s.preview) : ''}`;
}

function admSess() {
  const a = S.adm, t = now(), total = +a.settings.requiredTotal || 11;
  const perCh = chapters().filter(c => a.canAllChapters || c.id === a.myChapterId)
    .map(c => `${esc(c.name)} 정규 ${a.events.filter(e => e.required && (e.chapterId == null || e.chapterId === c.id)).length}/${total}`).join(' · ');
  return `<div class="toolbar"><button class="btn pri" data-act="sess-new">${ic('plus')}새 일정</button><span class="small mute">${perCh}</span></div>
    ${a.events.length ? `<div class="list">${a.events.map(e => {
      const k = timing(e), c = sessCount(e);
      return `<div class="li"><div class="d num">${fMD(k.st)}<small>${kp(k.st).weekday}요일</small></div>
        <div><div class="row" style="gap:6px"><span class="t">${esc(e.title)}</span>${kindChip(e)}<span class="chip">${esc(chName(e.chapterId))}</span></div>
        <div class="s">${fRange(e)} · ${esc(e.placeName || '장소 미정')} · 출석 ${c.n}/${c.total}${e.requireLocation && e.lat == null ? ' · <span style="color:var(--danger)">좌표 없음</span>' : ''}${e.endsAt <= t ? ' · 종료' : ''}</div></div>
        <div class="r"><button class="btn sm" data-act="sess-edit" data-s="${esc(e.id)}">${ic('edit')}<span class="hide-sm">수정</span></button></div></div>`;
    }).join('')}</div>` : '<div class="card empty">일정이 없습니다. "새 일정"에서 매주 반복을 쓰면 지부모임 8회를 한 번에 만들 수 있습니다.</div>'}`;
}
function sessForm(e) {
  const a = S.adm, isNew = !e; e = e || {};
  const st = e.startsAt || (Math.ceil(now() / DAY) * DAY + 10 * HOUR);
  const en = e.endsAt || st + 2 * HOUR;
  const v = (x, d) => esc(x == null ? d : x);
  const chSel = a.canAllChapters ? chOptions(e.chapterId == null ? '' : e.chapterId, '전체 (모든 지부)')
    : chapters().filter(c => c.id === a.myChapterId).map(c => `<option value="${c.id}" selected>${esc(c.name)}</option>`).join('');
  sheet(isNew ? '새 일정' : '일정 수정', `<form data-form="sess" novalidate><input type="hidden" name="id" value="${v(e.id, '')}">
    <div class="grid2"><label class="f"><span>종류</span><select name="kind" data-chg="kind">${Object.entries(KINDS).map(([k, l]) => `<option value="${k}" ${(e.kind || 'chapter') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="f"><span>대상</span><select name="chapter_id">${chSel}</select></label></div>
    <label class="f"><span>일정 이름</span><input name="title" value="${v(e.title, isNew ? '지부모임' : '')}" required></label>
    <div class="grid2"><label class="f"><span>시작</span><input type="datetime-local" name="starts_at" value="${toInput(st)}" required></label>
      <label class="f"><span>종료</span><input type="datetime-local" name="ends_at" value="${toInput(en)}" required></label></div>
    ${isNew ? `<label class="f"><span>매주 반복 (횟수)</span><input type="number" name="repeat" min="1" max="20" value="1" inputmode="numeric"><p class="help">8로 하면 "지부모임 1회차 ~ 8회차"가 매주 같은 시간으로 생성됩니다.</p></label>` : ''}
    <label class="f"><span>장소 이름</span><input name="place_name" value="${v(e.placeName, '')}" placeholder="예: IT/BT관 507호"></label>
    <label class="f"><span>주소</span><input name="address" value="${v(e.address, '')}" placeholder="지도 링크와 캘린더에 들어갑니다"></label>
    <label class="f"><span>좌표 (위도, 경도)</span><div class="row" style="flex-wrap:nowrap"><input name="coord" id="f-coord" value="${e.lat != null ? esc(e.lat + ', ' + e.lng) : ''}" placeholder="37.5557, 127.0453" inputmode="decimal">
      <button type="button" class="btn sm" data-act="here">${ic('locate')}현재 위치</button></div>
      <p class="help">장소에 도착해서 "현재 위치"를 누르는 게 가장 정확합니다. 또는 구글 지도에서 장소를 우클릭(폰은 길게 누르기)하면 나오는 숫자를 붙여넣으십시오.</p></label>
    <div class="grid2"><label class="f"><span>출석 인정 반경 (m)</span><input type="number" name="radius_m" min="20" max="5000" value="${v(e.radius_m, 200)}"></label>
      <label class="chk" style="margin-top:30px"><input type="checkbox" name="require_location" ${e.requireLocation === false ? '' : 'checked'}><span>위치 확인하기</span></label></div>
    <div class="grid2"><label class="f"><span>출석 시작: 시작 몇 분 전</span><input type="number" name="open_before_min" min="0" max="720" value="${v(e.open_before_min, 30)}"></label>
      <label class="f"><span>출석 마감: 시작 몇 분 후</span><input type="number" name="close_after_min" min="0" max="720" value="${v(e.close_after_min, 15)}"></label></div>
    <label class="chk"><input type="checkbox" name="required" ${e.required === false || e.kind === 'run' ? '' : 'checked'}><span>정규 일정 (수료 분모에 포함)<br><span class="small mute">대학생런처럼 안 와도 되는 일정은 끄십시오. 끄면 출석했을 때만 횟수에 더해집니다.</span></span></label>
    <label class="f"><span>공지 (선택)</span><textarea name="notice" placeholder="준비물, 발표 순서 등">${v(e.notice, '')}</textarea></label>
    <div class="spread">${isNew ? '<span></span>' : `<button type="button" class="btn danger" data-act="sess-del" data-s="${esc(e.id)}">삭제</button>`}<button class="btn pri" type="submit">저장</button></div></form>`, { wide: true });
}

/* QR screen */
function renderQr() {
  const a = S.adm, e = a && a.eById.get(S.qrSid);
  if (!e) { S.qrSid = null; return render(); }
  const k = timing(e), t = now(), q = S.qr;
  const warn = t < k.open ? `아직 출석 시간이 아닙니다. ${fTime(k.open)}부터 스캔할 수 있습니다.` : t > k.close ? `출석 마감(${fTime(k.close)})이 지났습니다. 지금 스캔하면 거부됩니다.` : '';
  $app.innerHTML = `<div class="qrs" role="region" aria-label="출석 QR">
    <div class="qh"><img class="logo" src="${LOGO}" alt="VODA" width="75" height="22"><div><div class="ttl">${esc(e.title)}</div><div class="small" style="color:rgba(255,255,255,.75)">${fDate(k.st)} ${fRange(e)} · 출석 ${fTime(k.open)}~${fTime(k.close)}</div></div>
      <button class="btn onband" data-act="qr-close">${ic('x')}닫기</button></div>
    <div class="qb"><div class="qrbox" id="qrbox">${q && q.code ? qrSvg(qrLink(e.id, q.code)) : '<div class="spin"></div>'}
        <div class="cd"><i id="qrcd" style="width:100%"></i></div><p>휴대폰 카메라 또는 포털의 "QR 스캔"으로 촬영하십시오 · ${(q && q.period) || a.settings.qrPeriodSec}초마다 바뀝니다</p></div>
      <div class="qside">${warn ? `<div class="qwarn">${esc(warn)}</div>` : ''}
        <div class="big num" id="qrcount">${q ? q.count : '–'}<span>/${q ? q.total : '–'}</span></div><p style="color:rgba(255,255,255,.75)">명 출석</p>
        <ul id="qrrecent">${q ? qrRecent(q) : ''}</ul>
      </div></div></div>`;
  startTimers();
}
const qrRecent = q => (q.recent || []).map(r => `<li><b>${esc(r.name)}</b><span class="num">${r.status === 'present' ? fTime(r.checkedAt) : esc(ST_LABEL[r.status] || '')}</span></li>`).join('');
let qrLocalExp = 0, qrLastCode = '', qrBusy = false;
async function pollQr() {
  if (!S.qrSid || qrBusy) return;
  qrBusy = true;
  try {
    const q = await api(P + '/manage/qr/' + encodeURIComponent(S.qrSid));
    S.qr = q; qrLocalExp = Date.now() + q.expiresIn * 1000;
    const box = document.getElementById('qrbox');
    if (!box) return renderQr();
    if (q.code !== qrLastCode) { qrLastCode = q.code; const old = box.querySelector('svg, .spin'); if (old) old.outerHTML = qrSvg(qrLink(S.qrSid, q.code)); }
    const cnt = document.getElementById('qrcount'); if (cnt) cnt.innerHTML = `${q.count}<span>/${q.total}</span>`;
    const rec = document.getElementById('qrrecent'); if (rec) rec.innerHTML = qrRecent(q);
  } catch (e) { if (e.code === 'AUTH') handleErr(e); }
  finally { qrBusy = false; }
}

/* ============================== members ============================== */
function viewMembers() {
  if (!S.members) return '<div class="spin" role="status"></div>';
  const f = S.mfilt, ch = f.ch === '' ? null : +f.ch, q = normName(f.q), sup = S.me.isSuper;
  const all = S.members.members;
  const list = all.filter(m => (ch == null || m.chapterId === ch) && (!q || m.name.includes(q)));
  const counts = new Map(); for (const m of all) counts.set(m.chapterId, (counts.get(m.chapterId) || 0) + 1);
  const waiting = all.filter(m => m.mustChange).length;
  const role = m => (S.members.presidentId === m.id ? '대표자 · ' : '') + (m.title || ROLE_LABEL[m.role]);
  return `<div class="sect-h"><h2>회원 명단 <span class="mute num" style="font-weight:400">${all.length}명</span></h2>
    <div class="row">${sup ? `<button class="btn sm pri" data-act="m-import">명단 붙여넣기로 등록</button>` : ''}<button class="btn sm" data-act="m-new">${ic('plus')}회원 추가</button></div></div>
    <p class="lead-text">${chapters().map(c => `${esc(c.name)} <b class="num">${counts.get(c.id) || 0}</b>`).join(' · ')}${waiting ? ` · 첫 로그인 전 <b class="num">${waiting}</b>명` : ''}</p>
    <div class="toolbar"><select data-chg="mfilt-ch" aria-label="지부">${chOptions(f.ch, '전체 지부')}</select>
      <input class="grow" type="search" placeholder="이름 검색" value="${esc(f.q)}" data-inp="mfilt-q" aria-label="이름 검색"></div>
    ${list.length ? `<div class="list tbl-wrap"><table class="plist"><thead><tr><th>이름</th><th>지부</th><th>역할</th><th class="hide-sm">학교</th>${sup ? '<th class="hide-sm">아이디</th>' : ''}<th class="hide-sm">상태</th><th></th></tr></thead><tbody>
      ${list.map(m => `<tr><td><b>${esc(m.name)}</b>${m.grants && m.grants.length ? `<br><span class="small mute">추가 권한 ${m.grants.length}개</span>` : ''}</td><td>${esc(chName(m.chapterId))}</td>
        <td>${m.role !== 'member' || S.members.presidentId === m.id ? `<span class="chip teal">${esc(role(m))}</span>` : '<span class="small mute">회원</span>'}</td>
        <td class="hide-sm small">${esc(m.school)}</td>${sup ? `<td class="hide-sm small num">${esc(m.mustChange ? (m.loginId || '').toUpperCase() : m.loginId)}</td>` : ''}
        <td class="hide-sm small">${m.mustChange ? '<span class="chip b-warn">첫 로그인 전</span>' : '<span class="mute">사용 중</span>'}</td>
        <td class="r"><button class="btn sm" data-act="m-edit" data-id="${esc(m.id)}" aria-label="${esc(m.name)} 수정">${ic('edit')}</button></td></tr>`).join('')}</tbody></table></div>`
      : `<div class="card empty">${all.length ? '조건에 맞는 회원이 없습니다.' : '아직 등록된 회원이 없습니다. "명단 붙여넣기로 등록"에서 구글 시트 명단을 붙여넣으십시오.'}</div>`}`;
}
function memberForm(m) {
  const sup = S.me.isSuper, isNew = !m; m = m || { role: 'member', grants: [] };
  const staffTabs = S.me.tabs.length ? (S.settings ? S.settings.tabList : null) : null;
  const tabList = (staffTabs || [
    ['meetings', '회의 공지'], ['agendas', '안건지'], ['receipts', '영수증 청구'], ['docs', '운영 자료실'], ['checkin', '출석 QR'],
    ['board', '출결표'], ['latemgmt', '지각 사유 관리'], ['events', '일정 관리'], ['members', '회원 명단'], ['late', '지각 사유'],
    ['schedule', '일정'], ['attendance', '내 출결']].map(([id, label]) => ({ id, label }))).filter(t => t.id !== 'home');
  sheet(isNew ? '회원 추가' : m.name, `<form data-form="member" novalidate><input type="hidden" name="id" value="${esc(m.id || '')}">
    <div class="grid2"><label class="f"><span>이름</span><input name="name" value="${esc(m.name || '')}" required ${isNew ? 'autofocus' : ''}></label>
      <label class="f"><span>지부</span><select name="chapterId">${chOptions(m.chapterId == null ? '' : m.chapterId, '지부 없음')}</select></label></div>
    <label class="f"><span>학교</span><input name="school" value="${esc(m.school || '')}"></label>
    <label class="f"><span>메모 (선택)</span><input name="memo" value="${esc(m.memo || '')}"></label>
    ${sup ? `<div class="grid2"><label class="f"><span>역할</span><select name="role">${Object.entries(ROLE_LABEL).map(([k, l]) => `<option value="${k}" ${m.role === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="f"><span>직책 (선택)</span><input name="title" value="${esc(m.title || '')}" placeholder="예: 지부장, 재무"></label></div>
      <p class="small" style="margin-bottom:6px"><b>추가 권한</b> <span class="mute">역할과 관계없이 이 회원에게 메뉴를 엽니다. 메뉴가 꺼져 있으면 보이지 않습니다.</span></p>
      <div class="grants">${tabList.map(t => `<label class="chk"><input type="checkbox" name="grant" value="${t.id}" ${(m.grants || []).includes(t.id) ? 'checked' : ''}><span>${esc(t.label)}</span></label>`).join('')}</div>`
      : `<p class="small mute" style="margin-bottom:14px">역할과 권한은 대표자 또는 관리자가 바꿀 수 있습니다.</p>`}
    ${!isNew && sup ? `<p class="small mute" style="margin-bottom:12px">아이디: <b class="num">${esc(m.mustChange ? (m.loginId || '').toUpperCase() : m.loginId)}</b>${m.mustChange ? ' (첫 로그인 전)' : ''}</p>` : ''}
    <div class="spread">${!isNew && sup ? `<div class="row"><button type="button" class="btn sm danger" data-act="m-del" data-id="${esc(m.id)}">삭제</button><button type="button" class="btn sm" data-act="m-reset" data-id="${esc(m.id)}">임시 비밀번호 발급</button></div>` : '<span></span>'}
      <button class="btn pri" type="submit">저장</button></div></form>`, { wide: true });
}
function parseRoster(text) {
  return text.split(/\r?\n/).map(l => l.replace(/\s+$/, '')).filter(l => l.trim()).map(l => {
    const c = l.split('\t').map(x => x.trim());
    return { chapter: c[0] || '', name: c[1] || '', school: c[2] || '', phone: c[3] || '', staff: c[4] || '' };
  }).filter(r => r.chapter !== '지부' && r.name !== '이름');
}
function importSheet() {
  sheet('명단 붙여넣기로 등록', `<form data-form="import" novalidate>
    <p class="small mute">구글 시트 "26-2 명단"에서 <b>지부 | 이름 | 학교 | 연락처 | 운영진</b> 다섯 칸(A~E열)을 선택해 복사한 뒤 붙여넣으십시오. 제목 줄은 건너뜁니다.</p>
    <ul class="small mute" style="margin:8px 0 0;padding-left:18px"><li>첫 아이디는 지부 코드 + 연락처 뒷자리 4자리, 첫 비밀번호는 뒷자리 4자리입니다.</li>
      <li>연락처는 아이디를 만드는 데만 쓰고 서버에 저장하지 않습니다.</li>
      <li>운영진 칸에 "중앙"이 있으면 중앙 운영진, "지부·운영진·지부장"이 있으면 지부 운영진으로 등록됩니다.</li>
      <li>이미 등록된 회원(같은 이름·지부·뒷자리)은 건너뜁니다.</li></ul>
    <textarea name="rows" style="margin-top:12px;min-height:180px" placeholder="서부&#9;홍길동&#9;OO대학교&#9;010-0000-1234&#9;" autofocus data-inp="import-preview"></textarea>
    <p class="small" id="imp-prev" style="margin:8px 0 14px"></p><button class="btn pri block" type="submit">등록하기</button></form>`, { wide: true });
}
function importResult(r) {
  const created = r.results.filter(x => x.status === 'created'), errors = r.results.filter(x => x.status === 'error'), skipped = r.results.filter(x => x.status === 'skipped');
  S.lastIssued = created;
  sheet('등록 결과', `<p>새로 등록 <b>${r.summary.created}</b>명 · 건너뜀 <b>${r.summary.skipped}</b>명 · 확인 필요 <b>${r.summary.error}</b>건</p>
    ${created.length ? `<p class="small mute" style="margin-top:8px">아래 아이디를 회원에게 안내하십시오. 첫 비밀번호는 각자의 전화번호 뒷자리 4자리입니다.</p>
      <div class="acts"><button class="btn sm" data-act="copy-issued">${ic('copy')}아이디 목록 복사</button></div>
      <div class="tbl-wrap"><table class="issued"><thead><tr><th>지부</th><th>이름</th><th>첫 아이디</th><th>비고</th></tr></thead><tbody>
      ${created.map(x => `<tr><td>${esc(x.chapter)}</td><td>${esc(x.name)}</td><td class="num"><b>${esc(x.loginId)}</b></td><td class="small mute">${esc(x.message || (x.role !== 'member' ? ROLE_LABEL[x.role] : ''))}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${errors.length ? `<h3 style="margin-top:16px">확인이 필요한 줄</h3><ul class="small">${errors.map(x => `<li>${esc(x.chapter)} ${esc(x.name)} — ${esc(x.message)}</li>`).join('')}</ul>` : ''}
    ${skipped.length ? `<details class="more"><summary>건너뛴 회원 ${skipped.length}명</summary><ul class="small">${skipped.map(x => `<li>${esc(x.chapter)} ${esc(x.name)}${x.loginId ? ' (' + esc(x.loginId) + ')' : ''}</li>`).join('')}</ul></details>` : ''}`, { wide: true });
}
function issuedSheet(title, r) {
  sheet(title, `<p>이 화면을 닫으면 다시 볼 수 없습니다. 회원에게 직접 전달하십시오.</p>
    <dl class="kv" style="margin:14px 0;font-size:17px"><dt>아이디</dt><dd class="num"><b>${esc(r.loginId)}</b></dd><dt>임시 비밀번호</dt><dd class="num"><b>${esc(r.password)}</b></dd></dl>
    <p class="small mute">첫 로그인 때 아이디와 비밀번호를 새로 정하게 됩니다.</p>
    <div class="acts"><button class="btn" data-act="copy-text" data-text="${esc('아이디: ' + r.loginId + '\n임시 비밀번호: ' + r.password)}">${ic('copy')}복사</button><button class="btn pri" data-act="close-sheet">확인</button></div>`);
}

/* ============================== receipts ============================== */
function viewReceipts() {
  if (!S.receipts) return '<div class="spin" role="status"></div>';
  const r = S.receipts, mineOnly = !S.me.isSuper && !['chapter', 'central'].includes((S.me.member || {}).role);
  const list = r.receipts.filter(x => !S.rfilt || x.status === S.rfilt);
  const sum = st => r.receipts.filter(x => x.status === st).reduce((a, x) => a + x.amount, 0);
  return `<div class="sect-h"><h2>영수증 청구</h2><div class="row">
      ${isMember() ? `<button class="btn pri" data-act="r-new">${ic('plus')}청구하기</button>` : ''}
      <a class="btn sm" href="${P}/receipts.csv" download>${ic('download')}CSV</a></div></div>
    <p class="lead-text">${mineOnly ? '내가 올린 청구만 표시됩니다.' : S.me.isSuper ? '모든 지부의 청구입니다. 승인·반려·지급 완료는 대표자와 관리자만 처리할 수 있습니다.' : '내 지부의 청구가 표시됩니다. 승인은 대표자가 합니다.'}</p>
    <div class="stats">${Object.entries(RECEIPT_ST).map(([k, [l]]) => `<button class="stat" style="text-align:left;cursor:pointer;font:inherit;${S.rfilt === k ? 'border-color:var(--teal);box-shadow:inset 0 0 0 1px var(--teal)' : ''}" data-act="r-filter" data-v="${k}" aria-pressed="${S.rfilt === k}">
      <div class="n num" style="font-size:22px">${won(sum(k))}</div><div class="l">${l} ${r.receipts.filter(x => x.status === k).length}건</div></button>`).join('')}</div>
    ${S.rfilt ? `<p class="small" style="margin-bottom:10px">${RECEIPT_ST[S.rfilt][0]}만 보는 중 · <button class="btn sm ghost" data-act="r-filter" data-v="">전체 보기</button></p>` : ''}
    ${list.length ? `<div class="sess-grid">${list.map(receiptCard).join('')}</div>` : '<div class="card empty">청구가 없습니다.</div>'}`;
}
function receiptCard(x) {
  const [l, cls] = RECEIPT_ST[x.status], mine = isMember() && x.memberId === S.me.member.id, sup = S.me.isSuper;
  const act = (a, label, c = '') => `<button class="btn sm ${c}" data-act="r-decide" data-a="${a}" data-id="${esc(x.id)}">${label}</button>`;
  return `<article class="card receipt"><div class="spread"><span class="chip ${cls}">${l}</span><span class="small mute">${esc(x.usedOn)}</span></div>
    <div class="amt num">${won(x.amount)}</div>
    <p><b>${esc(x.purpose)}</b> · ${esc(x.vendor)}</p>
    <p class="small mute">${esc(x.memberName)} · ${esc(x.chapter || '중앙')}${x.bank ? ' · ' + esc(x.bank) : ''}</p>
    ${x.memo ? `<p class="small preline">${esc(x.memo)}</p>` : ''}
    ${x.status === 'rejected' && x.rejectReason ? `<p class="notice">반려 사유: ${esc(x.rejectReason)}</p>` : ''}
    ${x.decidedBy ? `<p class="small mute">${x.status === 'rejected' ? '반려' : '승인'}: ${esc(x.decidedBy)} · ${fFull(x.decidedAt)}${x.paidAt ? ` · 지급 ${fFull(x.paidAt)}` : ''}</p>` : ''}
    <div class="acts" style="margin-top:4px">${x.fileUrl ? `<button class="btn sm" data-act="r-photo" data-url="${esc(x.fileUrl)}">영수증 보기</button>` : ''}
      ${(mine || sup) && ['pending', 'rejected'].includes(x.status) ? `<button class="btn sm" data-act="r-edit" data-id="${esc(x.id)}">${ic('edit')}수정</button><button class="btn sm ghost danger" data-act="r-del" data-id="${esc(x.id)}">취소</button>` : ''}
      ${sup && ['pending', 'rejected'].includes(x.status) ? act('approve', '승인', 'pri') : ''}
      ${sup && ['pending', 'approved'].includes(x.status) ? act('reject', '반려') : ''}
      ${sup && x.status === 'approved' ? act('paid', '지급 완료', 'pri') : ''}
      ${sup && ['approved', 'rejected', 'paid'].includes(x.status) ? act('reopen', '대기로 되돌리기', 'ghost') : ''}</div></article>`;
}
function receiptForm(x) {
  const isNew = !x; x = x || {};
  sheet(isNew ? '영수증 청구' : '청구 수정', `<form data-form="receipt" novalidate><input type="hidden" name="id" value="${esc(x.id || '')}">
    <input type="hidden" name="fileId" value="${esc(x.fileId || '')}">
    <div class="grid2"><label class="f"><span>사용일</span><input type="date" name="usedOn" value="${esc(x.usedOn || kp(now()).year + '-' + kp(now()).month + '-' + kp(now()).day)}" required></label>
      <label class="f"><span>금액 (원)</span><input type="number" name="amount" min="1" step="1" inputmode="numeric" value="${esc(x.amount || '')}" required></label></div>
    <label class="f"><span>사용처</span><input name="vendor" value="${esc(x.vendor || '')}" placeholder="예: OO문구" required></label>
    <label class="f"><span>행사·용도</span><input name="purpose" value="${esc(x.purpose || '')}" placeholder="예: 지부모임 5회차 다과" required></label>
    <label class="f"><span>입금받을 계좌 (선택)</span><input name="bank" value="${esc(x.bank || '')}" placeholder="은행 · 계좌번호 · 예금주"></label>
    <label class="f"><span>메모 (선택)</span><textarea name="memo">${esc(x.memo || '')}</textarea></label>
    <label class="f"><span>영수증 사진</span><input type="file" accept="image/*" data-chg="r-file"><p class="help" id="r-file-msg">${x.fileId ? '올린 사진이 있습니다. 바꾸려면 새로 선택하십시오.' : 'JPG·PNG 10MB 이하. 사진은 청구자, 운영진, 대표자만 볼 수 있습니다.'}</p></label>
    <button class="btn pri block" type="submit">${isNew ? '청구하기' : '저장 (다시 승인 대기)'}</button></form>`, { wide: true });
}

/* ============================== meetings, agendas, docs ============================== */
const POST_TITLE = { meetings: '회의 공지', agendas: '안건지', docs: '운영 자료실' };
function scopeOptions(val) {
  const all = S.me.isSuper || (S.me.member && S.me.member.role === 'central');
  const opts = [`<option value="">운영진 전체</option>`];
  for (const c of chapters()) if (all || (S.me.member && c.id === S.me.member.chapterId)) opts.push(`<option value="${c.id}" ${String(val) === String(c.id) ? 'selected' : ''}>${esc(c.name)} 운영진</option>`);
  return opts.join('');
}
function viewPosts(kind) {
  const d = S.posts[kind];
  if (!d) return '<div class="spin" role="status"></div>';
  const lead = { meetings: '운영진 회의 일정과 장소를 알리고 참석 여부를 모읍니다.', agendas: '회의마다 안건, 결정 사항, 후속 담당자를 남깁니다.', docs: '운영 매뉴얼, 양식, 기획안 링크를 모아 둡니다.' }[kind];
  const t = now();
  let body;
  if (kind === 'meetings') {
    const up = d.posts.filter(p => p.startsAt >= t - 3 * HOUR).sort((a, b) => a.startsAt - b.startsAt), past = d.posts.filter(p => p.startsAt < t - 3 * HOUR);
    body = (up.length ? `<div class="sess-grid">${up.map(meetingCard).join('')}</div>` : '<div class="card empty">예정된 회의가 없습니다.</div>')
      + (past.length ? `<details class="more"><summary>지난 회의 ${past.length}개</summary><div class="sess-grid">${past.map(meetingCard).join('')}</div></details>` : '');
  } else if (kind === 'agendas') body = d.posts.length ? `<div class="stack-y">${d.posts.map(agendaCard).join('')}</div>` : '<div class="card empty">아직 안건지가 없습니다.</div>';
  else body = d.posts.length ? `<div class="list">${d.posts.map(docRow).join('')}</div>` : '<div class="card empty">아직 자료가 없습니다.</div>';
  return `<div class="sect-h"><h2>${POST_TITLE[kind]}</h2><button class="btn pri" data-act="post-new" data-k="${kind}">${ic('plus')}${kind === 'docs' ? '자료 추가' : kind === 'agendas' ? '안건지 작성' : '회의 공지'}</button></div>
    <p class="lead-text">${lead}</p>${body}`;
}
const editBtns = (kind, p) => (p.mine || S.me.isSuper || (S.me.member && S.me.member.role === 'central'))
  ? `<button class="btn sm" data-act="post-edit" data-k="${kind}" data-id="${esc(p.id)}">${ic('edit')}수정</button>` : '';
function meetingCard(p) {
  const counts = { yes: 0, no: 0, maybe: 0 }; for (const r of p.rsvps || []) counts[r.answer]++;
  const names = a => (p.rsvps || []).filter(r => r.answer === a).map(r => r.name).join(', ');
  const btn = (a, l) => `<button class="btn sm" data-act="rsvp" data-id="${esc(p.id)}" data-v="${a}" aria-pressed="${p.myAnswer === a}">${l}</button>`;
  return `<article class="card sess"><div class="spread"><div class="row" style="gap:6px">${scopeChip(p.chapterId)}</div><span class="small mute">${esc(p.author)}</span></div>
    <h3>${esc(p.title)}</h3><p class="meta">${ic('clock')}<span>${fFull(p.startsAt)}</span></p>
    ${p.place ? `<p class="meta">${ic('pin')}<span>${esc(p.place)}</span></p>` : ''}
    ${p.link ? `<p class="meta">${ic('link')}<a href="${esc(p.link)}" target="_blank" rel="noopener">온라인 회의 링크</a></p>` : ''}
    ${p.body ? `<p class="notice preline">${esc(p.body)}</p>` : ''}
    ${isMember() ? `<div class="rsvp" role="group" aria-label="참석 여부">${btn('yes', '참석')}${btn('maybe', '미정')}${btn('no', '불참')}</div>` : ''}
    <p class="who-list">참석 ${counts.yes} · 미정 ${counts.maybe} · 불참 ${counts.no}${names('yes') ? `<br>참석: ${esc(names('yes'))}` : ''}${names('no') ? `<br>불참: ${esc(names('no'))}` : ''}</p>
    <div class="acts">${editBtns('meetings', p)}</div></article>`;
}
function agendaCard(p) {
  return `<article class="card"><div class="spread"><div class="row" style="gap:6px">${scopeChip(p.chapterId)}${p.meetingDate ? `<span class="chip">${esc(p.meetingDate)}</span>` : ''}</div><span class="small mute">${esc(p.author)}</span></div>
    <h3 style="margin-top:8px">${esc(p.title)}</h3>${p.body ? `<p class="small preline" style="margin-top:6px">${esc(p.body)}</p>` : ''}
    ${p.items && p.items.length ? `<div class="tbl-wrap"><table class="agenda-items"><thead><tr><th>안건</th><th>발의</th><th>내용</th><th>결정 사항</th><th>담당 · 기한</th></tr></thead><tbody>
      ${p.items.map((it, i) => `<tr><td><b>${i + 1}. ${esc(it.title)}</b></td><td>${esc(it.proposer)}</td><td class="preline">${esc(it.detail)}</td><td class="preline">${esc(it.decision)}</td><td>${esc(it.owner)}${it.due ? '<br><span class="small mute">' + esc(it.due) + '</span>' : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="acts">${editBtns('agendas', p)}<button class="btn sm ghost" data-act="agenda-copy" data-id="${esc(p.id)}">${ic('copy')}텍스트로 복사</button></div></article>`;
}
function docRow(p) {
  return `<div class="li" style="grid-template-columns:minmax(0,1fr) auto"><div><div class="row" style="gap:6px">${p.link ? `<a class="t" href="${esc(p.link)}" target="_blank" rel="noopener">${esc(p.title)}</a>` : `<span class="t">${esc(p.title)}</span>`}${scopeChip(p.chapterId)}</div>
    ${p.body ? `<div class="s preline">${esc(p.body)}</div>` : ''}<div class="s">${esc(p.author)} · ${fMD(p.createdAt)}</div></div><div class="r">${editBtns('docs', p)}</div></div>`;
}
function agendaItemRow(it = {}) {
  return `<div class="item-row"><div class="grid2"><label class="f"><span>안건</span><input name="it-title" value="${esc(it.title || '')}"></label>
    <label class="f"><span>발의자</span><input name="it-proposer" value="${esc(it.proposer || '')}"></label></div>
    <label class="f"><span>내용</span><textarea name="it-detail" style="min-height:64px">${esc(it.detail || '')}</textarea></label>
    <label class="f"><span>결정 사항</span><textarea name="it-decision" style="min-height:64px">${esc(it.decision || '')}</textarea></label>
    <div class="grid2"><label class="f"><span>후속 담당자</span><input name="it-owner" value="${esc(it.owner || '')}"></label><label class="f"><span>기한</span><input name="it-due" value="${esc(it.due || '')}" placeholder="예: 12/20"></label></div>
    <button type="button" class="btn sm ghost danger" data-act="item-del">이 안건 빼기</button></div>`;
}
function postForm(kind, p) {
  const isNew = !p; p = p || {};
  let fields = '';
  if (kind === 'meetings') fields = `<label class="f"><span>일시</span><input type="datetime-local" name="startsAt" value="${p.startsAt ? toInput(p.startsAt) : ''}" required></label>
    <div class="grid2"><label class="f"><span>장소</span><input name="place" value="${esc(p.place || '')}"></label><label class="f"><span>온라인 회의 링크 (선택)</span><input name="link" value="${esc(p.link || '')}" placeholder="https://"></label></div>
    <label class="f"><span>내용</span><textarea name="body" placeholder="안건 요약, 준비물 등">${esc(p.body || '')}</textarea></label>`;
  else if (kind === 'agendas') fields = `<label class="f"><span>회의 날짜</span><input type="date" name="meetingDate" value="${esc(p.meetingDate || '')}"></label>
    <label class="f"><span>개요 (선택)</span><textarea name="body" style="min-height:64px">${esc(p.body || '')}</textarea></label>
    <div id="items">${(p.items && p.items.length ? p.items : [{}]).map(agendaItemRow).join('')}</div>
    <button type="button" class="btn sm" data-act="item-add" style="margin-bottom:14px">${ic('plus')}안건 추가</button>`;
  else fields = `<label class="f"><span>링크</span><input name="link" value="${esc(p.link || '')}" placeholder="구글 드라이브, 노션 등 https:// 주소"></label>
    <label class="f"><span>설명</span><textarea name="body">${esc(p.body || '')}</textarea></label>`;
  sheet((isNew ? '' : '수정 · ') + POST_TITLE[kind], `<form data-form="post" data-k="${kind}" novalidate><input type="hidden" name="id" value="${esc(p.id || '')}">
    <div class="grid2"><label class="f"><span>대상</span><select name="chapterId">${scopeOptions(p.chapterId == null ? '' : p.chapterId)}</select></label>
      <label class="f"><span>제목</span><input name="title" value="${esc(p.title || '')}" required></label></div>
    ${fields}
    <div class="spread">${isNew ? '<span></span>' : `<button type="button" class="btn danger" data-act="post-del" data-k="${kind}" data-id="${esc(p.id)}">삭제</button>`}<button class="btn pri" type="submit">저장</button></div></form>`, { wide: true });
}

/* ============================== portal settings ============================== */
function viewSettings() {
  const s = S.settings;
  if (!s) return '<div class="spin" role="status"></div>';
  const a = s.attendance, members = S.members ? S.members.members : [];
  const pres = members.find(m => m.id === s.presidentId);
  const q = normName(S.presQ);
  const cands = q ? members.filter(m => m.name.includes(q)).slice(0, 8) : [];
  return `<div class="cols2">
    <section class="card"><h3>대표자</h3>
      <p class="small mute" style="margin:6px 0 12px">대표자는 관리자와 같은 모든 권한을 가집니다. 대표자를 바꾸면 이전 대표자는 즉시 권한을 상실합니다. 관리자 계정은 대표자와 관계없이 항상 모든 권한을 가집니다.</p>
      <p>현재 대표자: <b>${pres ? esc(pres.name) + ' (' + esc(chName(pres.chapterId)) + ')' : '지정 안 됨'}</b></p>
      <div class="row" style="margin-top:12px;flex-wrap:nowrap"><input type="search" placeholder="새 대표자 이름 검색" value="${esc(S.presQ)}" data-inp="pres-q" aria-label="대표자 이름 검색"></div>
      ${cands.length ? `<div class="list" style="margin-top:8px">${cands.map(m => `<div class="li" style="grid-template-columns:minmax(0,1fr) auto"><div><b>${esc(m.name)}</b> <span class="small mute">${esc(chName(m.chapterId))} · ${esc(m.school)}</span></div>
        <div><button class="btn sm pri" data-act="set-president" data-id="${esc(m.id)}" ${m.id === s.presidentId ? 'disabled' : ''}>대표자로 지정</button></div></div>`).join('')}</div>` : ''}
      ${pres ? `<button class="btn sm ghost danger" style="margin-top:10px" data-act="set-president" data-id="">대표자 지정 해제</button>` : ''}
    </section>
    <section class="card"><h3>메뉴 관리</h3>
      <p class="small mute" style="margin:6px 0 10px">메뉴를 켜고 끄거나, 볼 수 있는 대상을 정합니다. "권한 받은 회원만"은 회원 명단에서 추가 권한을 준 회원에게만 표시됩니다. 대표자와 관리자는 모든 메뉴를 봅니다.</p>
      <form data-form="tabs"><div class="tbl-wrap"><table class="tabset"><thead><tr><th>메뉴</th><th>사용</th><th>공개 대상</th></tr></thead><tbody>
      ${s.tabList.map(t => { const c = s.tabs[t.id]; return `<tr><td>${esc(t.label)}${t.chapterScoped ? '<br><span class="small mute">지부 운영진은 자기 지부만</span>' : ''}</td>
        <td><input type="checkbox" name="en-${t.id}" ${c.enabled ? 'checked' : ''} ${t.id === 'home' ? 'disabled' : ''} aria-label="${esc(t.label)} 사용"></td>
        <td><select name="ac-${t.id}" aria-label="${esc(t.label)} 공개 대상">${Object.entries(s.accessLabels).map(([k, l]) => `<option value="${k}" ${c.access === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></td></tr>`; }).join('')}
      </tbody></table></div><button class="btn pri" type="submit" style="margin-top:14px">메뉴 설정 저장</button></form>
    </section>
    <form class="card" data-form="att-settings"><h3 style="margin-bottom:14px">수료 기준 · QR</h3>
      <label class="f"><span>정규 일정 수 (분모)</span><input type="number" name="requiredTotal" min="1" max="100" value="${esc(a.requiredTotal)}"><p class="help">지부모임 8 + 연사 강연 1 + MT 1 + 종강 총회 1 = 11. 대학생런은 넣지 않습니다.</p></label>
      <div class="grid2"><label class="f"><span>비율 분자</span><input type="number" name="ratioNum" min="1" max="100" value="${esc(a.ratioNum)}"></label><label class="f"><span>비율 분모</span><input type="number" name="ratioDen" min="1" max="100" value="${esc(a.ratioDen)}"></label></div>
      <p class="small" style="margin:-4px 0 14px">지금 기준: ${a.requiredTotal} × ${a.ratioNum}/${a.ratioDen} → 소수점 버려서 <b>${Math.floor(a.requiredTotal * a.ratioNum / a.ratioDen)}회</b> 이상 출석하면 수료</p>
      <div class="grid2"><label class="f"><span>QR 바뀌는 주기 (초)</span><input type="number" name="qrPeriodSec" min="10" max="600" value="${esc(a.qrPeriodSec)}"></label>
        <label class="f"><span>최근 몇 개까지 인정</span><input type="number" name="qrValidWindows" min="1" max="20" value="${esc(a.qrValidWindows)}"></label></div>
      <button class="btn pri" type="submit">저장</button></form>
    <div class="stack-y">
      <section class="card"><h3>지부와 코드</h3><p class="small mute" style="margin:6px 0 10px">첫 아이디 앞에 붙는 코드입니다. 이미 발급된 아이디는 바뀌지 않습니다.</p>
        <div class="list">${s.chapters.map(c => `<div class="li" style="grid-template-columns:minmax(0,1fr) auto"><div><b>${esc(c.name)}</b> <span class="chip num">${esc(c.code)}</span></div>
          <div><button class="btn sm ghost danger" data-act="ch-del" data-id="${c.id}">삭제</button></div></div>`).join('')}</div>
        <form data-form="chapter" style="margin-top:12px" novalidate><div class="grid2"><label class="f"><span>새 지부 이름</span><input name="name" required></label><label class="f"><span>코드 (영문 1~3자)</span><input name="code" maxlength="3" required></label></div>
          <button class="btn" type="submit">${ic('plus')}지부 추가</button></form></section>
      <section class="card"><h3>포털 주소</h3><p class="small mute" style="margin-top:6px">단톡방에 공유하십시오. 출석 QR을 찍어도 같은 주소로 열립니다.</p>
        <div class="row" style="margin-top:10px;flex-wrap:nowrap"><input readonly value="${esc(baseUrl())}" aria-label="포털 주소"><button class="btn sm" data-act="copy-text" data-text="${esc(baseUrl())}">${ic('copy')}복사</button></div></section>
    </div></div>`;
}
async function saveSettings(patch) {
  const s = S.settings;
  const body = { presidentId: s.presidentId, tabs: s.tabs, attendance: s.attendance, updatedAt: s.updatedAt, ...patch };
  const saved = await api(P + '/settings', { method: 'PUT', body });
  S.settings = { ...S.settings, ...saved };
  S.me = await api(P + '/me');
  toast('저장했습니다.'); render();
}

/* ============================== timers ============================== */
let timers = [];
function stopTimers() { timers.forEach(clearInterval); timers = []; }
function startTimers() {
  stopTimers();
  if (!S.me) return;
  const idle = () => { const ae = document.activeElement; return !document.hidden && !document.getElementById('sheet') && !(ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName)); };
  if (S.qrSid) {
    pollQr();
    timers.push(setInterval(pollQr, 3000));
    timers.push(setInterval(() => {
      const el = document.getElementById('qrcd'); if (!el || !S.qr) return;
      const left = Math.max(0, qrLocalExp - Date.now()), per = (S.qr.period || 30) * 1000;
      el.style.width = (left / per * 100).toFixed(1) + '%';
      if (left <= 0) pollQr();
    }, 250));
  } else if (['home', 'schedule', 'attendance', 'checkin', 'board', 'latemgmt', 'corrmgmt'].includes(S.tab)) {
    timers.push(setInterval(() => { if (idle()) loadTab(S.tab, true); }, S.tab === 'home' ? 45000 : 30000));
  }
}

/* ============================== events ============================== */
function setTab(tab) {
  S.tab = tab; sstore.set('voda_portal_tab', tab);
  render(); window.scrollTo(0, 0); loadTab(tab);
}
const findReceipt = id => S.receipts.receipts.find(x => x.id === id);
const ACT = {
  'close-sheet': () => closeSheet(),
  'login-mode': b => { S.loginMode = b.dataset.v; S.loginErr = ''; renderLogin(); },
  'logout': () => logout(),
  'account': () => accountSheet(),
  'refresh': b => busy(b, () => loadTab(S.tab)),
  'tab': b => { closeMenu(false); setTab(b.dataset.v); },
  'sec': b => { const sec = menuTree().find(x => x.id === b.dataset.v); if (sec) setTab(sec.groups[0].items[0].id); },
  'menu-open': () => openMenu(),
  'menu-close': () => closeMenu(),
  'menu-sec': b => openMenu(b.dataset.v),
  'go-late': b => { S.lateSid = b.dataset.s; setTab('late'); },
  'ics': () => download('VODA-일정.ics', buildIcs(S.dash.events), 'text/calendar;charset=utf-8'),
  'scan': () => openScanner(),
  'retry-check': b => doCheckIn(b.dataset.s, b.dataset.c),
  'late-cancel': b => busy(b, async () => { await api(P + '/late/' + encodeURIComponent(b.dataset.s), { method: 'DELETE' }); toast('지각 사유를 취소했습니다.'); await loadTab('late'); }),
  'copy-text': b => copyText(b.dataset.text),
  // attendance management
  'qr-open': b => { S.qrSid = b.dataset.s; S.qr = null; qrLastCode = ''; renderQr(); },
  'qr-close': () => { S.qrSid = null; S.qr = null; stopTimers(); render(); loadTab(S.tab); },
  'board-for': b => { const e = S.adm.eById.get(b.dataset.s); S.filt.ch = e && e.chapterId != null ? String(e.chapterId) : ''; setTab('board'); },
  'cell': b => cellSheet(b.dataset.s, b.dataset.p),
  'set-att': b => busy(b, async () => {
    const r = document.getElementById('att-reason');
    await api(P + '/manage/attendance', { method: 'PUT', body: { eventId: b.dataset.s, memberId: b.dataset.p, status: b.dataset.v, reason: r ? r.value : '' } });
    closeSheet(); toast('출결을 변경했습니다.'); await loadTab(S.tab);
  }),
  'csv': () => {
    const csv = '\ufeff' + boardRows().map(r => r.map(x => { const v = String(x ?? ''); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',')).join('\r\n');
    download(`VODA-출결-${fMD(now()).replace('/', '-')}.csv`, csv, 'text/csv;charset=utf-8');
  },
  'copy-board': () => copyText(boardRows().map(r => r.join('\t')).join('\n'), '표를 복사했습니다. 엑셀이나 구글 시트에 붙여넣으십시오.'),
  'edit-all': b => { const e = S.adm.eById.get(S.edit.sid), q = normName(S.edit.q || ''); for (const m of S.adm.members.filter(m => pApplies(e, m) && (!q || m.name.includes(q)))) { if (editState(e, m) === b.dataset.v) delete S.edit.draft[m.id]; else S.edit.draft[m.id] = b.dataset.v; } render(); },
  'edit-reset': () => { S.edit.draft = {}; render(); },
  'imp-src': b => { S.impSrc = b.dataset.v; render(); },
  'imp-reset': () => { S.imp = null; render(); },
  'imp-preview': b => busy(b, async () => { S.imp.preview = await api(P + '/manage/att-import', { method: 'POST', body: impBody(true) }); render(); }),
  'imp-apply': async b => {
    const p = S.imp.preview;
    if (!await ask(`출결 ${p.summary.changes}건${p.summary.created ? `과 새 일정 ${p.summary.created}개` : ''}를 반영하시겠습니까? 변경 이력에 기록되며, 반영 후에는 출결표나 출석 직접 수정에서 되돌릴 수 있습니다.`, '반영')) return;
    await busy(b, async () => { S.imp.preview = await api(P + '/manage/att-import', { method: 'POST', body: impBody(false) }); toast(`출결 ${S.imp.preview.summary.changes}건을 반영했습니다.`); const d = await api(P + '/manage/overview'); S.adm = indexAdm(d); render(); });
  },
  'go-corr': b => { S.corrSid = b.dataset.s; setTab('correction'); },
  'corr-cancel': b => busy(b, async () => { await api(P + '/att-changes/' + encodeURIComponent(b.dataset.id), { method: 'DELETE' }); toast('정정 신청을 취소했습니다.'); await loadTab('correction'); }),
  'corr-ok': b => busy(b, async () => { await api(P + '/manage/att-changes/' + encodeURIComponent(b.dataset.id), { method: 'POST', body: { approve: true } }); toast('승인했습니다. 출결에 반영되었습니다.'); await loadTab('corrmgmt'); }),
  'corr-no': b => sheet('반려 사유', `<form data-form="corr-reject" novalidate><input type="hidden" name="id" value="${esc(b.dataset.id)}"><label class="f"><span>사유 (회원에게 표시)</span><textarea name="note" required autofocus maxlength="300" placeholder="예: 해당 시간 출석 확인이 되지 않습니다."></textarea></label><button class="btn pri block" type="submit">반려</button></form>`),
  'late-ok': b => busy(b, async () => { await api(P + '/manage/late/' + encodeURIComponent(b.dataset.id), { method: 'POST', body: { approve: true } }); toast('승인했습니다. 출석으로 처리되었습니다.'); await loadTab('latemgmt'); }),
  'late-no': b => busy(b, async () => { await api(P + '/manage/late/' + encodeURIComponent(b.dataset.id), { method: 'POST', body: { approve: false } }); toast('반려했습니다.'); await loadTab('latemgmt'); }),
  'sess-new': () => sessForm(null),
  'sess-edit': b => sessForm(S.adm.eById.get(b.dataset.s)),
  'sess-del': async b => {
    const e = S.adm.eById.get(b.dataset.s), c = sessCount(e);
    if (!await ask(`"${e.title}" 일정을 삭제하시겠습니까?${c.n ? ` 출석 기록 ${c.n}건도 함께 삭제됩니다.` : ''}`, '삭제', true)) return;
    await busy(null, async () => { await api(`${P}/manage/events/${encodeURIComponent(e.id)}?updatedAt=${e.updatedAt}`, { method: 'DELETE' }); toast('일정을 삭제했습니다.'); await loadTab('events'); });
  },
  'here': b => busy(b, async () => {
    try { const l = await getLoc(); document.getElementById('f-coord').value = l.lat.toFixed(6) + ', ' + l.lng.toFixed(6); toast(`현재 위치를 입력했습니다 (오차 약 ${Math.round(l.acc)}m)`); }
    catch (e) { toast(e.message + ' — 좌표를 직접 입력해 주십시오.', 'err'); }
  }),
  // members
  'm-new': () => memberForm(null),
  'm-edit': b => memberForm(S.members.members.find(m => m.id === b.dataset.id)),
  'm-import': () => importSheet(),
  'copy-issued': () => copyText((S.lastIssued || []).map(x => [x.chapter, x.name, x.loginId].join('\t')).join('\n'), '아이디 목록을 복사했습니다.'),
  'm-reset': async b => {
    if (!await ask('임시 비밀번호를 발급하시겠습니까? 이 회원은 다음 로그인 때 아이디와 비밀번호를 새로 정해야 합니다.', '발급')) return;
    await busy(null, async () => { const r = await api(`${P}/members/${encodeURIComponent(b.dataset.id)}/reset`, { method: 'POST' }); issuedSheet('임시 비밀번호', r); await loadTab('members'); });
  },
  'm-del': async b => {
    const m = S.members.members.find(x => x.id === b.dataset.id);
    if (!await ask(`${m.name} 님을 명단에서 삭제하시겠습니까? 출석 기록도 함께 삭제됩니다.`, '삭제', true)) return;
    await busy(null, async () => { await api(`${P}/members/${encodeURIComponent(m.id)}?updatedAt=${m.updatedAt}`, { method: 'DELETE' }); toast('삭제했습니다.'); await loadTab('members'); });
  },
  // receipts
  'r-new': () => receiptForm(null),
  'r-edit': b => receiptForm(findReceipt(b.dataset.id)),
  'r-filter': b => { S.rfilt = b.dataset.v === S.rfilt ? '' : b.dataset.v; render(); },
  'r-photo': b => sheet('영수증', `<img src="${esc(b.dataset.url)}" alt="영수증 사진" style="max-width:100%;border-radius:12px">`, { wide: true }),
  'r-del': async b => {
    const x = findReceipt(b.dataset.id);
    if (!await ask('이 청구를 취소하시겠습니까? 올린 영수증 사진도 삭제됩니다.', '청구 취소', true)) return;
    await busy(null, async () => { await api(`${P}/receipts/${encodeURIComponent(x.id)}?updatedAt=${x.updatedAt}`, { method: 'DELETE' }); toast('청구를 취소했습니다.'); await loadTab('receipts'); });
  },
  'r-decide': async b => {
    const x = findReceipt(b.dataset.id), action = b.dataset.a;
    if (action === 'reject') {
      sheet('반려 사유', `<form data-form="reject" novalidate><input type="hidden" name="id" value="${esc(x.id)}"><label class="f"><span>사유</span><textarea name="reason" required autofocus maxlength="300" placeholder="예: 영수증 사진이 흐립니다. 다시 첨부해 주십시오."></textarea></label><button class="btn pri block" type="submit">반려</button></form>`);
      return;
    }
    const label = { approve: '승인하시겠습니까?', paid: '지급 완료로 표시하시겠습니까?', reopen: '승인 대기로 되돌리시겠습니까?' }[action];
    if (!await ask(`${x.memberName} · ${won(x.amount)} 청구를 ${label}`, '확인')) return;
    await busy(null, async () => { await api(`${P}/receipts/${encodeURIComponent(x.id)}/decide`, { method: 'POST', body: { action, updatedAt: x.updatedAt } }); toast('처리했습니다.'); await loadTab('receipts'); });
  },
  // staff posts
  'post-new': b => postForm(b.dataset.k, null),
  'post-edit': b => postForm(b.dataset.k, S.posts[b.dataset.k].posts.find(p => p.id === b.dataset.id)),
  'post-del': async b => {
    const k = b.dataset.k, p = S.posts[k].posts.find(x => x.id === b.dataset.id);
    if (!await ask(`"${p.title}"을(를) 삭제하시겠습니까?`, '삭제', true)) return;
    await busy(null, async () => { await api(`${P}/posts/${k}/${encodeURIComponent(p.id)}?updatedAt=${p.updatedAt}`, { method: 'DELETE' }); toast('삭제했습니다.'); await loadTab(k); });
  },
  'item-add': () => { document.getElementById('items').insertAdjacentHTML('beforeend', agendaItemRow()); },
  'item-del': b => { const row = b.closest('.item-row'); if (row) row.remove(); },
  'agenda-copy': b => {
    const p = S.posts.agendas.posts.find(x => x.id === b.dataset.id);
    const lines = [`[${p.title}]${p.meetingDate ? ' ' + p.meetingDate : ''}`, p.body, ...p.items.map((it, i) => `${i + 1}. ${it.title}${it.proposer ? ' (발의: ' + it.proposer + ')' : ''}\n   내용: ${it.detail || '-'}\n   결정: ${it.decision || '-'}\n   담당: ${it.owner || '-'}${it.due ? ' / 기한 ' + it.due : ''}`)];
    copyText(lines.filter(Boolean).join('\n'), '안건지를 복사했습니다.');
  },
  'rsvp': b => busy(b, async () => { await api(`${P}/posts/meetings/${encodeURIComponent(b.dataset.id)}/rsvp`, { method: 'PUT', body: { answer: b.dataset.v } }); await loadTab('meetings'); }),
  // settings
  'set-president': async b => {
    const id = b.dataset.id || null;
    const m = id && S.members.members.find(x => x.id === id);
    if (!await ask(m ? `${m.name} 님을 대표자로 지정하시겠습니까? 현재 대표자는 대표자 권한을 상실합니다.` : '대표자 지정을 해제하시겠습니까?', '확인', true)) return;
    await busy(null, async () => { S.presQ = ''; await saveSettings({ presidentId: id }); await loadTab('settings'); });
  },
  'ch-del': async b => {
    if (!await ask('이 지부를 삭제하시겠습니까? 소속 회원이나 일정이 있으면 지울 수 없습니다.', '삭제', true)) return;
    await busy(null, async () => { await api(`${P}/chapters/${b.dataset.id}`, { method: 'DELETE' }); S.me = await api(P + '/me'); await loadTab('settings'); });
  }
};
let pendingFile = null;
const FORM = {
  login: (f, fd) => doLogin(String(fd.get('user') || ''), String(fd.get('pw') || '')),
  setup: async (f, fd) => {
    if (fd.get('pw') !== fd.get('pw2')) throw new Error('새 비밀번호가 서로 다릅니다.');
    await api(P + '/account/setup', { method: 'POST', body: { loginId: String(fd.get('loginId') || '').trim(), password: fd.get('pw') } });
    toast('계정을 설정했습니다.'); await boot();
  },
  account: async (f, fd) => {
    const r = await api(P + '/account/setup', { method: 'POST', body: { loginId: String(fd.get('loginId') || '').trim(), password: fd.get('pw'), currentPassword: fd.get('cur') } });
    closeSheet(); toast(`변경했습니다. 아이디: ${r.loginId}`); S.me = await api(P + '/me'); render();
  },
  late: async (f, fd) => {
    await api(P + '/late', { method: 'POST', body: { eventId: fd.get('sid'), reason: fd.get('reason'), eta: fd.get('eta') || '' } });
    S.lateSid = fd.get('sid'); toast('운영진에게 제출했습니다. 확인되면 출석으로 처리됩니다.'); await loadTab('late');
  },
  attedit: async (f, fd) => {
    const items = Object.entries(S.edit.draft).map(([memberId, status]) => ({ memberId, status }));
    if (!items.length) return;
    const r = await api(P + '/manage/attendance/bulk', { method: 'PUT', body: { eventId: S.edit.sid, items, reason: String(fd.get('reason') || '').trim() } });
    S.edit.draft = {}; toast(`출결 ${r.changed}건을 저장했습니다.`); await loadTab('attedit');
  },
  'imp-file': async (f, fd) => {
    const file = fd.get('file'); if (!file || !file.name) throw new Error('파일을 선택해 주십시오.');
    const form = new FormData(); form.append('file', file);
    impLoad(await api(P + '/manage/att-import/parse', { method: 'POST', form }), file.name); S.impFile = file; render();
  },
  'imp-url': async (f, fd) => { const url = String(fd.get('url') || '').trim(); impLoad(await api(P + '/manage/att-import/parse', { method: 'POST', body: { url } }), '구글 시트'); render(); },
  'imp-text': async (f, fd) => { impLoad(await api(P + '/manage/att-import/parse', { method: 'POST', body: { text: String(fd.get('text') || '') } }), '붙여넣은 표'); render(); },
  corr: async (f, fd) => {
    if (!String(fd.get('reason') || '').trim()) throw new Error('정정 사유를 작성해 주십시오.');
    await api(P + '/att-changes', { method: 'POST', body: { eventId: fd.get('sid'), to: fd.get('to') || 'present', reason: String(fd.get('reason') || '').trim() } });
    S.corrSid = null; toast('정정 신청을 제출했습니다. 운영진이 확인합니다.'); await loadTab('correction');
  },
  'corr-reject': async (f, fd) => {
    await api(P + '/manage/att-changes/' + encodeURIComponent(fd.get('id')), { method: 'POST', body: { approve: false, note: String(fd.get('note') || '').trim() } });
    closeSheet(); toast('반려했습니다.'); await loadTab('corrmgmt');
  },
  sess: async (f, fd) => {
    const coord = String(fd.get('coord') || '').trim();
    let lat = null, lng = null;
    if (coord) { const m = coord.match(/(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)/); if (!m) throw new Error('좌표는 "37.5557, 127.0453"처럼 위도, 경도로 입력해 주십시오.'); lat = +m[1]; lng = +m[2]; }
    const id = fd.get('id') || null, cur = id ? S.adm.eById.get(id) : null;
    const base = {
      kind: fd.get('kind'), title: String(fd.get('title') || '').trim(), chapterId: fd.get('chapter_id') ? +fd.get('chapter_id') : null,
      startsAt: fromInput(fd.get('starts_at')), endsAt: fromInput(fd.get('ends_at')),
      placeName: fd.get('place_name') || '', address: fd.get('address') || '', lat, lng,
      radius_m: +fd.get('radius_m') || 200, requireLocation: !!fd.get('require_location'),
      open_before_min: +fd.get('open_before_min') || 0, close_after_min: +fd.get('close_after_min') || 0,
      required: !!fd.get('required'), notice: fd.get('notice') || ''
    };
    if (!base.startsAt || !base.endsAt) throw new Error('시작·종료 시간을 입력해 주십시오.');
    if (id) {
      await api(`${P}/manage/events/${encodeURIComponent(id)}`, { method: 'PUT', body: { ...base, updatedAt: cur.updatedAt } });
      closeSheet(); toast('저장했습니다.'); return loadTab('events');
    }
    const rep = Math.min(20, Math.max(1, +fd.get('repeat') || 1));
    for (let i = 0; i < rep; i++) {
      const o = { ...base };
      if (rep > 1) { o.title = `${base.title} ${i + 1}회차`; o.startsAt = base.startsAt + i * WEEK; o.endsAt = base.endsAt + i * WEEK; }
      await api(P + '/manage/events', { method: 'POST', body: o });
    }
    closeSheet(); toast(rep > 1 ? `일정 ${rep}개를 생성했습니다.` : '저장했습니다.'); await loadTab('events');
  },
  member: async (f, fd) => {
    const id = fd.get('id'), cur = id ? S.members.members.find(m => m.id === id) : null;
    const body = { name: fd.get('name'), chapterId: fd.get('chapterId') ? +fd.get('chapterId') : null, school: fd.get('school') || '', memo: fd.get('memo') || '' };
    if (S.me.isSuper) Object.assign(body, { role: fd.get('role'), title: fd.get('title') || '', grants: fd.getAll('grant') });
    if (cur) { await api(`${P}/members/${encodeURIComponent(id)}`, { method: 'PUT', body: { ...body, updatedAt: cur.updatedAt } }); closeSheet(); toast('저장했습니다.'); }
    else { const r = await api(P + '/members', { method: 'POST', body }); issuedSheet('회원을 추가했습니다', r); }
    await loadTab(S.tab);
  },
  import: async (f, fd) => {
    const rows = parseRoster(String(fd.get('rows') || '')); if (!rows.length) throw new Error('붙여넣은 내용이 없습니다.');
    const r = await api(P + '/members/import', { method: 'POST', body: { rows } });
    importResult(r); await loadTab('members');
  },
  receipt: async (f, fd) => {
    const id = fd.get('id'), cur = id ? findReceipt(id) : null;
    let fileId = fd.get('fileId') || null;
    if (pendingFile) {
      const form = new FormData(); form.append('file', pendingFile, pendingFile.name || 'receipt.jpg');
      fileId = (await api(P + '/receipt-files', { method: 'POST', form })).id; pendingFile = null;
    }
    const body = { usedOn: fd.get('usedOn'), amount: parseInt(fd.get('amount'), 10), vendor: fd.get('vendor') || '', purpose: fd.get('purpose') || '', bank: fd.get('bank') || '', memo: fd.get('memo') || '', fileId };
    if (!body.amount) throw new Error('금액을 입력해 주십시오.');
    if (cur) await api(`${P}/receipts/${encodeURIComponent(id)}`, { method: 'PUT', body: { ...body, updatedAt: cur.updatedAt } });
    else await api(P + '/receipts', { method: 'POST', body });
    closeSheet(); toast(cur ? '수정했습니다. 다시 승인 대기 중입니다.' : '청구했습니다. 대표자가 확인하면 안내합니다.'); await loadTab('receipts');
  },
  reject: async (f, fd) => {
    const x = findReceipt(fd.get('id'));
    await api(`${P}/receipts/${encodeURIComponent(x.id)}/decide`, { method: 'POST', body: { action: 'reject', reason: fd.get('reason') || '', updatedAt: x.updatedAt } });
    closeSheet(); toast('반려했습니다.'); await loadTab('receipts');
  },
  post: async (f, fd) => {
    const kind = f.dataset.k, id = fd.get('id'), cur = id ? S.posts[kind].posts.find(p => p.id === id) : null;
    const body = { chapterId: fd.get('chapterId') ? +fd.get('chapterId') : null, title: fd.get('title') || '', body: fd.get('body') || '' };
    if (kind === 'meetings') Object.assign(body, { startsAt: fromInput(fd.get('startsAt')), place: fd.get('place') || '', link: fd.get('link') || '' });
    if (kind === 'docs') body.link = fd.get('link') || '';
    if (kind === 'agendas') {
      body.meetingDate = fd.get('meetingDate') || '';
      const g = n => fd.getAll('it-' + n);
      body.items = g('title').map((t, i) => ({ title: t.trim(), proposer: g('proposer')[i], detail: g('detail')[i], decision: g('decision')[i], owner: g('owner')[i], due: g('due')[i] })).filter(it => it.title);
    }
    if (cur) await api(`${P}/posts/${kind}/${encodeURIComponent(id)}`, { method: 'PUT', body: { ...body, updatedAt: cur.updatedAt } });
    else await api(`${P}/posts/${kind}`, { method: 'POST', body });
    closeSheet(); toast('저장했습니다.'); await loadTab(kind);
  },
  tabs: async (f, fd) => {
    const tabs = {};
    for (const t of S.settings.tabList) tabs[t.id] = { enabled: t.id === 'home' ? true : !!fd.get('en-' + t.id), access: fd.get('ac-' + t.id) };
    await saveSettings({ tabs });
  },
  'att-settings': async (f, fd) => {
    const attendance = {}; for (const k of ['requiredTotal', 'ratioNum', 'ratioDen', 'qrPeriodSec', 'qrValidWindows']) attendance[k] = parseInt(fd.get(k), 10);
    await saveSettings({ attendance });
  },
  chapter: async (f, fd) => {
    await api(P + '/chapters', { method: 'POST', body: { name: String(fd.get('name') || '').trim(), code: String(fd.get('code') || '').trim() } });
    S.me = await api(P + '/me'); toast('지부를 추가했습니다.'); await loadTab('settings');
  }
};
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b || !ACT[b.dataset.act]) return;
  if (b.tagName === 'A') return;
  e.preventDefault(); ACT[b.dataset.act](b);
});
document.addEventListener('submit', e => {
  const f = e.target.closest('[data-form]'); if (!f || !FORM[f.dataset.form]) return;
  e.preventDefault();
  const btn = f.querySelector('[type=submit]');
  busy(btn, () => FORM[f.dataset.form](f, new FormData(f)));
});
document.addEventListener('change', e => {
  const el = e.target, k = el.dataset && el.dataset.chg; if (!k) return;
  if (k === 'late-sid') { S.lateSid = el.value; render(); }
  if (k === 'corr-sid') { S.corrSid = el.value; render(); }
  if (k === 'edit-sid') { S.edit = { sid: el.value, draft: {}, q: S.edit.q }; render(); }
  if (k === 'edit-st') { if (el.value === el.dataset.cur) delete S.edit.draft[el.dataset.m]; else S.edit.draft[el.dataset.m] = el.value; render(); }
  if (k && k.startsWith('imp-') && S.imp) {
    const c = el.dataset.c != null ? S.imp.cols.find(x => x.col === +el.dataset.c) : null;
    if (k === 'imp-target') { Object.assign(c, el.value === 'new' ? { ...impGuess(S.imp.headers[c.col]), target: 'new' } : { target: el.value }); if (c.target === 'new' && !c.kind) c.kind = 'etc'; }
    if (k === 'imp-kind') c.kind = el.value;
    if (k === 'imp-on') c.on = el.value;
    if (k === 'imp-per') c.perChapter = el.checked;
    if (k === 'imp-req') c.required = el.checked;
    if (k === 'imp-name') S.imp.nameCol = +el.value;
    if (k === 'imp-ch') S.imp.chapterCol = +el.value;
    if (k === 'imp-school') S.imp.schoolCol = +el.value;
    if (k === 'imp-blank') S.imp.blankAbsent = el.checked;
    if (k === 'imp-sheet' && S.impFile) { const form = new FormData(); form.append('file', S.impFile); form.append('sheet', el.value); busy(null, async () => { impLoad(await api(P + '/manage/att-import/parse', { method: 'POST', form }), S.impFile.name); render(); }); return; }
    S.imp.preview = null; render();
  }
  if (k === 'scan-file') { scanPhoto(el.files && el.files[0]); el.value = ''; }
  if (k === 'filt-ch') { S.filt.ch = el.value; render(); }
  if (k === 'mfilt-ch') { S.mfilt.ch = el.value; render(); }
  if (k === 'r-file') { pendingFile = el.files && el.files[0] || null; const m = document.getElementById('r-file-msg'); if (m && pendingFile) m.textContent = '저장할 때 함께 올라갑니다: ' + pendingFile.name; }
  if (k === 'kind') {
    const f = el.form, req = f.querySelector('[name=required]'), title = f.querySelector('[name=title]');
    req.checked = el.value !== 'run';
    if (!f.querySelector('[name=id]').value) title.value = KINDS[el.value] === '기타' ? '' : KINDS[el.value];
  }
});
let inpTimer = null;
document.addEventListener('input', e => {
  const el = e.target, k = el.dataset && el.dataset.inp; if (!k) return;
  if (k === 'import-preview') {
    const rows = parseRoster(el.value), bad = rows.filter(r => !r.name || r.phone.replace(/\D/g, '').length < 4).length;
    const p = document.getElementById('imp-prev'); if (p) p.textContent = rows.length ? `${rows.length}명 인식${bad ? ` · 이름이나 연락처 확인 필요 ${bad}줄` : ''}` : '';
    return;
  }
  clearTimeout(inpTimer);
  inpTimer = setTimeout(() => {
    const pos = el.selectionStart;
    if (k === 'filt-q') S.filt.q = el.value; else if (k === 'mfilt-q') S.mfilt.q = el.value; else if (k === 'pres-q') S.presQ = el.value; else if (k === 'edit-q') S.edit.q = el.value;
    render();
    const again = document.querySelector(`[data-inp="${k}"]`); if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (er) { } }
  }, 250);
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (document.getElementById('sheet')) { if (!document.querySelector('.sheet-wrap .spin')) closeSheet(); return; }
  closeMenu();
});
// Mega menu: a click on the dimmed backdrop closes it; hovering a section on desktop previews its groups.
document.addEventListener('click', e => { if (e.target.id === 'mega') closeMenu(); });
document.addEventListener('mouseover', e => {
  const b = e.target.closest && e.target.closest('#mega [data-act=menu-sec]');
  if (!b || b.getAttribute('aria-selected') === 'true' || !matchMedia('(hover:hover) and (min-width:761px)').matches) return;
  document.getElementById('mega').outerHTML = megaMenu(menuTree(), b.dataset.v);
  const nb = document.querySelector(`#mega [data-act=menu-sec][data-v="${b.dataset.v}"]`); if (nb) nb.focus({ preventScroll: true });
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.me && !S.me.mustChange && !S.qrSid && !document.getElementById('sheet')) loadTab(S.tab, true); });

/* ============================== start ============================== */
try {
  const u = new URL(location.href), s = u.searchParams.get('s'), c = u.searchParams.get('c');
  if (s && c) {
    S.pending = { s, c, at: Date.now() }; sstore.set('voda_pending', S.pending);
    u.searchParams.delete('s'); u.searchParams.delete('c');
    history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
  }
} catch (e) { }
if (!S.pending) { const p = sstore.get('voda_pending'); if (p && Date.now() - p.at < 10 * MIN) S.pending = p; }
boot();
})();
