#!/usr/bin/env bash
# Run as the Ubuntu account that cloned VODA and created its administrator.
set -euo pipefail

if [[ "$EUID" -eq 0 ]]; then
  echo 'Run this script as your normal SSH user, without sudo.' >&2
  exit 1
fi

site="${1:-}"
if [[ -z "$site" ]]; then
  echo 'Usage: bash deploy/enable-server.sh your-domain.example' >&2
  exit 1
fi
if [[ ! "$site" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ || "$site" != *.* ]]; then
  echo 'A valid lowercase domain name is required.' >&2
  exit 1
fi
port="${VODA_PORT:-8000}"
if [[ ! "$port" =~ ^[0-9]{2,5}$ ]]; then
  echo 'VODA_PORT must be a port number.' >&2
  exit 1
fi

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$app_dir"
if [[ "$app_dir" =~ [[:space:]\%\"\\] ]]; then
  echo 'Install VODA in a path without spaces, percent signs, quotes or backslashes.' >&2
  exit 1
fi
test -x .venv/bin/python || { echo "Missing .venv. See README 7-3." >&2; exit 1; }
command -v caddy >/dev/null || [[ "${VODA_SKIP_CADDY:-0}" == 1 ]] || { echo "Caddy is not installed. See README 7-3." >&2; exit 1; }
test -f data/voda.sqlite3 || { echo "No database yet. Run: .venv/bin/python manage.py create-admin" >&2; exit 1; }
.venv/bin/python - <<'PY'
import sqlite3
with sqlite3.connect('file:data/voda.sqlite3?mode=ro', uri=True) as db:
    if not db.execute('SELECT 1 FROM admins LIMIT 1').fetchone():
        raise SystemExit('Create an administrator with manage.py create-admin first.')
PY

sudo -v
# This script replaces /etc/caddy/Caddyfile. Refuse if it already serves other sites,
# unless VODA_REPLACE_CADDY=1 is set explicitly. VODA_SKIP_CADDY=1 leaves Caddy untouched
# (for servers that already host other sites; add the VODA block by hand).
skip_caddy="${VODA_SKIP_CADDY:-0}"
if [[ "$skip_caddy" != 1 ]] && sudo test -f /etc/caddy/Caddyfile && [[ "${VODA_REPLACE_CADDY:-0}" != 1 ]]; then
  others=''
  while IFS= read -r line; do
    name="${line%%\{*}"
    name="${name%"${name##*[![:space:]]}"}"
    [[ "$name" == ':80' || "$name" == "$site" ]] || others+="  $name"$'\n'
  done < <(sudo grep -E '^[^#[:space:]][^{]*\{' /etc/caddy/Caddyfile || true)
  if [[ -n "$others" ]]; then
    echo 'The existing /etc/caddy/Caddyfile already serves other sites:' >&2
    printf '%s' "$others" >&2
    echo 'Rerun with VODA_SKIP_CADDY=1 and add a VODA block by hand (see README),' >&2
    echo 'or rerun with VODA_REPLACE_CADDY=1 to replace the whole file.' >&2
    exit 1
  fi
fi
server_user="$(id -un)"
config_stamp="$(date -u +%Y%m%dT%H%M%S)-$$"
if sudo test -f /etc/systemd/system/voda.service; then
  sudo cp -p /etc/systemd/system/voda.service "/etc/systemd/system/voda.service.backup-$config_stamp"
fi
if [[ "$skip_caddy" != 1 ]] && sudo test -f /etc/caddy/Caddyfile; then
  sudo cp -p /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.backup-$config_stamp"
fi
chmod 700 "$app_dir/data"
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT

# Build every config in a staging directory and validate it there. /etc is written
# only after all validation passed, so a broken config never replaces a working one.
# Rollback: the previous files are kept as *.backup-<stamp> next to the originals.
cat >"$staging/voda.service" <<EOF
[Unit]
Description=VODA FastAPI website
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
User=$server_user
WorkingDirectory=$app_dir
Environment=VODA_DATA_DIR=$app_dir/data
Environment=VODA_HTTPS=1
Environment=VODA_SITE_URL=https://$site
Environment=PYTHONDONTWRITEBYTECODE=1
ExecStart=$app_dir/.venv/bin/python -m uvicorn server:app --host 127.0.0.1 --port $port --proxy-headers --forwarded-allow-ips=127.0.0.1 --no-access-log
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=$app_dir/data

[Install]
WantedBy=multi-user.target
EOF

# Daily database backup into data/backups/, newest 30 kept.
cat >"$staging/voda-backup.service" <<EOF
[Unit]
Description=VODA database backup

[Service]
Type=oneshot
User=$server_user
WorkingDirectory=$app_dir
Environment=VODA_DATA_DIR=$app_dir/data
Environment=PYTHONDONTWRITEBYTECODE=1
ExecStart=$app_dir/.venv/bin/python manage.py backup --keep 30
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=$app_dir/data
EOF

cat >"$staging/voda-backup.timer" <<EOF
[Unit]
Description=Daily VODA database backup

[Timer]
OnCalendar=*-*-* 04:30:00
Persistent=true
RandomizedDelaySec=600

[Install]
WantedBy=timers.target
EOF

# request_body max_size matches the backend upload cap (10 MiB file + multipart overhead).
cat >"$staging/Caddyfile" <<EOF
$site {
    encode zstd gzip
    request_body {
        max_size 11MB
    }
    reverse_proxy 127.0.0.1:$port
}
EOF

sudo systemd-analyze verify "$staging/voda.service" "$staging/voda-backup.service" "$staging/voda-backup.timer"
if [[ "$skip_caddy" != 1 ]]; then
  caddy validate --config "$staging/Caddyfile" --adapter caddyfile
fi

for unit in voda.service voda-backup.service voda-backup.timer; do
  sudo install -m 644 "$staging/$unit" "/etc/systemd/system/$unit"
done
if [[ "$skip_caddy" != 1 ]]; then
  sudo install -m 644 "$staging/Caddyfile" /etc/caddy/Caddyfile
fi

sudo systemctl daemon-reload
sudo systemctl enable voda.service voda-backup.timer
sudo systemctl restart voda.service
sudo systemctl start voda-backup.timer

VODA_PORT="$port" .venv/bin/python - <<'PY'
import os, time
import urllib.request
for attempt in range(30):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{os.environ['VODA_PORT']}/api/health", timeout=2) as response:
            if response.status == 200:
                print('VODA backend health: OK')
                break
    except OSError:
        time.sleep(1)
else:
    raise SystemExit('Backend did not start. Check: sudo journalctl -u voda -n 40 --no-pager')
PY

if [[ "$skip_caddy" == 1 ]]; then
  sudo systemctl is-active voda.service
  echo "VODA is running on 127.0.0.1:$port. Caddy was not changed."
  echo "Add this block to /etc/caddy/Caddyfile, then run: sudo systemctl reload caddy"
  echo
  cat "$staging/Caddyfile"
  exit 0
fi
sudo systemctl enable caddy.service
# reload keeps open connections; restart only if Caddy is not running yet.
sudo systemctl reload-or-restart caddy.service
sudo systemctl is-active voda.service caddy.service
echo "Services started. Caddy is obtaining the HTTPS certificate."
echo "Website: https://$site"
echo "Admin: https://$site/admin"
echo "Daily backups: $app_dir/data/backups (sudo systemctl list-timers voda-backup.timer)"
echo 'If HTTPS is not ready, check: sudo journalctl -u caddy -n 40 --no-pager'
