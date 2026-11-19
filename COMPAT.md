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
| `atomic().enqueue`, `kv.enqueue`, `kv.listenQueue` | not supported | Throw `kvport: ... is not supported`. |
| `kv.watch` | not supported | Throws. |
| `Deno.cron` | not supported | Not part of this library. |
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

## Error behaviour

- `list`: bad selector, start greater than end, start/end outside the prefix, bad cursor, `batchSize` over 1000 throw `TypeError`; `limit <= 0` throws `Error`. As in Deno, cursor and batchSize problems surface on the first `next()`, not at `list()`.
- `cursor` is `""` for an empty result; reading it before the first iteration throws.
- Error classes cross the Durable Object boundary as data and are rebuilt as `TypeError`, `RangeError` or `Error`.

## Key order

`Uint8Array < string < bigint < number < boolean`; `-1 < 1 < NaN`; `false < true`. Taken from the oracle, checked with a 500-random-key differential test.

## Known differences in practice

- Versionstamps and TTLs are not preserved by export/import (see README).
- `expireIn` on Deno's `:memory:` is lazy; tests do not assume a deletion time.
- Latency: every call is an RPC to a Durable Object, which may sit in another region than your Worker.

## Conformance cases

129 cases, all passing on both the oracle (`deno test -A --unstable-kv tests/deno_runner_test.ts`: 129 passed) and workerd (`npx vitest run tests/workerd.test.ts`: 129 passed), as of 2026-11-20. Some files generate cases in a loop, so the per-file numbers below are runtime counts:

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

Value coverage (`values.ts` and `src/codec/value.ts`): undefined, null, NaN, ±Infinity, -0, bigint, Date, RegExp, typed arrays, ArrayBuffer, Map, Set, nested structures, `KvU64`, Error. Functions and symbols are rejected.
