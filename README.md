# kvport

[![test](https://github.com/basartuncay/kvport/actions/workflows/test.yml/badge.svg)](https://github.com/basartuncay/kvport/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Status: alpha. Import, verify and the example Worker were checked once on a real Cloudflare account (2026-11-30, see Limitations).

Deno Deploy is scheduled to shut down about six months after 2026-10-09 ([deno.com/blog/cloudflare](https://deno.com/blog/cloudflare)), so Deno KV data and `kv.atomic()` code need a new home. Workers KV is eventually consistent and "not ideal for applications where you need support for atomic operations" ([Cloudflare docs](https://developers.cloudflare.com/kv/concepts/how-kv-works)), so check-and-set code cannot move to it as is.

kvport puts a `Deno.Kv`-compatible API (get, getMany, set, delete, list, atomic check/set/delete/sum/min/max, versionstamps, `expireIn`, queues, watch) on a SQLite-backed Durable Object, whose storage is "transactional and strongly consistent" ([Cloudflare docs](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api)). A Deno CLI exports your existing KV to a file, imports it into the Worker and verifies the copy.

## Why kvport

Deno Deploy is going away and Deno KV goes with it. The Cloudflare product that looks like a replacement, Workers KV, is eventually consistent, so code that relies on `kv.atomic().check(...)` cannot move to it unchanged. kvport exists so that code can keep its API: the same calls, backed by a store that is strongly consistent. It is a migration path, not a new database, and it only covers what Deno KV does (see [COMPAT.md](COMPAT.md) for the differences).

## 60-second quickstart

You need Deno, Node 22.12+ with wrangler (`.nvmrc` pins 24; `nvm use` is optional), and a Cloudflare account.

```sh
# 1. See which KV features your code uses (and the cron triggers you need)
deno run --allow-read --unstable-kv cli/main.ts scan ./my-app

# 2. Stop writes to the source, then export (local file or KV Connect URL)
deno run -A --unstable-kv cli/main.ts export ./data.kv -o out.ndjson

# 3. Deploy the worker (see examples/worker) with an admin secret
cd examples/worker
export KVPORT_ADMIN_TOKEN="$(openssl rand -hex 32)"   # 64 chars; >= 32 required, never commit it
npx wrangler deploy
printf %s "$KVPORT_ADMIN_TOKEN" | npx wrangler secret put KVPORT_ADMIN_TOKEN
cd ../..

# 4. Import, then verify (the CLI reads the token from the environment)
deno run -A --unstable-kv cli/main.ts import out.ndjson --url https://kvport-example.<you>.workers.dev/
deno run -A --unstable-kv cli/main.ts verify out.ndjson --url https://kvport-example.<you>.workers.dev/
```

Step 5: in your Worker, replace `Deno.openKv()` with `openKv(env.KVPORT)`:

```ts
import { openKv } from "kvport";          // package name not decided; for now import from src/index.ts
export { KvPortDO } from "kvport";

export default {
  async fetch(_req: Request, env: { KVPORT: DurableObjectNamespace }) {
    const kv = openKv(env.KVPORT);          // was: await Deno.openKv()
    const cur = await kv.get(["counter"]);
    const res = await kv.atomic().check(cur).sum(["counter"], 1n).commit();
    return Response.json({ ok: res.ok });
  },
};
```

### Queues

`kv.enqueue()` and `atomic().enqueue()` work as in Deno. There is no `listenQueue` in a Worker: the Durable Object's alarm delivers each message to `onQueue` in a subclass, which you export under the class name bound in `wrangler.jsonc`:

```ts
import { KvPortDO as Base, type KvPort, openKv } from "kvport";

export class KvPortDO extends Base {
  // was: kv.listenQueue(async (msg) => { ... })
  override async onQueue(msg: unknown, kv: KvPort) {
    await kv.set(["sent", (msg as { id: string }).id], true); // kv = this database, in-process
    // throw to retry: backoffSchedule, default [100, 1000, 5000, 30000, 60000] ms
  }
}

export default {
  async fetch(_req: Request, env: { KVPORT: DurableObjectNamespace }) {
    const kv = openKv(env.KVPORT);
    await kv.enqueue({ id: crypto.randomUUID() }, { delay: 60_000, keysIfUndelivered: [["failed", "mail"]] });
    return new Response("queued");
  },
};
```

Delivery is at least once, so make the handler idempotent. Limits and differences: [COMPAT.md](COMPAT.md#queues), design notes: [docs/queues.md](docs/queues.md).

### Watch

`kv.watch(keys, { raw })` works as in Deno: the current entries at once, then the whole array whenever one of the keys changes.

```ts
const stream = openKv(env.KVPORT).watch([["game", id]]);
for await (const [game] of stream) send(game.value); // e.g. to a browser over SSE or a WebSocket
```

The stream runs over a hibernatable WebSocket to the Durable Object, which can sleep while nothing changes, and reconnects on its own. Limits and differences: [COMPAT.md](COMPAT.md#watch), design notes: [docs/watch.md](docs/watch.md).

### Cron

`Deno.cron(...)` becomes `cron.register(...)` with the same arguments, and `scheduled` calls `cron.dispatch`:

```ts
import { cron } from "kvport";

// was: Deno.cron("cleanup", { hour: { every: 6 } }, { backoffSchedule: [1000] }, async () => { ... })
cron.register("cleanup", { hour: { every: 6 } }, { backoffSchedule: [1000] }, async ({ kv }) => {
  await kv.delete(["tmp"]);
});

export default { scheduled: cron.dispatch /* , fetch ... */ };
```

`deno run --allow-read cli/main.ts cron extract src/index.ts` prints `{ "triggers": { "crons": ["0 */6 * * *"] } }` for `wrangler.jsonc`, and warns where Cloudflare's cron syntax may read a schedule differently. Runs of one name never overlap (lease row in the Durable Object), and failed runs are retried by its alarm. Limits and differences: [COMPAT.md](COMPAT.md#cron), design notes: [docs/cron.md](docs/cron.md).

`wrangler.jsonc` needs the Durable Object binding and a SQLite migration; see `examples/worker/wrangler.jsonc`. The full procedure, with a cutover checklist and rollback, is in [docs/migration.md](docs/migration.md).

## API compatibility

| Area | Status |
|---|---|
| `get`, `getMany`, `set`, `delete` | supported; `consistency` option accepted and ignored (always strong) |
| `list` (prefix / start / end / reverse / limit / cursor / batchSize) | supported |
| `atomic()` check, set, delete, sum, min, max, `expireIn` | supported |
| `KvU64`, versionstamps (20 hex chars) | supported; versionstamps are not the ones Deno issued |
| `enqueue`, `atomic().enqueue` | supported; delivery by Durable Object alarm, at least once, with `delay`, `backoffSchedule`, `keysIfUndelivered` |
| `listenQueue` | replaced by an `onQueue(value, kv)` override in a `KvPortDO` subclass; `kv.listenQueue()` throws |
| `watch` | supported, with `raw`; over a hibernatable WebSocket to the Durable Object, reconnects on its own ([docs/watch.md](docs/watch.md)) |
| `Deno.cron` | `cron.register` (same arguments) + `scheduled: cron.dispatch`; no overlap per name, `backoffSchedule` retries by alarm; triggers from `kvport cron extract` ([docs/cron.md](docs/cron.md)) |
| `close()`, `Symbol.dispose` | no-ops |

Limits, error types and every known difference: [COMPAT.md](COMPAT.md).

## Tech stack

- Cloudflare Workers and one SQLite-backed Durable Object per database. The Durable Object's alarm drives expiry, queue delivery and cron retries, and a hibernatable WebSocket carries `watch`.
- TypeScript. The client and codecs in `src/` use no Deno or Node APIs, so the same code runs on Deno (the oracle) and in workerd.
- Deno for the CLI (`export`, `import`, `verify`, `scan`, `cron extract`) and for the oracle tests; Node 22.12+ with wrangler for deploying and running workerd.
- Tests: `deno test` and vitest with `@cloudflare/vitest-pool-workers` (versions pinned in `package.json`).

## Architecture

```
Worker  --openKv(env.KVPORT)-->  KvPort client (src/client.ts)  --RPC-->  KvPortDO (src/do.ts, SQLite)
CLI (Deno)  --NDJSON over HTTP, admin token-->  admin routes (/__kvport/import, /__kvport/digest)  -->  KvPortDO
```

- **Client** (`src/client.ts`): implements the `Deno.Kv` surface, checks arguments and limits the way the oracle does, and calls the Durable Object. Keys travel as `ArrayBuffer`.
- **Codecs** (`src/codec/`): key encoding, value encoding and `KvU64`.
- **Durable Object** (`src/do.ts`): the whole database lives in its SQLite storage. Queue messages, watch registrations and the cron lease are rows in the same database, and one alarm is armed for the earliest of the next expiry and the next due message.
- **Queues, watch, cron**: design notes, with the Deno behaviour they copy, are in [docs/queues.md](docs/queues.md), [docs/watch.md](docs/watch.md) and [docs/cron.md](docs/cron.md).
- **CLI and admin routes** (`cli/`, `src/admin.ts`): `export` reads a Deno KV through `list`, `import` posts batches to the admin route, `verify` compares SHA-256 digests of both sides.

## How it is tested

The same conformance cases run against two targets: `Deno.openKv(":memory:")` on real Deno (the oracle) and kvport inside workerd. Where Deno's behaviour (key order, limits, error types) disagreed with my assumptions, the oracle won and the case encodes Deno's behaviour. There are 153 conformance cases (10 of them for queues, 13 for watch), and all 153 pass on both targets. Queue delivery is tested on workerd only (`tests/queue.test.ts`), since Deno delivers to `listenQueue` and kvport to an alarm; the Deno-side delivery facts are in [docs/queues.md](docs/queues.md). The watch transport (reconnect, limits, cleanup) is tested on workerd in `tests/watch.test.ts`.

```sh
npm ci                                       # once; deno test needs node_modules too
deno test -A --unstable-kv tests/            # oracle + Deno-side unit tests
npx vitest run                               # workerd
bash scripts/e2e.sh                          # 5000 entries end to end
bash examples/shortlinks/test.sh             # demo app: one spec on Deno and on workerd
```

Results on 2026-11-30: `deno test` 274 passed, 0 failed (153 conformance cases plus codec, CLI, scanner and cron tests); `npx vitest run` 212 passed (153 conformance cases plus Durable Object, queue-delivery, watch, cron and admin-route tests); `scripts/e2e.sh` PASS with equal digests for 5000 entries.

`scripts/e2e.sh` seeds 5000 entries into a Deno KV file, exports, imports into `wrangler dev --local`, and compares SHA-256 digests of both sides. It then corrupts one line of the file and checks that `verify` exits non-zero.

## Limitations

- `Deno.cron`: handlers run in the `"default"` database's Durable Object, and a scheduled run replaces a pending retry ([docs/cron.md](docs/cron.md)).
- `watch`: at most 10 000 watchers per database and 1 000 per key; the stream belongs to the Worker request that opened it.
- Queue handlers run inside the Durable Object, one message at a time per database. Messages still queued in Deno are not exported.
- `export` pages through `list`, so it is not a snapshot. Stop writes first.
- TTLs are dropped (Deno does not expose them) and versionstamps are reassigned on import.
- `import` overwrites existing keys unconditionally.
- `verify` compares the whole Durable Object with the file. Extra keys in the target, or an export made with `--prefix`, show up as a mismatch.
- One Durable Object per database: 10 GB on Workers Paid, 1 GB on Free ([Cloudflare limits](https://developers.cloudflare.com/durable-objects/platform/limits)), and the throughput of a single object.
- Tested against local Deno KV only. Remote KV Connect (`Deno.openKv("https://api.deno.com/v2/databases/<id>/connect")` with `DENO_KV_ACCESS_TOKEN`, per [docs.deno.com](https://docs.deno.com/deploy/reference/deno_kv)) uses the same `Deno.openKv` API, but I have not run an export against a real Deploy database.
- Real Cloudflare check 2026-11-30: the shortlinks example deployed as a Worker on a real account (workers.dev, Durable Object with SQLite); 5000 links / 16,250 entries exported from Deno KV, imported in about 2 s, `verify` OK with equal SHA-256 digests on both sides, a corrupted copy rejected, admin route 401 with a wrong token; a migrated short link answered 302 and the click was counted through the queue (`onQueue` via the Durable Object alarm). Not covered on real Cloudflare: the cron trigger (scheduled for 03:00, not waited for) and `kv.watch`. The test Worker was deleted afterwards.

## Security notes

- The admin routes (`/__kvport/import`, `/__kvport/digest`) answer 404 unless `KVPORT_ADMIN_TOKEN` is set to at least 32 characters. Wrong token gives 401, an oversized body 413.
- Delete the secret after migration (`npx wrangler secret delete KVPORT_ADMIN_TOKEN`); the routes go dark again.
- The CLI reads the token only from the environment. `--token` is rejected so it does not end up in shell history.
- Export files are written with mode 0600. They contain your data; treat them like the database.

## What I learned

- Probe the real system before writing the spec. My assumptions about key order, limit errors and which errors throw synchronously were wrong in several places, so the Deno oracle became the spec and the conformance cases encode its behaviour ([docs/internals.md](docs/internals.md)).
- Deno does not validate everything it seems to: `keysIfUndelivered` is accepted unchecked, so kvport had to choose its own limits and say so ([docs/queues.md](docs/queues.md)).
- Platform limits shape the design: the 15-minute wall time of an alarm led to a delivery budget, and workerd rejects alarms after the year 2189 (`src/do.ts`, [docs/queues.md](docs/queues.md)).
- Alarms fire for real under vitest-pool-workers, so a queue test that enqueues with no delay can race the test's own `runDurableObjectAlarm`. The tests enqueue with a delay and run the alarm themselves ([docs/internals.md](docs/internals.md)).
- A hibernatable WebSocket suits `watch` better than a streamed response, because the Durable Object can sleep while nothing changes ([docs/watch.md](docs/watch.md)).
- Say what is not verified. This is alpha; one real-Cloudflare run so far, cron and watch only tested locally (see Limitations).

## Layout

```
src/        client, Durable Object, codecs, admin routes
cli/        export, import, verify, scan, cron extract
examples/   a minimal worker; shortlinks/: a Deno Deploy app and the same app on Workers (MIGRATION.md)
tests/      conformance cases, workerd and Deno tests
scripts/    seed and e2e
```

## Feedback

If this was useful to you, a ⭐ on GitHub helps others find it. Bug reports, questions and results that disagree with mine are welcome as [issues](https://github.com/basartuncay/kvport/issues).

## License

MIT, see [LICENSE](LICENSE).
