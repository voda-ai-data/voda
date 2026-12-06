# VODA — agent instructions

Single source of truth for every coding agent working in this repository
(Claude Code reads it through `CLAUDE.md`; Antigravity, Codex and others read it directly).

## Communication

- Talk to the user in Korean. Write code comments, commit messages and these agent files in English.
- User-facing text in the site (HTML, JS messages, README) stays Korean.
- Report results as three lists: done and verified / done but not verified / not done. Quote real command output for verification claims.

## What this is

A club website for VODA (data-analysis student club). One process serves both the frontend and the API on one origin.

| Layer | Files |
|---|---|
| Backend | `server.py` (FastAPI + SQLite: schema migrations, auth, content, photos, site settings, SEO page metadata, robots/sitemap, static allowlist) |
| Entry points | `run.py` (local run + first admin), `manage.py` (admin CLI), `uvicorn server:app` (deploy) |
| Starter content | `seed.py` + `seed/posts.json` (`manage.py seed`) |
| Visitor UI | `index/about/activities/projects/board/apply.html`, `style.css`, `script.js` (layout, home, board), `content.js` (activities, projects), `api.js` (fetch client) |
| Admin UI | `admin.html`, `admin.js`, `admin.css` |
| Member portal | `portal.py` (APIRouter at `/api/portal`: member accounts, roles, tab permissions, attendance, staff work), `portal/` (SPA mounted at `/portal`) |
| Static sub-apps | `analysis/` (independence-activist network graph, minigame, hidden quiz, research report) |
| Deploy | `deploy/enable-server.sh` (systemd service + daily backup timer + Caddy HTTPS) |
| Tests | `tests/test_backend.py`, `tests/test_portal.py` (pytest, temp DB via `tests/conftest.py`), `tests/*_browser_check.py` (Playwright + installed Chrome; `portal_browser_check.py` honours `PLAYWRIGHT_CHROMIUM_PATH`) |
| Docs | `README.md` (humans, Korean), `docs/` (manual checklist, asset provenance) |

