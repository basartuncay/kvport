#!/usr/bin/env bash
# End-to-end: seed Deno KV -> export -> wrangler dev (local) -> import -> verify (OK) -> corrupt -> verify (fail).
set -euo pipefail
export PATH=~/.nvm/versions/node/v24.22.2/bin:$PATH
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
T="$(mktemp -d)"
PID=""
cleanup() { [ -n "$PID" ] && kill "$PID" 2>/dev/null || true; [ -n "$PID" ] && wait "$PID" 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT

DENO="deno run -A --unstable-kv"
$DENO scripts/seed.ts "$T/src.kv" 5000
$DENO cli/main.ts export "$T/src.kv" -o "$T/out.ndjson"

export KVPORT_ADMIN_TOKEN="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 48)"
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
printf 'KVPORT_ADMIN_TOKEN=%s\n' "$KVPORT_ADMIN_TOKEN" > "$T/dev.vars"
npx wrangler dev --local --port "$PORT" --env-file "$T/dev.vars" --persist-to "$T/state" >"$T/wrangler.log" 2>&1 &
PID=$!
URL="http://127.0.0.1:$PORT/"
for _ in $(seq 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "$URL" || true)"
  [ "$code" = 404 ] && break
  kill -0 "$PID" 2>/dev/null || { echo "wrangler died:"; tail -20 "$T/wrangler.log"; exit 1; }
  sleep 1
done
[ "${code:-}" = 404 ] || { echo "wrangler not ready"; tail -20 "$T/wrangler.log"; exit 1; }

$DENO cli/main.ts import "$T/out.ndjson" --url "$URL"
$DENO cli/main.ts verify "$T/out.ndjson" --url "$URL" | tee "$T/ok.txt"

# corrupt one line (flip a character in the value of line 100)
awk 'NR==100 { sub(/"v":"./, "&Z") } { print }' "$T/out.ndjson" > "$T/bad.ndjson"
if $DENO cli/main.ts verify "$T/bad.ndjson" --url "$URL" >"$T/bad.txt" 2>&1; then
  echo "FAIL: corrupted file verified OK"; exit 1
fi
echo "PASS e2e: $(cat "$T/ok.txt"); corrupted copy rejected (exit 1)"
