// Deno.cron on Workers: register handlers at module top level, call dispatch from scheduled(). See docs/cron.md.
// Runs happen inside the KvPortDO of database "default" (env.KVPORT): the lease row there stops overlap per name,
// and failed runs are retried by its alarm per backoffSchedule.
import type { KvPort } from "./client.ts";
import {
  checkCronBackoff,
  checkCronName,
  type CronSchedule,
  normalizeCron,
  parseCron,
  scheduleToString,
} from "./cron_schedule.ts";

export type { CronSchedule, CronScheduleExpression } from "./cron_schedule.ts";

/** Context passed to a handler. Deno handlers take no arguments, so existing ones keep working. */
export interface CronContext {
  name: string;
  /** The Durable Object's env: the same bindings as the Worker. */
  env: Record<string, unknown>;
  /** The "default" database, called in-process. */
  kv: KvPort;
}
export type CronHandler = (ctx: CronContext) => unknown;
export interface CronOptions {
  /** Retry delays in ms after a failed run: at most 5, each at most 3 600 000. Default: no retry (as on Deno Deploy). */
  backoffSchedule?: number[];
  /** Aborting it unregisters the job in this isolate. */
  signal?: AbortSignal;
}
export interface CronJob {
  name: string;
  cron: string;
  handler: CronHandler;
  backoff: number[];
}
export type CronResult = "ok" | "failed" | "skipped" | "unknown";

/** Deno's local limit (ext/cron/local.rs MAX_CRONS). */
export const MAX_CRONS = 100;
const jobs = new Map<string, CronJob>();

/**
 * Deno.cron(name, schedule, handler) or Deno.cron(name, schedule, options, handler), with Deno's checks and messages.
 * `(name, schedule, handler, options)` is accepted too. Returns the cron string to put in wrangler `triggers.crons`.
 */
function register(
  name: string,
  schedule: string | CronSchedule,
  a: CronHandler | CronOptions,
  b?: CronHandler | CronOptions,
): string {
  checkCronName(name);
  if (schedule === undefined) {
    throw new TypeError("Cannot create cron job, a schedule is required: received 'undefined'");
  }
  const str = scheduleToString(schedule);
  let handler: CronHandler, opts: CronOptions | undefined;
  if (typeof a === "function") {
    if (typeof b === "function") {
      throw new TypeError("Cannot create cron job, a single handler is required: two handlers were specified");
    }
    [handler, opts] = [a, b];
  } else if (typeof b === "function") {
    [handler, opts] = [b, a];
  } else {
    throw new TypeError("Cannot create cron job: a handler is required");
  }
  if (jobs.size >= MAX_CRONS) throw new TypeError("Too many crons");
  if (jobs.has(name)) throw new TypeError("Cron with this name already exists");
  const { cron } = parseCron(str);
  const backoff = checkCronBackoff(opts?.backoffSchedule);
  jobs.set(name, { name, cron, handler, backoff });
  opts?.signal?.addEventListener("abort", () => jobs.delete(name), { once: true });
  return cron;
}

type Ns = { idFromName(name: string): unknown; get(id: never): unknown };

/**
 * Runs every job whose schedule equals `event.cron` (the trigger that fired). Never throws for a failed handler:
 * kvport retries per backoffSchedule, so Cloudflare does not need to.
 */
async function dispatch(event: { cron: string }, env: { KVPORT: unknown }): Promise<Record<string, CronResult>> {
  const want = normalizeCron(event.cron);
  const due = [...jobs.values()].filter((j) => normalizeCron(j.cron) === want);
  if (due.length === 0) {
    console.warn(`kvport: no cron.register() job for trigger "${event.cron}"`);
    return {};
  }
  const ns = env.KVPORT as Ns;
  const stub = ns.get(ns.idFromName("default") as never) as { cronRun(name: string): Promise<CronResult> };
  const res = await Promise.all(due.map((j) => stub.cronRun(j.name)));
  return Object.fromEntries(due.map((j, i) => [j.name, res[i]]));
}

export const cron = {
  register,
  dispatch,
  /** Registered jobs (name, cron string, backoff). */
  list: (): CronJob[] => [...jobs.values()],
};

/** Used by KvPortDO. */
export const cronJob = (name: string) => jobs.get(name);
