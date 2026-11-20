// Deno.cron on workerd: dispatch by trigger string, no overlap per name, retries by alarm per backoffSchedule.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { cron } from "../src/cron.ts";
import { CRON_LEASE_MS, type KvPortDO } from "../src/do.ts";

type Stub = DurableObjectStub<KvPortDO>;
type Row = { name: string; lease: number; retry_at: number | null; attempt: number };
const fresh = () => env.KVPORT.get(env.KVPORT.idFromName(crypto.randomUUID())) as unknown as Stub;
const row = (stub: Stub, name: string) =>
  runInDurableObject(stub, (_i, s) => s.storage.sql.exec("SELECT * FROM cron WHERE name = ?", name).toArray()[0] as Row | undefined);
const run = (stub: Stub, name: string) => runInDurableObject(stub, (inst) => inst.cronRun(name));
/** Makes pending retries due and runs the alarm in-object. */
const alarm = (stub: Stub) =>
  runInDurableObject(stub, async (inst, s) => {
    s.storage.sql.exec("UPDATE cron SET retry_at = 0 WHERE retry_at IS NOT NULL");
    await inst.alarm();
  });
const uid = () => "t_" + crypto.randomUUID().replaceAll("-", "_");

afterEach(() => vi.restoreAllMocks());

it("register validates like Deno.cron and returns the trigger string", () => {
  const ac = new AbortController();
  const n = uid();
  expect(cron.register(n, { hour: { every: 6 } }, { signal: ac.signal }, () => {})).toBe("0 */6 * * *");
  expect(() => cron.register(n, "* * * * *", () => {})).toThrow("Cron with this name already exists");
  expect(() => cron.register("a.b", "* * * * *", () => {})).toThrow("Invalid cron name");
  expect(() => cron.register(uid(), "* * * * 0", () => {})).toThrow("Invalid cron schedule");
  expect(() => cron.register(uid(), "* * * * *", { backoffSchedule: [1, 2, 3, 4, 5, 6] }, () => {})).toThrow(
    "Invalid backoff schedule",
  );
  expect(() => cron.register(uid(), "* * * * *", {})).toThrow("a handler is required");
  ac.abort();
  expect(cron.list().some((j) => j.name === n)).toBe(false);
});

it("dispatch runs every job whose schedule equals event.cron, in the default database", async () => {
  const ac = new AbortController();
  const [a, b, c] = [uid(), uid(), uid()];
  cron.register(a, "7 3 * * *", { signal: ac.signal }, ({ kv }) => kv.set(["ran", a], true));
  cron.register(b, { minute: 7, hour: 3 }, { signal: ac.signal }, async ({ kv }) => void await kv.set(["ran", b], true));
  cron.register(c, "8 3 * * *", { signal: ac.signal }, ({ kv }) => kv.set(["ran", c], true));
  const res = await cron.dispatch({ cron: "7  3 * * *" }, env);
  expect(res).toEqual({ [a]: "ok", [b]: "ok" });
  const { openKv } = await import("../src/client.ts");
  const kv = openKv(env.KVPORT);
  expect((await kv.get(["ran", a])).value).toBe(true);
  expect((await kv.get(["ran", c])).value).toBe(null);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await cron.dispatch({ cron: "9 9 9 9 *" }, env)).toEqual({});
  ac.abort();
});

it("a second run of the same name while one is in progress is skipped", async () => {
  const ac = new AbortController();
  const n = uid();
  let active = 0, max = 0, runs = 0;
  cron.register(n, "* * * * *", { signal: ac.signal }, async () => {
    runs++;
    max = Math.max(max, ++active);
    await new Promise((r) => setTimeout(r, 200));
    active--;
  });
  const stub = fresh();
  const [r1, r2] = await Promise.all([run(stub, n), new Promise((r) => setTimeout(r, 50)).then(() => run(stub, n))]);
  expect([r1, r2]).toEqual(["ok", "skipped"]);
  expect([runs, max]).toEqual([1, 1]);
  expect((await row(stub, n))!.lease).toBe(0);
  expect(await run(stub, n)).toBe("ok"); // free again
  ac.abort();
});

