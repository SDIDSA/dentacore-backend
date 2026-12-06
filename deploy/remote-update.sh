#!/usr/bin/env bash
# Server half of deploy-server.ps1: updates an installed Sera backend from an
# uploaded package and puts the previous code back if the new one does not come up.
# Repo-only (not part of the zip); the PC script uploads it next to the package.
#
# Usage (root): bash remote-update.sh <package.zip>      (<package.zip>.sha256 beside it)
#
# Exit codes: 0 updated | 10 refused, nothing changed | 20 failed, previous code
# restored | 30 failed and the restore failed too (server needs hands).
#
# The server's .env is never printed, copied or archived. The database is dumped
# before the update and never restored automatically.
set -uo pipefail

APP_DIR="${SERA_APP_DIR:-/opt/sera-backend}"
BACKUP_DIR="${SERA_BACKUP_DIR:-/var/backups/sera}"
HEALTH_URL="${SERA_HEALTH_URL:-http://127.0.0.1:4000/health}"
HEALTH_TRIES="${SERA_HEALTH_TRIES:-30}"
SERVICE=sera
SVC_USER="${SVC_USER:-sera}"
KEEP_SNAPSHOTS=5

ZIP="${1:-}"

say() { echo "== $*"; }
refuse() { echo "REFUSED: $*"; echo "Nothing on the server was changed."; exit 10; }

# Runs the deployment detached from the SSH session, so a dropped connection
# cannot leave the server half updated; this shell only follows the log.
if [ "${SERA_DETACHED:-}" != "1" ]; then
  [ -n "$ZIP" ] && [ -f "$ZIP" ] || refuse "package not found: ${ZIP:-<none>}"
  ZIP="$(cd "$(dirname "$ZIP")" && pwd)/$(basename "$ZIP")"
  log="${ZIP%.zip}.deploy.log"
  : > "$log" || refuse "cannot write $log"
  SERA_DETACHED=1 setsid bash "${BASH_SOURCE[0]}" "$ZIP" > "$log" 2>&1 < /dev/null &
  pid=$!
  tail -n +1 -f --pid="$pid" "$log"
  wait "$pid"
  exit $?
fi

exec 9> "${ZIP%/*}/.lock"
flock -n 9 || refuse "another deployment is running"

# ── checks that change nothing ──────────────────────────────────
say "checking the server and the package"
[ -f "$APP_DIR/.env" ] || refuse "$APP_DIR/.env is missing - the first install is manual (docs/HOSTING.md)"
[ -f "$APP_DIR/HOSTED-BUILD.txt" ] || refuse "$APP_DIR does not look like an installed package"
[ "$(basename "$APP_DIR")" = "sera-backend" ] || refuse "the application folder must be named sera-backend"
[ -f "$ZIP.sha256" ] || refuse "checksum file missing"
( cd "${ZIP%/*}" && tr -d '\r' < "$ZIP.sha256" | sha256sum -c - ) || refuse "checksum mismatch - upload again"
entries="$(unzip -Z1 "$ZIP")" || refuse "the package cannot be read"
if echo "$entries" | grep -Ev '^sera-backend/' | grep -q .; then
  refuse "the package has files outside sera-backend/"
fi
if echo "$entries" | grep -Eq '(^|/)\.env$|(^|/)\.prod-tools/|(^|/)\.\.(/|$)'; then
  refuse "the package contains .env, .prod-tools or unsafe paths"
fi

version_of() { sed -n 's/^version *: *//p' | tr -d '\r' | head -1; }
old_version="$(version_of < "$APP_DIR/HOSTED-BUILD.txt")"
new_version="$(unzip -p "$ZIP" sera-backend/HOSTED-BUILD.txt | version_of)"
[ -n "$new_version" ] || refuse "the package has no version"
echo "   installed: ${old_version:-unknown}"
echo "   new:       $new_version"

healthy() {
  local i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    if systemctl is-active --quiet "$SERVICE" && curl -fsS -m 5 "$HEALTH_URL" > /dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# ── backup (database + current code) ───────────────────────────
say "backing up the database"
[ -d "$BACKUP_DIR" ] || install -d -o "$SVC_USER" -g "$SVC_USER" "$BACKUP_DIR" || refuse "cannot create $BACKUP_DIR"
backup_out="$(cd /tmp && runuser -u "$SVC_USER" -- env APP_DIR="$APP_DIR" BACKUP_DIR="$BACKUP_DIR" \
  AUDIT_RETENTION_DAYS=0 bash "$APP_DIR/deploy/backup.sh" 2>&1)"
backup_rc=$?
echo "$backup_out"
[ "$backup_rc" -eq 0 ] || refuse "database backup failed"
dump="$(echo "$backup_out" | sed -n 's/^-- backup done: //p' | tail -1)"
[ -n "$dump" ] && [ -s "$dump" ] || refuse "database backup is empty or missing"
stamp="$(date +%Y%m%d-%H%M%S)"
safe_dump="$BACKUP_DIR/pre-$new_version-$stamp.dump"
cp "$dump" "$safe_dump" || refuse "cannot keep a copy of the dump"
chmod 600 "$safe_dump"
echo "   kept: $safe_dump"

say "saving the installed code"
snapshot="$BACKUP_DIR/code-before-$new_version-$stamp.tar.gz"
tar -C "$APP_DIR" -czf "$snapshot" --exclude=./.env --exclude=./.prod-tools \
  --exclude=./node_modules --exclude=./logs . || refuse "cannot save the installed code"
chmod 600 "$snapshot"
echo "   kept: $snapshot"

# ── update ─────────────────────────────────────────────────────
# prod.sh carries on after a failed schema or seed step, so its output is read.
bootstrap() {
  local out="${ZIP%.zip}.$1.log" rc
  rm -rf "$APP_DIR/node_modules"
  ( cd "$APP_DIR" && bash prod.sh --systemd ) > "$out" 2>&1
  rc=$?
  cat "$out"
  [ "$rc" -eq 0 ] || { echo "FAILED: prod.sh exited with $rc"; return 1; }
  if grep -Eq 'WARNING: (schema|seed-prod\.sql) apply returned non-zero' "$out"; then
    echo "FAILED: the database schema or system seed did not apply cleanly"
    return 1
  fi
  healthy || { echo "FAILED: the service does not answer $HEALTH_URL"; return 1; }
}

database_note() {
  echo "The database was NOT restored. Dump taken before this deployment:"
  echo "   $safe_dump"
  echo "Restore it only if data or schema is wrong (docs/HOSTING.md, backups)."
}

restore() {
  say "restoring the previous code (${old_version:-unknown})"
  systemctl stop "$SERVICE"
  if tar -C "$APP_DIR" -xzf "$snapshot" && bootstrap restore; then
    echo "ROLLED BACK: the server runs ${old_version:-the previous code} again."
    database_note
    exit 20
  fi
  echo "ROLLBACK FAILED: the server needs attention."
  echo "   journalctl -u $SERVICE -n 50"
  echo "   previous code: $snapshot"
  database_note
  exit 30
}

say "installing $new_version"
systemctl stop "$SERVICE" || refuse "cannot stop the service"
unzip -oq "$ZIP" -d "$(dirname "$APP_DIR")" || { echo "FAILED: unzip"; restore; }
bootstrap install || restore

# old snapshots and dumps from earlier deployments
ls -1t "$BACKUP_DIR"/code-before-*.tar.gz 2>/dev/null | tail -n +$((KEEP_SNAPSHOTS + 1)) | xargs -r rm -f --

say "DEPLOYED $new_version"
curl -fsS -m 5 "$HEALTH_URL"; echo
exit 0
