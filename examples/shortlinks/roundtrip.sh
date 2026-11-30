#!/usr/bin/env bash
# Local migration round trip: seed a Deno KV file through the Deno app -> kvport export -> wrangler dev --local
# (the migrated Worker) -> import -> verify -> the same link answers on the Worker. Nothing is deployed.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
T="$(mktemp -d)"
PID=""
cleanup() { [ -n "$PID" ] && kill "$PID" 2>/dev/null || true; [ -n "$PID" ] && wait "$PID" 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT

DENO="deno run -A --unstable-kv"
$DENO examples/shortlinks/deno/seed.ts "$T/src.kv" 50
$DENO cli/main.ts export "$T/src.kv" -o "$T/out.ndjson"

export KVPORT_ADMIN_TOKEN="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 48)"
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
printf 'KVPORT_ADMIN_TOKEN=%s\n' "$KVPORT_ADMIN_TOKEN" > "$T/dev.vars"
(cd examples/shortlinks/worker && exec npx wrangler dev --local --port "$PORT" --env-file "$T/dev.vars" --persist-to "$T/state") >"$T/wrangler.log" 2>&1 &
PID=$!
URL="http://127.0.0.1:$PORT/"
for _ in $(seq 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "${URL}api/links/link-3" || true)"
  [ "$code" = 404 ] && break
  kill -0 "$PID" 2>/dev/null || { echo "wrangler died:"; tail -20 "$T/wrangler.log"; exit 1; }
  sleep 1
done
[ "${code:-}" = 404 ] || { echo "wrangler not ready"; tail -20 "$T/wrangler.log"; exit 1; }

$DENO cli/main.ts import "$T/out.ndjson" --url "$URL"
$DENO cli/main.ts verify "$T/out.ndjson" --url "$URL"
$DENO cli/main.ts verify "$T/out.ndjson" --source "$T/src.kv"
echo "stats link-3: $(curl -s "${URL}api/links/link-3")"
echo "GET /link-3: $(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "${URL}link-3")"
echo "stats link-3 after one click on the Worker: $(sleep 1; curl -s "${URL}api/links/link-3")"
