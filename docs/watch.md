# Watch: Deno behaviour and the kvport design

Probed on 2026-11-20 against Deno 2.9.8 (`Deno.openKv(":memory:")`) with small scripts that read the stream continuously, read it slowly, or not at all. The observable parts are encoded in `tests/conformance/cases/watch.ts` and pass on both Deno and workerd.

## What Deno does

| Rule | Deno 2.9.8 |
|---|---|
| First emit | the current entries of all keys, at once (missing keys: `value: null, versionstamp: null`) |
| Later emits | the whole array again whenever a watched key gets a new versionstamp: `set` (also with the same value), `delete` of an existing key, `sum`/`min`/`max`, dead-letter writes |
| No emit | writes to other keys, `delete` of a missing key, a failed `check()`, `enqueue` |
| Atomic over several watched keys | one emit, all with the commit's versionstamp |
| Coalescing | a reader that keeps reading sees every commit. A slow reader does not: the stream holds one value (the first change after the last read) and then the latest state, so 5 sets while not reading gave `[0]` then `[4]` |
| `raw: true` | also emits when a watched key is touched without changing, e.g. `delete` of a missing key |
| Keys | at most 10: 11 throw `TypeError: Too many keys (max 10)` synchronously. Bad keys (too large for a read, wrong part type) also throw synchronously. Duplicates are allowed and give duplicate entries. `[]` (empty key) is allowed. |
| No keys | `watch([])` returns a stream that ends at once |
| Cancel | `reader.cancel()` ends the stream |
| Expiry | `:memory:` expires lazily: no emit was seen 1.5 s after `expireIn: 200`, and `get` still returned the value |

## kvport design

### Transport: hibernatable WebSocket

`kv.watch()` opens one WebSocket from the Worker to the Durable Object (`stub.fetch("http://kvport/watch")` with `Upgrade: websocket`), accepted with `ctx.acceptWebSocket()`.

Options considered:

| | Hibernatable WebSocket | Streamed `fetch` response (or an RPC `ReadableStream`) |
|---|---|---|
| Durable Object while idle | can hibernate: evicted from memory, no duration billed, sockets stay open | must stay in memory to keep each stream open, billed for wall-clock duration as long as any watch is open |
| Billed requests | the upgrade plus one inbound message per watch (the watch request); outbound sends are not billed | one request per watch |
| State after eviction | rebuilt from SQLite and socket attachments | lost; streams break |

The WebSocket costs least and is the only one that works with hibernation, so kvport uses it. The Worker that holds the stream is billed as usual; that is the same either way.

### Protocol

1. Worker → DO: HTTP upgrade. Over `MAX_WATCHERS` (10 000) open sockets per database, the DO answers 429 and the stream errors with `TypeError: Too many watchers (max 10000 per database)`.
2. Worker → DO, first and only message: `{"keys": [base64 key, …], "raw": bool, "vs": [last versionstamps] | null}`. Anything else (bad JSON, 0 or more than 10 keys, a bad key, a bad versionstamp, a second message) closes the socket with 1008.
3. DO → Worker: the JSON array of rows (`{ v, vs }` or `null`) for the keys in order, whenever they change. The client decodes them into `KvEntryMaybe` objects.

### Server side (`src/do.ts`)