it("an expired lease (isolate died mid-run) no longer blocks", async () => {
  const ac = new AbortController();
  const n = uid();
  cron.register(n, "* * * * *", { signal: ac.signal }, () => {});
  const stub = fresh();
  await runInDurableObject(stub, (_i, s) => {
    s.storage.sql.exec("INSERT INTO cron VALUES (?, ?, NULL, 0)", n, Date.now() + CRON_LEASE_MS);
  });
  expect(await run(stub, n)).toBe("skipped");
  await runInDurableObject(stub, (_i, s) => void s.storage.sql.exec("UPDATE cron SET lease = ?", Date.now() - 1));
  expect(await run(stub, n)).toBe("ok");
  ac.abort();
});

it("failed runs are retried by the alarm after each backoff interval, then given up", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const ac = new AbortController();
  const n = uid();
  let calls = 0;
  cron.register(n, "* * * * *", { backoffSchedule: [1000, 60_000], signal: ac.signal }, () => {
    calls++;
    throw new Error("boom");
  });
  const stub = fresh();
  const t = Date.now();
  expect(await run(stub, n)).toBe("failed");
  let r = (await row(stub, n))!;
  expect(r.attempt).toBe(1);
  expect(r.retry_at! - t).toBeGreaterThanOrEqual(1000);
  expect(r.retry_at! - t).toBeLessThan(1500);
  expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBe(r.retry_at);

  const t2 = Date.now();
  await alarm(stub); // retry 1 fails -> retry 2 in 60 s
  r = (await row(stub, n))!;
  expect(r.attempt).toBe(2);
  expect(r.retry_at! - t2).toBeGreaterThanOrEqual(60_000);
  expect(r.retry_at! - t2).toBeLessThan(61_000);

  await alarm(stub); // retry 2 fails -> no retries left
  expect(await row(stub, n)).toEqual({ name: n, lease: 0, retry_at: null, attempt: 0 });
  expect(calls).toBe(3);
  expect(log).toHaveBeenCalledWith(`kvport: cron job "${n}" failed (retry 2 of 2): Error`);
  ac.abort();
});

it("no backoffSchedule: a failure is not retried (Deno Deploy default)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ac = new AbortController();
  const n = uid();
  cron.register(n, "* * * * *", { signal: ac.signal }, () => Promise.reject(new TypeError("x")));
  const stub = fresh();
  expect(await run(stub, n)).toBe("failed");
  expect((await row(stub, n))!.retry_at).toBe(null);
  ac.abort();
});

it("a retry succeeds and resets the counter; a scheduled run supersedes a pending retry", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ac = new AbortController();
  const n = uid();
  let calls = 0;
  cron.register(n, "* * * * *", { backoffSchedule: [10_000, 10_000], signal: ac.signal }, () => {
    if (++calls % 2 === 1) throw new Error("odd");
  });
  const stub = fresh();
  expect(await run(stub, n)).toBe("failed"); // 1
  await alarm(stub); // 2: ok
  expect(await row(stub, n)).toEqual({ name: n, lease: 0, retry_at: null, attempt: 0 });

  expect(await run(stub, n)).toBe("failed"); // 3: retry pending
  expect(await run(stub, n)).toBe("ok"); // 4: scheduled run, clears the retry
  expect((await row(stub, n))!.retry_at).toBe(null);
  await alarm(stub);
  expect(calls).toBe(4);
  ac.abort();
});

it("a pending retry for a job that is no longer registered is dropped", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const stub = fresh();
  await runInDurableObject(stub, (_i, s) => void s.storage.sql.exec("INSERT INTO cron VALUES ('gone', 0, 5, 1)"));
  await alarm(stub);
  expect((await row(stub, "gone"))!.retry_at).toBe(null);
  expect(await runInDurableObject(stub, (_i, s) => s.storage.getAlarm())).toBe(null);
});

