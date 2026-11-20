# Compatibility with `Deno.Kv`

Reference: Deno 2.9.8 with `Deno.openKv(":memory:")`. The oracle decides; where docs and the oracle disagreed, the oracle won. Source of the checks: `src/client.ts`, `docs/plans/quirks.md`.

## Methods

| Method | Status | Notes |
|---|---|---|
| `openKv(env.KVPORT, name = "default")` | differs | Takes a Durable Object namespace and a database name instead of a path or URL. One Durable Object per name. |
| `kv.get(key, { consistency })` | supported | `consistency` is accepted and ignored; reads are always strong. |
| `kv.getMany(keys, { consistency })` | supported | Max 10 keys; 11 throws `TypeError`. |
| `kv.set(key, value, { expireIn })` | supported | `expireIn` must be a non-negative safe integer. Expired entries are invisible to get, getMany, list, atomic checks, sum/min/max and the digest, and an alarm deletes them. An `expireIn` that would end after Deno's maximum date is rejected with the same TypeError as Deno, before anything is written. |
| `kv.delete(key)` | supported | |
| `kv.list(selector, options)` | supported | `prefix`, `prefix+start`, `prefix+end`, `start+end`; `limit`, `cursor`, `reverse`, `batchSize` (max 1000). Cursors are base64url of the last key, opaque to callers, and are not interchangeable with Deno's. |
| `kv.atomic().check(...)` | supported | `versionstamp: null` checks absence. Versionstamp must be 20 hex chars, else `TypeError`. |
| `atomic().set / delete / sum / min / max` | supported | `sum` on a non-`KvU64` value throws `TypeError` at commit; negative operand `RangeError`; sum wraps mod 2^64; `min`/`max` on a missing key store the operand. |
| `atomic().mutate(...)` | supported | |
| `atomic().commit()` | supported | `{ ok: true, versionstamp }` or `{ ok: false }` on a failed check. Runs in one `transactionSync`. |
| `KvU64` | supported | Only a top-level `KvU64` stays a `KvU64` (same as Deno). |
| Versionstamps | differs | 20 hex chars, strictly increasing per database, but not the values Deno issued. Imported entries get new ones, so saved `check()` stamps from before the move are invalid. |
| `kv.enqueue(value, { delay, keysIfUndelivered, backoffSchedule })` | supported | Same limits, messages and return value as Deno; see the queue section below. |
| `atomic().enqueue(...)` | supported | Committed in the same transaction as the other mutations; counts towards the 1000 mutations and the total size. |
| `kv.listenQueue(handler)` | differs | Throws. Put the handler in `onQueue(value, kv)` of a `KvPortDO` subclass; the Durable Object's alarm delivers to it. |
| `kv.watch(keys, { raw })` | supported | Same emits, limits and messages as Deno (max 10 keys); over a hibernatable WebSocket to the Durable Object. See the watch section below. |
| `Deno.cron(name, schedule, [options], handler)` | differs | `cron.register(...)` with the same arguments, triggers in `wrangler.jsonc` (`kvport cron extract`), `scheduled: cron.dispatch`. See the cron section below. |
| `kv.close()`, `Symbol.dispose` | differs | No-ops. |
| Remote KV Connect server | not supported | kvport is a client over a Durable Object, not a KV Connect endpoint. |

## Limits (same as the oracle)

| Limit | Value |
|---|---|
| `getMany` keys | 10 |
| Mutations per atomic | 1000 |
| Checks per atomic | 100 |
| Key size on write | 2048 encoded bytes (reads: 2049) |
| Empty key `[]` on write | `TypeError: key cannot be empty` |
| Value size | 65536 bytes (V8-serialized in Deno; kvport estimates with `valueSize()`) |
| Total mutation size per atomic | 819200 bytes |
| Total key size per atomic | 81920 bytes |
| `list` `batchSize` | 1000 |

