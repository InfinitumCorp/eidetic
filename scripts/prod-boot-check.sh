#!/usr/bin/env sh
# Boot the API the way production does and check three things:
#   1. With NODE_ENV=production and DEMO_MODE left unset, it refuses to start.
#   2. Without DATABASE_URL it refuses at once, before waiting for or migrating any database.
#   3. With DEMO_MODE=false, an Ed25519 audit key, a template sealing key, an inf512 master key and a Cumulus ID admin, it serves /v1/health out of demo mode.
# Needs DATABASE_URL pointing at a disposable Postgres database.
set -eu
: "${DATABASE_URL:?set DATABASE_URL to a disposable Postgres database}"
PORT="${PORT:-43190}"
work="$(mktemp -d)"
trap 'kill "$api" 2>/dev/null || true; rm -rf "$work"' EXIT
api=""

echo "1. NODE_ENV=production without DEMO_MODE must refuse to start"
if NODE_ENV=production PORT="$PORT" BIOMETRIC_STORE_PATH="$work/templates" \
   timeout 90 pnpm --filter @eidetic/api start >"$work/refuse.log" 2>&1; then
  echo "FAIL: the API started in demo mode under NODE_ENV=production"; cat "$work/refuse.log"; exit 1
fi
grep -q "Set DEMO_MODE=false for production" "$work/refuse.log" || { echo "FAIL: refused for another reason"; cat "$work/refuse.log"; exit 1; }
echo "   ok: refused"

openssl genpkey -algorithm ed25519 -out "$work/audit.pem"
TEMPLATE_SEALING_KEY="$(openssl rand -base64 32)"
export TEMPLATE_SEALING_KEY
# 64 random bytes as 128 hex chars (openssl's base64 output wraps at 64 chars, which would split the key).
INF512_MASTER_KEY="$(openssl rand -hex 64 | tr -d '\r\n')"
export INF512_MASTER_KEY

echo "2. Production settings without DATABASE_URL must refuse before touching any database"
if env -u DATABASE_URL NODE_ENV=production DEMO_MODE=false PORT="$PORT" BIOMETRIC_STORE_PATH="$work/templates" \
   AUDIT_SIGNER=env AUDIT_ED25519_KEY_PATH="$work/audit.pem" CID_ADMINS=ci-boot-check-admin \
   timeout 20 pnpm --filter @eidetic/api start >"$work/nodb.log" 2>&1; then
  echo "FAIL: the API started without DATABASE_URL"; cat "$work/nodb.log"; exit 1
fi
grep -q "Set DATABASE_URL" "$work/nodb.log" || { echo "FAIL: refused for another reason"; cat "$work/nodb.log"; exit 1; }
echo "   ok: refused"

echo "3. Production settings must start and report demo mode off"
NODE_ENV=production DEMO_MODE=false PORT="$PORT" BIOMETRIC_STORE_PATH="$work/templates" \
  AUDIT_SIGNER=env AUDIT_ED25519_KEY_PATH="$work/audit.pem" CID_ADMINS=ci-boot-check-admin \
  pnpm --filter @eidetic/api start >"$work/boot.log" 2>&1 &
api=$!
for _ in $(seq 1 60); do
  # A start that exited fails here with its log, instead of after a minute (or against some other listener on the port).
  kill -0 "$api" 2>/dev/null || { echo "FAIL: the API exited during start"; cat "$work/boot.log"; exit 1; }
  body="$(curl -fsS "http://127.0.0.1:$PORT/v1/health" 2>/dev/null || true)"
  [ -n "$body" ] && break
  sleep 1
done
[ -n "$body" ] || { echo "FAIL: /v1/health never answered"; cat "$work/boot.log"; exit 1; }
echo "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);if(b.db!=="ok"||b.demoMode!==false||b.milEnabled!==false){console.error("FAIL: unexpected health",b);process.exit(1)}console.log("   ok:",JSON.stringify({db:b.db,demoMode:b.demoMode,milEnabled:b.milEnabled}))})'
