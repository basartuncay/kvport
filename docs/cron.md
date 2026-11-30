# Deno.cron on Workers

kvport moves `Deno.cron` jobs to Cloudflare Cron Triggers. You get two helpers: `kvport cron extract`, which prints the `triggers.crons` entries for `wrangler.jsonc`, and a small runtime, `cron.register` plus `cron.dispatch`, which runs the right handler for each trigger. Runs never overlap per name, and failed runs are retried per `backoffSchedule` by the Durable Object's alarm.

## Usage

```ts
import { cron, KvPortDO } from "kvport";
export { KvPortDO };

// was: Deno.cron("cleanup", { hour: { every: 6 } }, { backoffSchedule: [1000, 5000] }, async () => { ... })
cron.register("cleanup", { hour: { every: 6 } }, { backoffSchedule: [1000, 5000] }, async ({ kv, env }) => {
  await kv.delete(["tmp"]); // kv = the "default" database, in-process; env = the bindings
});

export default {
  scheduled: cron.dispatch, // (event, env): runs every job whose schedule equals event.cron
  async fetch(req: Request, env: { KVPORT: DurableObjectNamespace }) { /* ... */ },
};
```

```sh
deno run --allow-read cli/main.ts cron extract src/index.ts   # entry file (follows relative imports) or a directory
```

```json
{ "triggers": { "crons": ["0 */6 * * *"] } }
```

Copy that into `wrangler.jsonc`. Name, mapping and warnings go to stderr; the exit code is 1 if some call could not be converted (name or schedule not a literal, or invalid). `kvport scan` prints the same block under "Deno.cron triggers".

Rules:

- Call `cron.register` at module top level, like `Deno.cron` on Deploy. Handlers run inside the Durable Object, which loads the same module, so a job registered inside a request handler is unknown there (`dispatch` reports `"unknown"` and logs it).
- `register` accepts Deno's argument orders, `(name, schedule, handler)` and `(name, schedule, options, handler)`, and also `(name, schedule, handler, options)`. It returns the trigger string.
- The handler gets `{ name, env, kv }`. Deno handlers take no arguments, so moved code works unchanged; it only needs the `kv` it used to get from `Deno.openKv()`.
- The jobs run in the `KvPortDO` of database `"default"` from `env.KVPORT`, and dispatch uses that binding name.
- Jobs with the same schedule share one trigger; `dispatch` runs all of them, concurrently.
- `dispatch` does not throw for a failed handler, so Cloudflare does not retry the event on top of kvport's own retries. It returns `{ [name]: "ok" | "failed" | "skipped" | "unknown" }`.

## Deno semantics (how they were checked)

Sources read on 2026-11-20: Deno 2.9.8 `deno types --unstable-cron`; `denoland/deno` `ext/cron/01_cron.ts`, `lib.rs`, `local.rs`, `cron.rs` (via `gh api`); `denoland/docs` `runtime/fundamentals/cron.md` and `deploy/reference/cron.md`. Validation was probed on real Deno 2.9.8 (`Deno.cron` with an `AbortSignal`), and `tests/cron_test.ts` keeps that probe as a differential test: 78 inputs (46 strings, 21 object forms, 6 names, 5 backoff schedules) must get the same verdict from kvport as from `Deno.cron`.

| Topic | Deno |
|---|---|
| Signature | `Deno.cron(name, schedule, handler)` or `Deno.cron(name, schedule, { backoffSchedule, signal }, handler)`. Options come before the handler. |
| Name | at most 64 characters (`Cron name cannot exceed 64 characters: current length N`); only ASCII letters, digits, whitespace, `-` and `_`; duplicate → `Cron with this name already exists`. Deploy docs say 256 characters, but the runtime check (lib.rs) runs first. |
| Jobs | at most about 100 per process (`Too many crons`); Deploy Free: 10 per revision. |
| Time zone | UTC. |
| String schedule | 5 fields, separated by spaces or tabs, no leading or trailing space. `*`, values, ranges, lists, steps (`*/15`, `5/10` = 5 to max step 10), month and weekday names, and `L`, `LW`, `L-n`, `L-nW`, `nW` (day of month), `L`, `nL`, `n#k` (day of week). |
| Weekday numbers | **1 = Sunday … 7 = Saturday** (saffron compatible, `cron.rs` `parse_day_of_week`); `0` is rejected. Deno's runtime docs say 0-6 with 0 = Sunday; the source and the probe disagree with them. Names: `SUN`…`SAT`. |
| Object schedule | `{ minute, hour, dayOfMonth, month, dayOfWeek }`, each a number, `{ exact: n | n[] }` or `{ start?, end?, every? }`. Unset units smaller than the largest set one become 0 (day of month 1): `{ hour: { every: 6 } }` → `0 */6 * * *`, `{ month: 6 }` → `0 0 1 6 *`. `{ start }` → `start/1`, `{ end }` alone throws `Invalid cron schedule: start=undefined, end=5, every=undefined`. |
| Overlap | none: Deploy skips an invocation that is due while the same job still runs; the local runtime computes the next run only after the handler has finished. |
| Retries | `backoffSchedule`: at most 5 delays of 0 to 3 600 000 ms (`Invalid backoff schedule`). Deploy: no retry by default; the next scheduled run happens on time even if retries are pending, and a retry that coincides with a run is skipped. The local runtime retries with `[100, 1000, 5000, 30000, 60000]` by default and holds the schedule while retrying. |

