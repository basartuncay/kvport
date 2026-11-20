# Queues: Deno behaviour and the kvport design

Probed on 2026-11-20 against Deno 2.9.8 (`Deno.openKv(":memory:")`) with small scripts, and read from the source Deno ships: `ext/kv/01_db.ts` and `ext/kv/lib.rs` at tag `v2.9.8`, and the SQLite backend `denokv_sqlite` 0.14.0 (`sqlite/backend.rs`, `sqlite/lib.rs`), which is what Deno uses for local and `:memory:` databases. The queue page of the Deno docs (`/deploy/kv/manual/queue_overview/`) now redirects to the KV quick start; its last version is in the `denoland/docs` repository at commit `02ae002` (`deploy/kv/manual/queue_overview.md`).

## What Deno does

### Enqueue (checked by the oracle; conformance cases in `tests/conformance/cases/queue.ts`)

| Rule | Deno 2.9.8 |
|---|---|
| Return value | `kv.enqueue()` resolves to `{ ok: true, versionstamp }`, a new versionstamp like any write |
| `delay` | ms, default 0. `< 0` → `TypeError: Delay must be >= 0: received -1`; `> 30 days` (2 592 000 000) → `TypeError: Delay cannot be greater than 30 days: received …`; `NaN` → `TypeError: Delay cannot be NaN`. Fractions are accepted. A non-number fails in serde (TypeError). |
| `backoffSchedule` | at most 5 intervals (`Invalid backoffSchedule, max 5 intervals allowed`), each 0..3 600 000 ms (`Invalid backoffSchedule, interval at index i is invalid`). `[]` is allowed and means no retries. |
| Default schedule | `[100, 1000, 5000, 30000, 60000]` (`DEFAULT_BACKOFF_SCHEDULE` in denokv), so 6 attempts in all |
| Payload size | V8-serialised size ≤ 65536 (`TypeError: enqueue payload too large (max 65536 bytes)`). No top-level shortcut: a `Uint8Array` may hold 65523 bytes in a queue message but 65536 in `set`. Checked at commit. |
| Uncloneable value | `TypeError` (`… could not be cloned.`), thrown synchronously by `atomic().enqueue` |
| Sync vs async | `atomic().enqueue()` throws option errors synchronously; `kv.enqueue()` rejects |
| Atomic limits | enqueues count towards the 1000 mutations; payload bytes plus 4 bytes per backoff interval count towards the 819 200-byte total |
| `keysIfUndelivered` | not validated at enqueue: `[[]]`, a 2100-byte key and 1001 keys were all accepted, and the empty key was written on exhaustion |
| Atomic commit | a failed `check()` returns `{ ok: false }` and nothing is enqueued |

### Delivery (observed with `listenQueue` on the oracle, and from the denokv source)

- At-least-once. A message counts as delivered when the handler returns or its promise resolves.
- A throw or rejection is a failed attempt. The message is requeued after `backoffSchedule[0]`, then the next interval, and so on.
- When the schedule is used up, the payload is written to every `keysIfUndelivered` key (one new versionstamp shared by all keys, no expiry), then the message is dropped. Without keys it is dropped silently.
- A queued `KvU64` is delivered as a plain `{ value }` object, because the payload is V8-serialised as a whole.
- A message being handled sits in `queue_running` with a 5 s deadline that is extended every 2 s; if the process dies, the message is requeued like a failure.
- Order is "best effort"; the oracle delivered four messages enqueued together out of order. Handlers run concurrently.
- Deno logs handler errors as `Exception in queue handler` followed by the full error, so a message that contains the payload ends up in the log.
- Deploy only: at most 100 000 undelivered messages, then `enqueue` fails (docs). The local backend has no cap.

## kvport design

### API

```ts
import { KvPortDO as Base, type KvPort, openKv } from "kvport";

// The Durable Object class you bind in wrangler.jsonc; the subclass adds the handler.
export class KvPortDO extends Base {
  override async onQueue(value: unknown, kv: KvPort) {
    // the listenQueue body. `kv` is this database, called in-process; `this.env` has your bindings.
  }
}

// anywhere in the Worker
await openKv(env.KVPORT).enqueue({ type: "email" }, { delay: 60_000 });
```

`kv.listenQueue()` throws: a Worker has no long-lived process that could listen. The handler has to live in the Durable Object, because the alarm that delivers messages runs there, possibly in an isolate that never served a request.

Options considered and not taken:

- DO → Worker callback (service binding or `fetch` to the Worker): needs a self-binding in `wrangler.jsonc`, adds a network hop per message and an endpoint to protect.
- A module-level `listenQueue(handler)` registry: only works if called at module top level, and the DO would have to find the handler by database name. The subclass is explicit and has no global state.