const until = async (cond: () => boolean) => {
  while (!cond()) await new Promise((r) => setTimeout(r, 5));
};
/**
 * Registers a job whose i-th run waits until the test calls `gates[i]()`. Plain flags polled inside the object: a
 * promise resolved from the test's context would be cross-context I/O in workerd.
 */
const gated = (name: string, signal: AbortSignal, gates: (() => void)[]) =>
  cron.register(name, "* * * * *", { signal }, async () => {
    let open = false;
    gates.push(() => void (open = true));
    await until(() => open);
  });

it("an overrun run does not release the lease of the run that took over after it expired", async () => {
  const ac = new AbortController();
  const n = uid();
  const gates: (() => void)[] = [];
  gated(n, ac.signal, gates);
  const stub = fresh();
  const r1 = run(stub, n);
  await until(() => gates.length === 1);
  await runInDurableObject(stub, (_i, s) => void s.storage.sql.exec("UPDATE cron SET lease = ?", Date.now() - 1));
  const r2 = run(stub, n);
  await until(() => gates.length === 2);
  gates[0]();
  expect(await r1).toBe("ok");
  expect(await run(stub, n)).toBe("skipped"); // run 2 still holds its lease
  gates[1]();
  expect(await r2).toBe("ok");
  expect((await row(stub, n))!.lease).toBe(0);
  ac.abort();
});

it("a retry made not-due during the retry loop waits for its new backoff", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ac = new AbortController();
  const [a, b] = [uid(), uid()];
  const gates: (() => void)[] = [];
  gated(a, ac.signal, gates);
  let bCalls = 0;
  cron.register(b, "* * * * *", { backoffSchedule: [60_000], signal: ac.signal }, () => {
    bCalls++;
    throw new Error("b");
  });
  const stub = fresh();
  await runInDurableObject(stub, (_i, s) => {
    s.storage.sql.exec("INSERT INTO cron VALUES (?, 0, 0, 0), (?, 0, 1, 0)", a, b);
  });
  const alarmDone = runInDurableObject(stub, (inst) => inst.alarm());
  await until(() => gates.length === 1); // a's retry runs; b's retry is in the loop's list
  expect(await run(stub, b)).toBe("failed"); // scheduled run: b's next retry is 60 s away
  gates[0]();
  await alarmDone;
  expect(bCalls).toBe(1);
  expect((await row(stub, b))!.retry_at! - Date.now()).toBeGreaterThan(50_000);
  ac.abort();
});

it("cron retries stop at the alarm budget, keep retry_at (also while running) and re-arm the alarm", async () => {
  const ac = new AbortController();
  const [a, b] = [uid(), uid()];
  const gates: (() => void)[] = [];
  gated(a, ac.signal, gates);
  let bCalls = 0;
  cron.register(b, "* * * * *", { signal: ac.signal }, () => void bCalls++);
  const stub = fresh();
  await runInDurableObject(stub, (inst, s) => {
    (inst as unknown as { alarmBudgetMs: number }).alarmBudgetMs = 100;
    s.storage.sql.exec("INSERT INTO cron VALUES (?, 0, 0, 0), (?, 0, 1, 0)", a, b);
  });
  // read b's state in the same event as the alarm: the re-armed alarm cannot fire in between
  const alarmDone = runInDurableObject(stub, async (inst, s) => {
    await inst.alarm();
    return [bCalls, s.storage.sql.exec("SELECT retry_at FROM cron WHERE name = ?", b).one().retry_at];
  });
  await until(() => gates.length === 1);
  const mid = (await row(stub, a))!;
  expect(mid.retry_at).toBe(mid.lease); // a cut-off retry is picked up again after its lease
  await new Promise((r) => setTimeout(r, 120));
  gates[0]();
  expect(await alarmDone).toEqual([0, 1]); // b was not run and kept its retry_at
  expect((await row(stub, a))!.retry_at).toBe(null);
  await until(() => bCalls === 1); // the alarm was re-armed for now and runs b's retry
  expect((await row(stub, b))!.retry_at).toBe(null);
  ac.abort();
});