- Table `watch(ws, i, k)` holds the keys of each socket, indexed by `k`. The socket attachment holds only `{ id, raw, vs }`, where `vs` are the versionstamps last sent: an attachment is limited to 2 KB, too small for 10 keys of up to 2 KB.
- After every committed write, `notify(keys)` looks up the watchers of the touched keys, reads their entries and sends them if the versionstamps differ from the last sent (always in raw mode). The write paths are: `commit` (set, delete, sum, min, max, atomic; also writes from `onQueue`), the expiry sweep in `alarm()` (it emits `null`), queue dead-letter writes to `keysIfUndelivered`, and admin `importBatch`.
- `notify` reads each touched key once and shares the row among its watchers, so a hot key with 1 000 watchers costs one read per key, not one per watcher.
- When no socket is open, `notify` returns before any SQL. A failure inside `notify` is logged by class name and never turns a committed write into an error.
- Access: the upgrade is answered only by the Durable Object's `fetch`, which is reachable only through the `KVPORT` binding. The library's Worker (`src/index.ts`) answers 404 to everything except the token-gated admin routes, and no route forwards requests to the object. A Worker that passes public requests to `stub.fetch(req)` would let anyone watch any key; do not do that. Code that holds the binding can already read every key, so the watch path adds no access beyond it.
- Request checks: text frames only, at most 64 KiB (10 keys of 2 KB in base64 plus versionstamps fit in about 28 KB), 1 to 10 valid keys, valid versionstamps, one request per socket; otherwise close 1008. Outgoing messages are at most about 4.6 MB (10 values of 64 KiB whose JSON escapes grow ×7), under Cloudflare's 32 MiB message limit.
- Limits: `MAX_WATCHERS` = 10 000 sockets per database (Cloudflare allows 32 768), `MAX_WATCHERS_PER_KEY` = 1 000; duplicate keys in one watch each count; over the per-key limit the socket is closed with 1008 and the stream errors with `TypeError: Too many watchers for one key (max 1000)`. A subclass can lower both with `protected override watchLimits = { perDatabase, perKey }`.
- Cleanup: `webSocketClose` and `webSocketError` delete the socket's rows. A restart drops sockets without a close event, so the constructor deletes all rows when no socket is open, and `notify` deletes rows whose socket is gone.

### Client side (`src/client.ts`)

- Key count and keys are checked synchronously with Deno's messages; `watch([])` ends at once.
- The stream is pull-based and keeps only the newest unread array, so a slow reader gets the latest state, as in Deno, and memory stays bounded.
- When the connection drops (any close code except 1008, or an error), the client reconnects after 100 ms, doubling up to 5 s, and sends the versionstamps it last saw. The DO emits only if they differ, so a change made while disconnected arrives once and an unchanged state is not re-sent. After 10 failed reconnects in a row the stream errors with `Error: kvport: watch connection lost`.
- `cancel()` closes the socket with 1000.

## Where kvport differs from Deno

| | Deno 2.9.8 local | kvport |
|---|---|---|
| Expiry | lazy on `:memory:`; no emit seen | the expiry sweep (DO alarm, at the expiry time or a little later) emits `null` |
| Watchers per database / per key | no limit seen | 10 000 / 1 000, then `TypeError` |
| Connection | in-process | WebSocket; reconnects with the last versionstamps, errors after 10 failed reconnects |
| `raw` after a reconnect | n/a | emits only if a versionstamp differs (touches during the gap are not replayed) |
| Where it works | anywhere | from a Worker, through `openKv(env.KVPORT)`; the stream belongs to the request that opened it (Workers I/O rule) |
| Coalescing of a slow reader | one held value, then the latest | the same shape (one held value, then the latest), but which intermediate value is held depends on network timing |

## How it is tested

- `tests/conformance/cases/watch.ts`: 13 cases on both targets: first emit equals `getMany`, emit on set with the commit's versionstamp, no emit for unwatched writes / delete of a missing key / failed check / enqueue, same-value set, delete → `null`, one emit per atomic, `sum` gives a `KvU64`, slow reader ends on the latest value, `raw`, duplicate keys, the 10-key limit and `watch([])`, invalid keys, cancel.
- `tests/watch.test.ts` (workerd only, 13): cancel deletes rows and closes the socket, both limits (with `WatchTestDO`, limits 3 and 2) and slot reuse, duplicate keys counting toward the per-key limit, the public Worker route answering 404 to a watch upgrade, 100 watchers of one key plus 10 of other keys, reconnect after a dropped socket (change during the gap arrives; no re-emit without change), expiry sweep, queue dead letter, admin import, malformed, binary, oversized (> 64 KiB) and repeated watch requests (1008) and plain fetches (404), 10 keys with 64 KB values in one message.
- Not tested: real hibernation on Cloudflare (workerd in vitest does not evict the object), the constructor cleanup after a restart, and reconnect giving up after 10 failures.