### Storage and delivery

- Table `queue(id, ts, v, backoff, kiu, attempt, leased)` in the same SQLite database; `ts` is when the message is due. Enqueues are inserted in the same `transactionSync` as the rest of the atomic operation.
- The DO alarm (also used for the `expireIn` sweep) is set to the earliest of the next expiry and the next due message. Each run delivers up to 100 due messages, oldest first, one at a time, then sets the alarm again.
- Time budget: Cloudflare stops an alarm handler after 15 minutes of wall time ([Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/), "Wall time limits by invocation type", read 2026-11-20). A run starts no new delivery once 70 % of that (10.5 min) has passed and re-arms the alarm for right away, so a slow handler (up to the 60 s lease) still finishes inside the limit. CPU time (30 s by default, reset per invocation) cannot be measured from inside a Worker, so it is not budgeted.
- The object re-checks every enqueue it receives over RPC (types and ranges of delay and backoff, value and key types, the `keysIfUndelivered` limits) and rejects it with `TypeError: Invalid enqueue`.
- Before calling the handler, the row is leased: `leased = 1`, `attempt + 1`, `ts = now + 60 s`. Success deletes the row. Failure sets `ts = now + backoff[attempt - 1]`, or, after the last interval, writes the value to the `keysIfUndelivered` keys and deletes the row in one transaction.
- A leased row that becomes due again means the delivery never finished (the isolate died or the alarm was cut off). It counts as a failed attempt, so a handler that crashes its isolate still gets at most 1 + 5 deliveries.
- Without an `onQueue` override, messages stay queued. A later deploy with a handler arms the alarm in the constructor.

### Limits

| Limit | Value | Source |
|---|---|---|
| Delay | 30 days | Deno |
| Backoff | ≤ 5 intervals, each ≤ 1 h | Deno |
| Payload | 65 536 bytes, V8 size estimate | Deno |
| Queued messages per database | 100 000, then `TypeError: Queue is full (max 100000 messages)` | Deno Deploy docs |
| `keysIfUndelivered` | ≤ 100 keys, each a valid write key, counted in the 81 920-byte key total | kvport (Deno does not check) |
| Lease | 60 s | kvport (Deno: 5 s with keepalive) |

The count of queued messages is kept in `qmeta`, so an enqueue reads one row instead of counting the queue (Durable Object SQL bills rows read).

### Security

- Handler errors are logged as `kvport: queue handler failed (message <id>, attempt <n>): <ErrorClass>`: no error message, no stack, no value.
- Retries are bounded by the backoff schedule (≤ 6 deliveries per message, including crashed ones), and the queue by the 100 000 cap. Delivered and dead-lettered messages are deleted.
- `onQueue` is a public method of the Durable Object, so code that holds the namespace binding can call it over RPC, like any other DO method. Only Workers on your account can hold that binding.

## Where kvport differs from Deno

| | Deno 2.9.8 local | kvport |
|---|---|---|
| Handler | `kv.listenQueue(handler)` | `onQueue(value, kv)` in a `KvPortDO` subclass |
| Concurrency | handlers run in parallel | one message at a time per database |
| Order | best effort | oldest due first (`ts`, then insertion) |
| Crash detection | 5 s deadline with keepalive | 60 s lease; a long handler is not delivered twice in the same object, but a crash is retried only after 60 s |
| `keysIfUndelivered` | unchecked | ≤ 100 valid write keys |
| Queue cap | none locally, 100 000 on Deploy | 100 000 |
| Handler error log | full error | class name only |
| Timing | real timers | Durable Object alarms; an alarm can fire late, never early |

## How it is tested

- `tests/conformance/cases/queue.ts`: 10 enqueue-side cases on both targets (return value, delay and backoff limits and messages, sync/async throwing, payload size, mutation count, total size, atomic commit, `keysIfUndelivered`).
- `tests/queue.test.ts` (workerd only): delivery, retries with exact backoff gaps, the default schedule, dead letters, crash handling (with and without retries left), lease, logging, the no-handler case, batching, order, the 100 000 cap (and that a full queue rolls back the whole atomic), the server-side type re-check, the per-run time budget (lowered to 1 s in the test) and kvport's stricter `keysIfUndelivered`. Messages are enqueued with a 60 s delay so the real alarm never fires mid-test; a helper makes them due and runs `alarm()` in the object.
- Not tested: the constructor re-arming the alarm after a deploy, and real alarm retries on Cloudflare after an isolate crash.
