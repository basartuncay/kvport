# shortlinks: a Deno Deploy app moved to Workers with kvport

> **Demo only: add authentication and rate limiting before deploying.** `POST /api/links` is public and unauthenticated, and
> `GET /api/links/:slug` returns the collected referers.

A small link shortener written for Deno Deploy (`deno/`), and the same app on a Cloudflare Worker (`worker/`). One behavioural spec
(`spec.ts`, 8 cases) runs against both. Everything here ran locally on 2026-11-20 (Deno 2.9.8, Node 24, workerd via vitest-pool-workers 0.23
and `wrangler dev --local`). These runs did not deploy anything; a later check on a real Cloudflare account is described in the README.

| Feature             | Deno KV use                                            | Worker (kvport)                                                                                       |
| ------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Unique custom slugs | `atomic().check({ key, versionstamp: null }).set(...)` | same code                                                                                             |
| Click counter       | `atomic().sum(["clicks", slug], 1n)`                   | same code                                                                                             |
| Visit analytics     | `atomic().enqueue(visit)` + `kv.listenQueue(onVisit)`  | `enqueue` unchanged; handler moved to `onQueue` of a `KvPortDO` subclass                              |
| Live counter (SSE)  | `kv.watch([["clicks", slug]])`                         | same code (WebSocket to the Durable Object underneath)                                                |
| Expiring links      | `set(..., { expireIn })` plus `expiresAt` in the value | same code                                                                                             |
| Nightly cleanup     | `Deno.cron("cleanup", { hour: { exact: 3 } }, ...)`    | `cron.register(...)` with the same arguments, `scheduled: cron.dispatch`, trigger in `wrangler.jsonc` |

```sh
bash examples/shortlinks/test.sh        # spec on Deno (:memory:) and on workerd; also `npm run test:shortlinks`
bash examples/shortlinks/roundtrip.sh   # seed -> export -> wrangler dev --local -> import -> verify
```

## What changed

