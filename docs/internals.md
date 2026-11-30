# Toolchain quirks

1. Node 24: run `nvm use` (.nvmrc) before every command.
2. After a fresh `npm install`: `npm install-scripts approve workerd esbuild` (npm blocks postinstall by default).
3. `compatibility_date` max 2026-08-22 for the bundled workerd (wrangler.jsonc uses 2026-08-20).
4. vitest config: `cloudflareTest({ wrangler: { configPath } })` plugin from `@cloudflare/vitest-pool-workers` 0.23.0 (vitest 4.1.12).
5. Workerd tests: `import { env } from "cloudflare:test"`; relative imports with `.ts` extensions; shared files (`src/client.ts`, `src/codec/*`, `tests/conformance/*`) must use no Deno or node APIs.
6. `src/do.ts` imports `cloudflare:workers` → Deno cannot load it.
7. Deno picks up `*.test.ts` → workerd-only test files must be excluded in `deno.json`; Deno-only tests use `_test.ts`.
8. Keys go to the DO as `ArrayBuffer` over RPC (SQL BLOB accepts ArrayBuffer).
9. Run: `deno test -A --unstable-kv tests/` (oracle + Deno-side unit tests) and `npx vitest run` (workerd).
10. vitest uses `tests/wrangler.test.jsonc` (main `tests/worker.ts`: the library plus `QueueTestDO`, a subclass with an `onQueue` handler, bound as `KVPORT_Q`). The root `wrangler.jsonc` is what `scripts/e2e.sh` runs.
11. Alarms fire for real under vitest-pool-workers: a message enqueued with no delay can be delivered before the test calls `runDurableObjectAlarm`. Queue tests enqueue with a 60 s delay and run `alarm()` themselves (see `tests/queue.test.ts`).

# Oracle facts (Deno 2.9.8, probed with Deno.openKv(":memory:"))
- getMany max 10 keys (11 → TypeError). Atomic: max 1000 mutations, 100 checks (→ TypeError).
- Key: write max 2048 encoded bytes; read max 2049 (key+1); `[]` key on write → TypeError "key cannot be empty". Value max 65536 (V8-serialized size; `valueSize()` estimates).
- list errors: bad selector / start>end / start outside prefix / bad cursor / batchSize>1000 → TypeError; limit<=0 → Error. Cursor "" for empty results.
- sum on non-KvU64 → TypeError at commit; negative operand → RangeError; sum wraps mod 2^64; min/max on missing key store the operand.
- Only a top-level KvU64 stays KvU64. expireIn on `:memory:` is lazy (no guaranteed deletion time).

# Wire formats (fixed; the Durable Object, the CLI and the HTTP admin endpoints must match)
- Export NDJSON line: `{"k":"<base64 of encodeKey(key)>","v":"<encodeValue(value) string>"}` — versionstamps and TTLs are NOT carried (Deno does not expose TTL; new versionstamps are assigned on import).
- First line is a header: `{"kvport":1,"exportedAt":"<ISO>","source":"<origin of a KV Connect URL, or the base name of a local file>"}` (never include tokens, paths or database ids; nothing reads this field).
- Digest: iterate entries in key order; SHA-256 over concatenation of `k_base64 + "\t" + v + "\n"`; result `{count, sha256}` (hex). Same on both sides.
- DO RPC `commit(checks, mutations, enqueues?)`: `enqueues` = `{ v: <queue-encoded value>, delay: ms, backoff: number[] | null, kiu: ArrayBuffer[] }[]` (queue values use `encodeQueueValue`: V8-size accounting, no top-level KvU64/Uint8Array shortcut). Queue facts: docs/queues.md.
- DO RPC: `importBatch(entries: {k: ArrayBuffer, v: string}[]): Promise<number>` (upsert, new versionstamp per batch, all-or-nothing per batch, max 500 entries) and `digest(): Promise<{count: number, sha256: string}>` (skips expired entries).
- HTTP admin: `POST /__kvport/import?db=<name>` body = NDJSON lines (no header), `Authorization: Bearer <KVPORT_ADMIN_TOKEN>`, ≤ 1 MiB and ≤ 500 lines per request → `{"imported": n}`; `GET /__kvport/digest?db=<name>` → `{count, sha256}`. 404 if the secret is unset; 401 wrong token; 413 too big.