## Cloudflare Cron Triggers (checked 2026-11-20)

From `developers.cloudflare.com/workers/configuration/cron-triggers` and `.../runtime-apis/handlers/scheduled` (raw pages from `cloudflare/cloudflare-docs`) and `.../workers/platform/limits`:

- 5 fields, UTC, Quartz-like extensions: `L` and `W` in day of month, `L` and `#` in day of week, names for months and weekdays.
- Weekdays 1 = Sunday … 7 = Saturday, the same numbering as Deno's parser, so numbers are copied unchanged.
- `scheduled(controller, env, ctx)`; `controller.cron` is the trigger string from the config. `dispatch` compares it with single spaces and upper case.
- 5 Cron Triggers per account on Workers Free, 1000 on Paid (`extract` warns above 5); changes take up to 15 minutes to propagate; 15 minutes of wall time per invocation.

Where the two may differ, `extract` and `scan` warn instead of guessing:

| Case | Warning |
|---|---|
| Wraparound range such as `SAT-SUN` or `22-2` | Deno (saffron) also matches the value just before the start; Cloudflare does not document wraparound. |
| Day of month and day of week both set | Deno runs when either matches; Cloudflare does not document it. |
| `L` alone in day of week | Deno reads it as Saturday; write `SAT`. |
| Other `L`/`W`/`#` forms | Not compared; check the next run times after deploying. |

## Design

- State: table `cron(name, lease, retry_at, attempt)` in the Durable Object.
- No overlap: `cronRun(name)` reads the row and takes the lease (`now + 15 min`) with no `await` in between, so two calls in the same object cannot both start. A second call while the lease is held returns `"skipped"`. The lease is cleared when the handler ends; if the isolate dies mid-run, it expires after 15 minutes (the wall-time limit of Cron Triggers and alarms) and stops blocking.
- Retries: after a failure with retries left, `retry_at = now + backoff[attempt]` and the alarm is armed. The existing alarm handler (TTL sweep, queue delivery) runs due retries and includes `MIN(retry_at)` when it re-arms. This reuses the alarm but not the queue table: a cron run is not a message, there is no payload, and `keysIfUndelivered` has no meaning here.
- After the last retry fails, or after a success, the row goes back to idle (`attempt = 0`).
- Errors are logged by class name only, as for queue handlers.

## Differences from Deno

- A scheduled run replaces a pending retry: success clears it, and a failure starts a new retry chain. Deploy would still run the pending retry; the local runtime would not run the scheduled tick at all.
- Default `backoffSchedule` is `[]` (no retry), as on Deploy, not the local runtime's `[100, 1000, 5000, 30000, 60000]`.
- Handlers run in the Durable Object of the `"default"` database, so CPU-heavy handlers compete with that database's requests. They get `{ name, env, kv }`.
- No per-revision job limit (Deploy Free: 10); the account's Cron Trigger limit applies instead (Free: 5 distinct schedules).
- A run that never finishes blocks the job for up to 15 minutes (lease), not until the process restarts.
- `signal` aborts unregister the job in the current isolate only; the trigger stays in `wrangler.jsonc`.

## Tests

- `tests/cron_test.ts` (Deno): the object-to-string table, the differential validation against `Deno.cron`, warnings, static extraction (literals across lines, comments and strings skipped, `cron.register` calls found too), entry-file import following, and the CLI.
- `tests/cron.test.ts` (workerd): `register` checks, `dispatch` matching by trigger string, no overlap under concurrent runs, an expired lease, retries by alarm after each backoff interval and the give-up, the default of no retry, a scheduled run replacing a retry, and a stale retry for an unregistered job.
- Checked once by hand: `examples/worker` under `wrangler dev --local`, `GET /cdn-cgi/local/scheduled?cron=*/5+*+*+*+*` ran the job (one more entry in the digest), and an unknown trigger logged the warning. Not run on a real Cloudflare account.

## Limits of the static extraction

`extract` reads only literal names and schedules: string, number, array and object literals, no variables, spreads or template strings with `${}`. Comments and string contents are skipped, but regex literals or nested template literals that contain quotes can confuse it; such calls are then reported as not converted or missed. Scanned code is never imported or run.
