#!/usr/bin/env bash
# Clean-build → start → first-admin login acceptance flow.
#
# Proves the release artifact can be produced from a clean checkout and that an
# empty database can be brought up and signed into with the bootstrap
# administrator, without any pre-existing state.
#
# Usage:
#   scripts/acceptance/clean-deploy.sh            # full run (npm ci included)
#   SKIP_WEB_BUILD=1 scripts/acceptance/clean-deploy.sh
#   KEEP_TMP=1 scripts/acceptance/clean-deploy.sh # keep logs/DB for inspection
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js 22+ is required"
command -v npm >/dev/null 2>&1 || fail "npm is required"
command -v curl >/dev/null 2>&1 || fail "curl is required"

if ! command -v go >/dev/null 2>&1; then
  for candidate in "$HOME/scoop/shims/go" /usr/local/go/bin/go; do
    if [ -x "$candidate" ]; then PATH="$(dirname "$candidate"):$PATH"; export PATH; break; fi
  done
fi
command -v go >/dev/null 2>&1 || fail "go is required"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/bastionsql-accept.XXXXXX")"
pid=""
cleanup() {
  if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
    kill "$pid" >/dev/null 2>&1 || true
    wait "$pid" 2>/dev/null || true
  fi
  if [ "${KEEP_TMP:-0}" = "1" ]; then
    printf 'Artifacts kept in %s\n' "$tmp"
  else
    rm -rf "$tmp"
  fi
}
trap cleanup EXIT

# 1. Clean frontend install and production build (includes tsc -b).
if [ "${SKIP_WEB_BUILD:-0}" != "1" ]; then
  say "Clean frontend install (npm ci)"
  npm --prefix web ci
  say "Frontend production build (tsc -b && vite build)"
  npm --prefix web run build
else
  say "Skipping frontend build (SKIP_WEB_BUILD=1)"
fi

# 2. Static binary with the freshly built web assets embedded.
say "Go build"
CGO_ENABLED=0 go build -trimpath -o "$tmp/bastionsql" ./cmd/bastionsql

# 3. Empty SQLite database, ephemeral master key, bootstrap administrator.
port="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
admin_user="admin"
admin_pass="$(node -e 'console.log(require("crypto").randomBytes(16).toString("base64url"))')"
master_key="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
base="http://127.0.0.1:$port"
export BASTION_MASTER_KEY="$master_key"
export BASTION_STORE_DSN="$tmp/bastionsql-meta.db"
export BASTION_BOOTSTRAP_ADMIN_USERNAME="$admin_user"
export BASTION_BOOTSTRAP_ADMIN_NAME="Acceptance Administrator"
export BASTION_BOOTSTRAP_ADMIN_PASSWORD="$admin_pass"

say "Starting server on $base with an empty database"
"$tmp/bastionsql" server --listen "127.0.0.1:$port" >"$tmp/server.log" 2>&1 &
pid=$!

ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$pid" >/dev/null 2>&1; then
    cat "$tmp/server.log" >&2
    fail "server exited during startup"
  fi
  if curl -fsS "$base/readyz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ "$ready" = "1" ] || { cat "$tmp/server.log" >&2; fail "server did not become ready"; }
say "Server ready"

# 4. Sign in as the bootstrap administrator and confirm the platform-admin role.
login_body="$(node -e 'console.log(JSON.stringify({username:process.argv[1],password:process.argv[2]}))' "$admin_user" "$admin_pass")"
login_code="$(curl -sS -c "$tmp/cookies" -o "$tmp/login.json" -w '%{http_code}' \
  -H 'Content-Type: application/json' --data "$login_body" "$base/auth/login")"
[ "$login_code" = "200" ] || { cat "$tmp/login.json" >&2; fail "login returned HTTP $login_code"; }

session_code="$(curl -sS -b "$tmp/cookies" -o "$tmp/session.json" -w '%{http_code}' "$base/auth/session")"
[ "$session_code" = "200" ] || { cat "$tmp/session.json" >&2; fail "session returned HTTP $session_code"; }
node -e '
const fs = require("fs");
const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const roles = (s.account && s.account.roles) || [];
if (!s.authenticated || !roles.includes("platform-admin")) {
  console.error("unexpected session payload:", JSON.stringify(s));
  process.exit(1);
}
console.log("authenticated as", s.account.id, "roles:", roles.join(","));
' "$tmp/session.json"

# 5. The session must also be accepted by a protected control-plane endpoint.
apis_code="$(curl -sS -b "$tmp/cookies" -o "$tmp/apis.json" -w '%{http_code}' "$base/api/v1/apis")"
[ "$apis_code" = "200" ] || { cat "$tmp/apis.json" >&2; fail "GET /api/v1/apis returned HTTP $apis_code"; }

say "PASS: clean build → start → administrator login"