| File                                      |             Deno |           Worker | Change                                                                                                                                                                                                   |
| ----------------------------------------- | ---------------: | ---------------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.ts` (routes, queue handler, cleanup) |              120 |              123 | 9 lines edited (`Deno.Kv` → `KvPort` ×7, `Deno.KvU64` → `KvU64` ×2), 3 added (comment, type import, blank)                                                                                               |
| `main.ts` → `index.ts` (wiring)           |               13 |               29 | rewritten: `Deno.openKv` / `listenQueue` / `Deno.cron` / `Deno.serve` → `openKv(env.KVPORT)` / `onQueue` / `cron.register` / `export default { fetch, scheduled }`, plus the admin routes for the import |
| `wrangler.jsonc`                          |                – |                9 | new: Durable Object binding, SQLite migration, `triggers.crons`                                                                                                                                          |
| tests                                     | `app_test.ts` 27 | `app.test.ts` 29 | only the harness differs; the 136-line `spec.ts` is shared                                                                                                                                               |

The application logic did not change. The whole diff of `app.ts` is types:

```diff
+// Copied from ../deno/app.ts; the only changes are this import and Deno.Kv/Deno.KvU64 -> KvPort/KvU64.
+import type { KvPort, KvU64 } from "../../../src/index.ts";
+
-async function create(kv: Deno.Kv, req: Request): Promise<Response> {
+async function create(kv: KvPort, req: Request): Promise<Response> {
 ... the same for redirect, stats, live, handler, onVisit, cleanup ...
-  const [link, clicks] = await kv.getMany<[Link, Deno.KvU64]>([["links", slug], ["clicks", slug]]);
+  const [link, clicks] = await kv.getMany<[Link, KvU64]>([["links", slug], ["clicks", slug]]);
-  const body = kv.watch<[Deno.KvU64]>([["clicks", slug]]).pipeThrough(
+  const body = kv.watch<[KvU64]>([["clicks", slug]]).pipeThrough(
```

The entry point is where the work is:

```diff
-// Deno Deploy entry point: `deno run -A --unstable-kv --unstable-cron main.ts`
+// Cloudflare Worker entry point (was ../deno/main.ts). app.ts is the Deno app with Deno.Kv -> KvPort.
+import { handleAdmin } from "../../../src/admin.ts";
+import { cron, type KvPort, KvPortDO as Base, openKv } from "../../../src/index.ts";
 import { cleanup, handler, onVisit } from "./app.ts";

-const kv = await Deno.openKv();
-
-kv.listenQueue((msg) => onVisit(kv, msg));
-
-Deno.cron("cleanup", { hour: { exact: 3 } }, { backoffSchedule: [60_000] }, async () => {
+// was: Deno.cron(...). Same arguments; the trigger "0 3 * * *" is in wrangler.jsonc (from `kvport cron extract`).
+cron.register("cleanup", { hour: { exact: 3 } }, { backoffSchedule: [60_000] }, async ({ kv }) => {
   const removed = await cleanup(kv);
   console.log(`cleanup: removed ${removed.length} links`);
 });

-Deno.serve(handler(kv));
+// was: kv.listenQueue((msg) => onVisit(kv, msg)). Delivered by the Durable Object's alarm.
+export class KvPortDO extends Base {
+  override async onQueue(msg: unknown, kv: KvPort) {
+    await onVisit(kv, msg);
+  }
+}
+
+interface Env {
+  KVPORT: DurableObjectNamespace;
+  KVPORT_ADMIN_TOKEN?: string; // only during the migration (kvport import/verify); delete afterwards
+}
+
+export default {
+  scheduled: cron.dispatch, // was: Deno.cron's own scheduler
+  async fetch(req: Request, env: Env): Promise<Response> {
+    return (await handleAdmin(req, env)) ?? handler(openKv(env.KVPORT))(req); // was: Deno.serve(handler(await Deno.openKv()))
+  },
+};
```

## Tests on both targets

`spec.ts` drives the app over HTTP and reads the database through a small harness (`fetch`, `get`, `count`, `runCleanup`). On Deno,
`runCleanup` calls `cleanup(kv)` (Deno has no way to fire a cron by hand); on the Worker it calls
`cron.dispatch({ cron: "0 3 * * *" }, env)`, the path Cloudflare takes. Queue delivery on the Worker is the real Durable Object alarm, not a
test helper; the spec polls until the visits appear.

```
deno test   (Deno.openKv(":memory:"))   8 passed, 0 failed
vitest      (kvport in workerd)         8 passed
```

Cases: create and redirect; custom slug taken → 409; five concurrent creates of one slug → exactly one 201; bad input / unknown slug → 400 /
404; ten concurrent clicks → 10; queue job records one visit per click with referers; live SSE counter emits 0, 1, 2; an expired link
answers 404 at once and the cron job deletes it with its clicks and visits while a live link keeps its count, and the slug is free again.

## `kvport scan` on the Deno app

`deno run -A --unstable-kv cli/main.ts scan examples/shortlinks/deno`, as printed:

````
# Deno KV scan: examples/shortlinks/deno

Files scanned: 4

| Status | Count |
| --- | ---: |
| needs-change | 7 |
| supported | 21 |
| info | 3 |

## needs-change

- `app_test.ts:13` Deno.openKv (suggest: replace with the kvport client): `const kv = await Deno.openKv(":memory:");`
- `app_test.ts:14` listenQueue (suggest: move the handler into onQueue(value, kv) of a KvPortDO subclass): `const listening = kv.listenQueue((msg) => onVisit(kv, msg));`
- `main.ts:4` Deno.openKv (suggest: replace with the kvport client): `const kv = await Deno.openKv();`
- `main.ts:6` listenQueue (suggest: move the handler into onQueue(value, kv) of a KvPortDO subclass): `kv.listenQueue((msg) => onVisit(kv, msg));`
- `main.ts:8` Deno.cron (suggest: cron.register(...) plus cron.dispatch in scheduled(); triggers below (docs/cron.md)): `Deno.cron("cleanup", { hour: { exact: 3 } }, { backoffSchedule: [60_000] }, async () => {`
- `seed.ts:7` Deno.openKv (suggest: replace with the kvport client): `const kv = await Deno.openKv(path);`
- `seed.ts:8` listenQueue (suggest: move the handler into onQueue(value, kv) of a KvPortDO subclass): `const listening = kv.listenQueue((msg) => onVisit(kv, msg));`

## info

- `app_test.ts:1` unstable-kv: `// deno test -A --unstable-kv examples/shortlinks/deno/`
- `main.ts:1` unstable-kv: `// Deno Deploy entry point: 'deno run -A --unstable-kv --unstable-cron main.ts'`
- `seed.ts:3` unstable-kv: `// usage: deno run -A --unstable-kv examples/shortlinks/deno/seed.ts <file.kv> [links=50]`

## supported

- `app.ts:36` atomic: `const res = await kv.atomic()`
- `app.ts:37` check: `.check({ key: ["links", s], versionstamp: null })`
- `app.ts:38` expireIn: `.set(["links", s], link, ttlMs ? { expireIn: ttlMs } : undefined)`
- `app.ts:48` expireIn: `if (!link || expired(link)) return notFound(); // expireIn is lazy: an expired entry can still be read for a while`
- `app.ts:50` atomic: `await kv.atomic().sum(["clicks", slug], 1n).enqueue(visit).commit();`
- `app.ts:50` sum/min/max: `await kv.atomic().sum(["clicks", slug], 1n).enqueue(visit).commit();`
- `app.ts:50` enqueue: `await kv.atomic().sum(["clicks", slug], 1n).enqueue(visit).commit();`
- `app.ts:55` KvU64: `const [link, clicks] = await kv.getMany<[Link, Deno.KvU64]>([["links", slug], ["clicks", slug]]);`
- `app.ts:55` getMany: `const [link, clicks] = await kv.getMany<[Link, Deno.KvU64]>([["links", slug], ["clicks", slug]]);`
- `app.ts:60` list: `for await (const v of kv.list<Visit>({ prefix: ["visits", slug] })) {`
- `app.ts:72` KvU64: `const body = kv.watch<[Deno.KvU64]>([["clicks", slug]]).pipeThrough(`
- `app.ts:72` watch: `const body = kv.watch<[Deno.KvU64]>([["clicks", slug]]).pipeThrough(`
- `app.ts:73` enqueue: `new TransformStream({ transform: ([c], ctl) => ctl.enqueue(enc.encode('data: ${c.value?.value ?? 0n}\n\n')) }),`
- `app.ts:104` list: `for await (const e of kv.list<Link>({ prefix: ["links"] })) if (expired(e.value, now)) dead.add(e.key[1] as string);`
- `app.ts:105` expireIn: `// links already removed by expireIn leave their counters behind`
- `app.ts:106` list: `for await (const e of kv.list({ prefix: ["clicks"] })) {`
- `app.ts:114` atomic: `const res = await kv.atomic().check(cur).delete(["links", slug]).delete(["clicks", slug]).commit();`
- `app.ts:114` check: `const res = await kv.atomic().check(cur).delete(["links", slug]).delete(["clicks", slug]).commit();`
- `app.ts:116` list: `for await (const v of kv.list({ prefix: ["visits", slug] })) await kv.delete(v.key);`
- `app_test.ts:19` list: `count: (prefix) => count(kv.list({ prefix })),`
- `seed.ts:21` list: `for await (const _ of kv.list({ prefix: ["visits"] })) visits++;`

## Deno.cron triggers

For wrangler.jsonc (same as `kvport cron extract`):

```json
{
  "triggers": {
    "crons": [
      "0 3 * * *"
    ]
  }
}
```

- `main.ts:8` "cleanup" → `0 3 * * *`
````

Notes: the `enqueue` at `app.ts:73` is `TransformStream`'s `ctl.enqueue` and the `expireIn` hits at `app.ts:48` and `:105` are comments
(false positives, see below). The three real needs-change items are the three lines of `main.ts`; the others are the test harness and the
seed script, which stay on Deno. `deno run -A cli/main.ts cron extract examples/shortlinks/deno/main.ts` printed the same trigger, which is
what `worker/wrangler.jsonc` holds.

## Data round trip (local)

`roundtrip.sh` seeds a Deno KV file through the Deno app itself (50 links, every fifth with a 30-day TTL, 73 clicks; it waits until the
queue has written all 73 visits, because queued messages are not exported), exports it, starts the migrated Worker with
`wrangler dev --local`, imports, verifies, and asks the Worker for a migrated link:

```
seeded 50 links, 73 clicks
{"count":160,"sha256":"5eb90040356f1309546bc1329512a8b259c870803ac1832343f942dcc6f2ce79"}     # export
imported 160/160
done: 160 entries
OK {"count":160,"sha256":"5eb90040356f1309546bc1329512a8b259c870803ac1832343f942dcc6f2ce79"}  # verify --url (Worker)
OK {"count":160,"sha256":"5eb90040356f1309546bc1329512a8b259c870803ac1832343f942dcc6f2ce79"}  # verify --source (Deno file)
stats link-3: {"url":"https://example.com/page/3","clicks":3,"visits":3,"referers":{"(direct)":2,"https://news.example/":1},"expiresAt":null}
GET /link-3: 302 https://example.com/page/3
stats link-3 after one click on the Worker: {"url":"https://example.com/page/3","clicks":4,"visits":4,"referers":{"(direct)":3,"https://news.example/":1},"expiresAt":null}
```

160 entries = 50 links + 37 click counters + 73 visits. The migrated `KvU64` counter keeps summing on the Worker, and the click enqueued
there was delivered by the alarm within a second.

## Limitations hit

1. **`cli/main.ts scan` printed nothing.** `scan.ts` ran its CLI only under `import.meta.main`, which is false when `main.ts` imports it, so
   the README's `cli/main.ts scan ./my-app` exited 0 with no output. Fixed in this commit (`scanMain`), with a test that runs
   `main.ts scan`.
2. **`scan` missed calls with type arguments**: `kv.watch<[Deno.KvU64]>(`, `kv.getMany<[...]>(`, `kv.list<Link>(` were not reported. Fixed
   (patterns accept `<...>` before the parenthesis), with a test.
3. **`scan` false positives remain**: it is a regex over lines, so `expireIn` in comments and `ctl.enqueue(...)` on a `TransformStream`
   count as KV usage, and test or script files that open `:memory:` are listed as needs-change. Read the list; do not count it.
4. **TTLs are not exported.** The ten links seeded with `expireIn` arrived on the Worker without one. This app survives it because it also
   stores `expiresAt` in the value, checks it on every read and lets the nightly cron delete expired links; an app that relied on `expireIn`
   alone would keep those links forever after the migration.
5. **Expiry differs between the two.** Deno's `:memory:` expires lazily (the entry can still be read), kvport's alarm sweep deletes the link
   at about the expiry time but leaves its `["clicks", slug]` and `["visits", slug, ...]` behind. `cleanup` handles both: it deletes links
   whose `expiresAt` has passed and the counters of links that are already gone.
6. **The queue must be drained before export**, or the visits of the last clicks are lost; `seed.ts` waits for it. On a live app that means
   stopping writes and waiting for the queue, not just stopping writes.
7. **The cron handler gets `kv` from its context** (`async ({ kv }) => ...`) instead of a module-level `kv`, and runs inside the `"default"`
   database's Durable Object. That fits here because the app uses only the default database.
8. **`deno check` cannot check the Worker code** (no Workers types such as `DurableObjectNamespace`) and vitest does not type-check it; the
   repo's `npm run typecheck` (`tsc --noEmit`) does, because `tsconfig.json` includes `examples/shortlinks/worker`. The tests exercise every
   route.
9. Watch: the SSE stream belongs to the Worker request that opened it, which is what an SSE endpoint wants anyway. Not tested: real
   hibernation, or a browser disconnecting mid-stream on Cloudflare.
10. The cron trigger was fired through `cron.dispatch` in the test, not by Cloudflare's scheduler or wrangler's `/cdn-cgi/handler/scheduled`
    route. The scheduler itself was not exercised in these runs.