## Commands

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt   # Windows: setup.bat
.venv/bin/python -m pytest -q                                            # Windows: test.bat
.venv/bin/pip install -r requirements-browser.txt                        # browser checks only
.venv/bin/python tests/browser_check.py      # also quiz_browser_check.py, minigame_browser_check.py
VODA_DATA_DIR=/tmp/voda-dev .venv/bin/python run.py                      # local server on 127.0.0.1:8000
```

## Hard rules

1. Never delete, reset, print or commit `data/` (the live SQLite DB, backups, sessions). Run `manage.py backup` before any change that writes to an existing database.
2. Never ask for, type, store or log an admin password. The human runs `manage.py create-admin` (or `run.py` first start) in their own terminal.
3. Tests and browser checks must use a temporary `VODA_DATA_DIR`. `tests/conftest.py` enforces this for pytest; keep it that way.
4. Server deployment, `git push`, DNS, cloud resources and anything that costs money only when the user asks. Follow README section 7 and 7-9.
5. Do not invent or alter the analysis data in `analysis/index.html` (`const DATA`) or the report text. UI/code fixes around them are fine.
6. Do not invent club facts (dates, members, awards, recruitment periods). Ask, or leave it out.

## Backend conventions

- Schema changes: append a function to `MIGRATIONS` in `server.py` and bump `SCHEMA_VERSION`. Never edit a released migration. `init_db()` runs them on startup (FastAPI lifespan) and from every entry point.
- Name columns in every `INSERT`. Items are stored as JSON in `items.data`; list filters use `json_extract` in SQL.
- Writes require the `X-Voda-Request: 1` header and the HttpOnly session cookie; authorization is checked on the server (`Depends(admin)`), never only by hiding buttons.
- Concurrency: every update/delete carries `updatedAt`; mismatch returns 409. Keep this contract when adding endpoints.
- Photos: re-encoded to metadata-free WebP by `encode_webp()`. Deleting a post or removing a photo deletes the photo row when no other post references it.
- Site settings (nav menu, board categories, site description, search verification codes) live in the `settings` table and are edited at `/api/settings`. The Apply page content (status, text, buttons, optional poster photo) is the `apply` row, edited at `/api/pages/apply`; its poster counts as a photo reference in `_referenced_photo_ids()`. Board categories are not hard-coded: validate against `read_settings()`, and never hard-code menu items or category buttons in HTML.
- Public pages are served by `render_page()`, which injects title/description/canonical/Open Graph tags into the `<title>` position. A new public page needs an entry in `PAGE_META` too.
- Public files are an explicit allowlist (`PAGES`, `ASSETS`, `/images`, `/analysis`). Adding a root page or script means adding it there.
- Request body caps live in `GuardMiddleware` (1 MB JSON, 10 MB + 64 KB upload) and in the Caddyfile (`max_size 11MB`); change both together.
- Do not import `server` at module top level in CLI tools before argument parsing (importing it is cheap, but `init_db()` creates files).

## Member portal conventions

- Permission model: the admin account (`admins` table) is absolute; the representative is `settings.portal.presidentId` and has full rights only while assigned; member roles are `member`, `chapter`, `central`. Every tab check runs on the server through `Actor.can(tab)` and chapter scoping through `Actor.scope()`.
- Never store phone numbers. The roster import derives `initial_id` (chapter code + last four digits) and discards the number. Do not commit real roster data; tests use fictional names.
- Members must finish `/api/portal/account/setup` before any other portal call (`ready` dependency returns 403 while `must_change` is set).
- Every attendance change goes through `_apply_att()` / `_log_att()` so `att_log` keeps who changed what and why (sources: qr, staff, late, correction). Keep that when adding a new way to change attendance.
- Sheet import (`/manage/att-import/parse`, `/manage/att-import`) reads .xlsx with the standard library (no openpyxl), CSV, pasted cells or a link-shared Google Sheet (docs.google.com IDs only). Phone-like columns are dropped before anything is returned; keep it that way. Import is preview-first (`dryRun`) and blank cells change nothing unless `blankAbsent`. Members are matched by name (+ chapter); same-name members in one chapter are told apart by the optional `schoolCol` (loose prefix match), otherwise they are reported as unmatched, never guessed.
- The portal menu tree (대분류 > 중분류 > 소분류) is `MENU` in `portal/portal.js`; it only arranges tabs the server returns. A new tab needs an entry in `TABS` (server) and a place in `MENU` (unplaced tabs fall into "기타").
- `portal/portal.js` renders with template strings; every server value passes through `esc()`. This is the one exception to the `textContent` rule below; keep it escaped.
- Portal copy uses formal Korean (합니다체), like the rest of the site.

## Frontend conventions

- Vanilla JS, no build step, no framework. Render server data with `textContent` / `createElement`; never `innerHTML` with data.
- Static files are served with `Cache-Control: no-cache` (ETag revalidation), so no `?v=` cache-busting query strings.
- Images are WebP with `width`/`height` attributes. Convert new PNG/JPEG assets before committing.
- Colors: text and button colors must keep WCAG AA contrast (4.5:1). The brand teal for text/buttons is `--page-teal` (#10837e).
- No emoji as icons, no decorative filler copy, one icon style per page. Mark decorative glyphs `aria-hidden="true"`.
- Mobile width 390px must not scroll horizontally (the browser checks assert this).
- The header "멤버 포털" button is a fixed utility link rendered by `script.js` outside `#site-nav`; menu items themselves still come from settings.

## Before you finish

1. `.venv/bin/python -m pytest -q` passes.
2. If you touched HTML/CSS/JS, run the relevant `tests/*_browser_check.py` and look at a 390px and a 1280px screenshot.
3. Update `README.md` when behavior, commands or deployment change, and this file when a convention changes. Do not keep a running work diary in the repo; history belongs in `git log`.
