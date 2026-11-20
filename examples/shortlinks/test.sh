#!/usr/bin/env bash
# Runs the shared shortlinks spec on both targets: Deno KV (:memory:) and the kvport Worker in workerd.
set -euo pipefail
cd "$(dirname "$0")/../.."
deno test -A --unstable-kv examples/shortlinks/deno/
npx vitest run --config examples/shortlinks/worker/vitest.config.ts