Not an oracle limit but a kvport one: one Durable Object per database, 10 GB on Workers Paid and 1 GB on Free ([Cloudflare limits](https://developers.cloudflare.com/durable-objects/platform/limits)).

## Queues

Full notes, including how Deno was probed: [docs/queues.md](docs/queues.md).

| Limit / behaviour | Value |
|---|---|
| `delay` | 0 to 30 days in ms; negative, NaN or larger → `TypeError` with Deno's message |
| `backoffSchedule` | at most 5 intervals of 0 to 3 600 000 ms; default `[100, 1000, 5000, 30000, 60000]` (6 attempts); `[]` = one attempt |
| Payload | V8-serialised size ≤ 65536 (a `Uint8Array` fits 65523 bytes, not 65536 as in `set`) |
| Delivery | at least once, via the Durable Object alarm, one message at a time, oldest first, up to 100 per alarm run |
| After the last attempt | the value is written to every `keysIfUndelivered` key (shared new versionstamp), then the message is deleted |
| Queued messages | at most 100 000 per database, then `TypeError: Queue is full (max 100000 messages)` (Deno Deploy's limit; Deno local has none) |

Differences from Deno:

- `listenQueue` is replaced by the `onQueue` override (see README). Without an override, messages wait in the queue.
- `keysIfUndelivered`: at most 100 keys, each must be a valid write key (non-empty, ≤ 2048 bytes), and they count towards the 81 920-byte key total. Deno accepts any keys there and writes them unchecked.
- Deno runs handlers concurrently; kvport runs one at a time per database.
- A delivery that never finishes (isolate gone) counts as a failed attempt after a 60 s lease; Deno uses a 5 s deadline with keepalive.
- Handler errors are logged by class name only. Deno logs the whole error, which can contain the payload.
- Timing follows Durable Object alarms: a message is never delivered early, but may be late.

## Watch

Full notes, including how Deno was probed and why a WebSocket: [docs/watch.md](docs/watch.md).

| Limit / behaviour | Value |
|---|---|
| Keys per watch | 10; 11 → `TypeError: Too many keys (max 10)` synchronously; `watch([])` ends at once |
| Emits | current entries at once, then the whole array when a versionstamp changes; `raw: true` also on touches without change |
| Slow reader | gets the latest state, not every intermediate one (as in Deno) |
| Watchers | at most 10 000 per database and 1 000 per key, then the stream errors with `TypeError` |
| Dropped connection | reconnects (100 ms doubling to 5 s) with the last versionstamps; errors after 10 failed reconnects |

Differences from Deno:

- An expired entry emits `null` when the Durable Object's sweep deletes it. Deno's `:memory:` expires lazily and did not emit.
- `watch` works through `openKv(env.KVPORT)` in a Worker; the stream belongs to the request that opened it.
- In `raw` mode, touches during a reconnect gap are not replayed; the reconnect emits only if a versionstamp differs.

## Cron

Full notes, including the Deno sources read and the Cloudflare syntax comparison: [docs/cron.md](docs/cron.md).

| Limit / behaviour | Value |
|---|---|
| Name | at most 64 characters: ASCII letters, digits, whitespace, `-`, `_`; unique; Deno's messages |
| Schedule | Deno's 5-field grammar and object form, checked against `Deno.cron` on 78 inputs; UTC |
| Weekday numbers | 1 = Sunday … 7 = Saturday in both Deno 2.9.8 and Cloudflare, copied unchanged |
| Jobs | at most 100 per isolate; Cloudflare allows 5 distinct triggers per account on Free |
| Overlap | none per name: a run while one holds the lease (at most 15 min) is skipped |
| `backoffSchedule` | at most 5 delays of 0 to 3 600 000 ms; default none (as on Deploy); retries run from the Durable Object alarm |

Differences from Deno:

- Handlers run in the `KvPortDO` of database `"default"` and receive `{ name, env, kv }`.
- A scheduled run replaces a pending retry (Deploy would still run it).
- Wraparound ranges, day of month plus day of week, and `L`/`W`/`#` forms get a warning from `extract`: Cloudflare does not document how it reads them.

## Error behaviour

- `list`: bad selector, start greater than end, start/end outside the prefix, bad cursor, `batchSize` over 1000 throw `TypeError`; `limit <= 0` throws `Error`. As in Deno, cursor and batchSize problems surface on the first `next()`, not at `list()`.
- `cursor` is `""` for an empty result; reading it before the first iteration throws.
- Error classes cross the Durable Object boundary as data and are rebuilt as `TypeError`, `RangeError` or `Error`.

## Key order

`Uint8Array < string < bigint < number < boolean`; `-1 < 1 < NaN`; `false < true`. Taken from the oracle, checked with a 500-random-key differential test.

## Known differences in practice

- Versionstamps and TTLs are not preserved by export/import (see README).
- `expireIn` on Deno's `:memory:` is lazy; tests do not assume a deletion time.
- Messages still waiting in a Deno queue are not exported: Deno KV has no API to read them. Drain the queue (stop enqueuing, let `listenQueue` finish) before the export.
- Latency: every call is an RPC to a Durable Object, which may sit in another region than your Worker.

## Conformance cases

152 cases, all passing on both the oracle (`deno test -A --unstable-kv tests/deno_runner_test.ts`: 152 passed) and workerd (`npx vitest run tests/workerd.test.ts`: 152 passed), as of 2026-11-20. Queue delivery has its own workerd tests (`tests/queue.test.ts`, 19), since Deno delivers to `listenQueue` and kvport to an alarm; so do the watch transport, limits and cleanup (`tests/watch.test.ts`, 13) and cron dispatch, overlap and retries (`tests/cron.test.ts`, 8). Some files generate cases in a loop, so the per-file numbers below are runtime counts:

| File | Cases |
|---|---|
| `basic.ts` | 1 |
| `crud.ts` | 10 |
| `getmany.ts` | 7 |
| `list.ts` | 31 |
| `atomic.ts` | 28 |
| `versionstamp.ts` | 5 |
| `expire.ts` | 6 |
| `values.ts` | 34 |
| `limits.ts` | 7 |
| `queue.ts` | 10 |
| `watch.ts` | 13 |

Value coverage (`values.ts` and `src/codec/value.ts`): undefined, null, NaN, ±Infinity, -0, bigint, Date, RegExp, typed arrays, ArrayBuffer, Map, Set, nested structures, `KvU64`, Error. Functions and symbols are rejected.
