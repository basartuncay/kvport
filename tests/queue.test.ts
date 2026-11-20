// Queue delivery on workerd, with time under test control: messages are enqueued with a 60 s delay
// (so the real alarm never fires during a test) and `step()` makes waiting messages due, runs the
// alarm handler in-object and then parks the rest 1e9 ms ahead. Gaps are read back with a small
// tolerance (`near`) because the clock moves a few ms during a run.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { openKv } from "../src/client.ts";
import { KvU64 } from "../src/codec/kvu64.ts";
import { DEFAULT_BACKOFF, type KvPortDO, LEASE_MS } from "../src/do.ts";

type Stub = DurableObjectStub<KvPortDO>;
type Q = { id: number; ts: number; attempt: number; leased: number };
const LATER = { delay: 60_000 };
const PARK = 1e9;

const fresh = (ns: DurableObjectNamespace = env.KVPORT_Q) => {
  const name = crypto.randomUUID();
  return { kv: openKv(ns, name), stub: ns.get(ns.idFromName(name)) as unknown as Stub };
};
const sql = <T = Record<string, unknown>>(stub: Stub, q: string, ...args: unknown[]) =>
  runInDurableObject(stub, (_i, s) => s.storage.sql.exec(q, ...args).toArray() as T[]);
const count = async (stub: Stub) => (await sql<{ n: number }>(stub, "SELECT n FROM qmeta"))[0].n;

/** One alarm run. Returns waiting messages with `gap` = ms from the run until they are due, and the next alarm. */
const step = (stub: Stub) =>
  runInDurableObject(stub, async (inst, s) => {
    s.storage.sql.exec("UPDATE queue SET ts = 0 WHERE leased = 0 AND ts >= ?", PARK);
    s.storage.sql.exec("UPDATE queue SET ts = 0 WHERE leased = 0 AND ts > 0 AND ts < ?", PARK);
    const t = Date.now();
    await inst.alarm();
    const rows = s.storage.sql.exec<Q>("SELECT id, ts, attempt, leased FROM queue ORDER BY id").toArray();
    const alarm = await s.storage.getAlarm();
    s.storage.sql.exec("UPDATE queue SET ts = ts + ? WHERE leased = 0", PARK);
    return { rows: rows.map((r) => ({ ...r, gap: r.ts - t })), alarm: alarm === null ? null : alarm - t };
  });

/** Rounds a measured gap to the expected schedule value when it is within 50 ms after it. */
const near = (gap: number, expected: number[]) => expected.find((e) => gap >= e && gap < e + 50) ?? gap;

afterEach(() => vi.restoreAllMocks());

it("delivers a message on the alarm and deletes it", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue({ id: "a", body: 1 }, LATER);
  expect(await count(stub)).toBe(1);
  expect((await step(stub)).rows).toEqual([]);
  expect((await kv.get(["done", "a"])).value).toEqual({ id: "a", body: 1 });
  expect(await count(stub)).toBe(0);
});

it("delay: the alarm is set for the due time", async () => {
  const { kv, stub } = fresh();
  const t = Date.now();
  await kv.enqueue({ id: "later" }, LATER);
  const alarm = await runInDurableObject(stub, (_i, s) => s.storage.getAlarm());
  expect(alarm! - t).toBeGreaterThanOrEqual(60_000);
  expect(alarm! - t).toBeLessThan(62_000);
  expect((await kv.get(["done", "later"])).versionstamp).toBe(null);
});

it("retries per backoffSchedule and succeeds on the third attempt", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue({ id: "r", fail: 2 }, { ...LATER, backoffSchedule: [1000, 5000] });
  let s = await step(stub);
  expect(s.rows).toMatchObject([{ attempt: 1, leased: 0 }]);
  expect(near(s.rows[0].gap, [1000])).toBe(1000);
  expect(near(s.alarm!, [1000])).toBe(1000);
  s = await step(stub);
  expect(s.rows).toMatchObject([{ attempt: 2 }]);
  expect(near(s.rows[0].gap, [5000])).toBe(5000);
  s = await step(stub);
  expect(s.rows).toEqual([]);
  expect((await kv.get(["attempts", "r"])).value).toBe(3);
  expect((await kv.get(["done", "r"])).value).toEqual({ id: "r", fail: 2 });
});

it("default schedule: 1 + 5 attempts, then the value goes to every keysIfUndelivered key", async () => {
  const { kv, stub } = fresh();
  const msg = { id: "d", fail: 99, payload: new Map([[1, 2n]]) };
  await kv.enqueue(msg, { ...LATER, keysIfUndelivered: [["dead", 1], ["dead", 2]] });
  const gaps: number[] = [];
  for (let i = 0; i < 6; i++) gaps.push(...(await step(stub)).rows.map((r) => near(r.gap, DEFAULT_BACKOFF)));
  expect(gaps).toEqual(DEFAULT_BACKOFF);
  expect((await kv.get(["attempts", "d"])).value).toBe(6);
  const [a, b] = await kv.getMany([["dead", 1], ["dead", 2]]);
  expect(a.value).toEqual(msg);
  expect(b.value).toEqual(msg);
  expect(a.versionstamp).toBe(b.versionstamp);
  expect(await count(stub)).toBe(0);
});

it("backoffSchedule [] means one attempt; without keysIfUndelivered the message is dropped", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue({ id: "once", fail: 1 }, { ...LATER, backoffSchedule: [] });
  expect((await step(stub)).rows).toEqual([]);
  expect((await kv.get(["attempts", "once"])).value).toBe(1);
  expect(await count(stub)).toBe(0);
});

it("atomic: enqueue is stored only when the commit succeeds", async () => {
  const { kv, stub } = fresh();
  await kv.atomic().check({ key: ["x"], versionstamp: null }).set(["x"], 1).enqueue({ id: "yes" }, LATER).commit();
  const failed = await kv.atomic().check({ key: ["x"], versionstamp: null }).enqueue({ id: "no" }, LATER).commit();
  expect(failed.ok).toBe(false);
  expect(await count(stub)).toBe(1);
  await step(stub);
  expect((await kv.get(["done", "yes"])).value).toEqual({ id: "yes" });
  expect((await kv.get(["done", "no"])).versionstamp).toBe(null);
});

it("a delivery whose isolate died counts as a failed attempt (bounded retries)", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue({ id: "crash" }, { ...LATER, backoffSchedule: [], keysIfUndelivered: [["dead", "crash"]] });
  // as left behind by a delivery that never finished: leased, attempt 1, lease deadline passed
  await sql(stub, "UPDATE queue SET leased = 1, attempt = 1, ts = 0");
  expect((await step(stub)).rows).toEqual([]);
  expect((await kv.get(["attempts", "crash"])).versionstamp).toBe(null); // handler not called again
  expect((await kv.get(["dead", "crash"])).value).toEqual({ id: "crash" });
});

it("a crashed delivery with retries left is requeued after the next backoff interval", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue({ id: "crash2" }, { ...LATER, backoffSchedule: [1000] });
  await sql(stub, "UPDATE queue SET leased = 1, attempt = 1, ts = 0");
  const s = await step(stub);
  expect(s.rows).toMatchObject([{ attempt: 1, leased: 0 }]);
  expect(near(s.rows[0].gap, [1000])).toBe(1000);
  expect((await kv.get(["attempts", "crash2"])).versionstamp).toBe(null); // not delivered in the same run
});

it("a running delivery holds a lease, so another alarm run does not deliver it twice", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue({ id: "lease" }, LATER);
  await sql(stub, "UPDATE queue SET leased = 1, attempt = 1, ts = ?", Date.now() + LEASE_MS);
  expect((await step(stub)).rows).toHaveLength(1);
  expect((await kv.get(["attempts", "lease"])).versionstamp).toBe(null);
});

it("handler errors are logged by class name only, never with the message value", async () => {
  const { kv, stub } = fresh();
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  await kv.enqueue({ id: "log", fail: 1, secret: "hunter2" }, LATER);
  await step(stub);
  const logged = spy.mock.calls.flat().map(String).join("\n");
  expect(logged).toMatch(/kvport: queue handler failed \(message \d+, attempt 1\): Error/);
  expect(logged).not.toContain("hunter2");
});

it("without an onQueue override messages wait in the queue", async () => {
  const { kv, stub } = fresh(env.KVPORT);
  await kv.enqueue({ id: "wait" }, LATER);
  const s = await step(stub);
  expect(s.rows).toMatchObject([{ attempt: 0 }]);
  expect(() => kv.listenQueue()).toThrow(/override onQueue/);
});

it("delivers at most 100 messages per alarm run and schedules a follow-up right away", async () => {
  const { kv, stub } = fresh();
  const op = kv.atomic();
  for (let i = 0; i < 150; i++) op.enqueue({ id: `m${i}` }, LATER);
  await op.commit();
  const s = await step(stub);
  expect(s.rows).toHaveLength(50);
  expect(s.alarm).not.toBe(null);
  expect(s.alarm!).toBeLessThan(50);
  expect((await step(stub)).rows).toEqual([]);
  expect(await count(stub)).toBe(0);
});

it("delivers in enqueue order", async () => {
  const { kv, stub } = fresh();
  for (const id of ["o1", "o2", "o3"]) await kv.enqueue({ id }, LATER);
  await step(stub);
  const order = (await kv.getMany([["done", "o1"], ["done", "o2"], ["done", "o3"]])).map((e) => e.versionstamp!);
  expect([...order].sort()).toEqual(order);
});

it("the queue holds at most 100,000 messages", async () => {
  const { kv, stub } = fresh();
  await sql(stub, "UPDATE qmeta SET n = 99999");
  await kv.enqueue("fits", LATER);
  const err = await kv.enqueue("full", LATER).catch((e) => e);
  expect(err).toBeInstanceOf(TypeError);
  expect(err.message).toBe("Queue is full (max 100000 messages)");
});

it("Queue is full rolls back a set in the same atomic and leaves the count unchanged", async () => {
  const { kv, stub } = fresh();
  await sql(stub, "UPDATE qmeta SET n = 100000");
  const err = await kv.atomic().set(["rb"], 1).enqueue("full", LATER).commit().catch((e) => e);
  expect(err).toBeInstanceOf(TypeError);
  expect(err.message).toBe("Queue is full (max 100000 messages)");
  expect((await kv.get(["rb"])).versionstamp).toBe(null);
  expect(await count(stub)).toBe(100000);
  expect(await sql(stub, "SELECT id FROM queue")).toEqual([]);
});

it("the object re-checks enqueue types: a string delay or backoff interval is rejected", async () => {
  const { stub } = fresh();
  const v = JSON.stringify("x");
  for (const e of [{ v, delay: "5", backoff: null, kiu: [] }, { v, delay: 0, backoff: ["100"], kiu: [] }, { v, delay: 0, backoff: "abc", kiu: [] }]) {
    expect(await stub.commit([], [], [e as never])).toEqual({ error: { name: "TypeError", message: "Invalid enqueue" } });
  }
  expect(await count(stub)).toBe(0);
});

it("an alarm run stops delivering at 70 % of its wall-clock budget and re-arms at once", async () => {
  const { kv, stub } = fresh();
  for (let i = 0; i < 5; i++) await kv.enqueue({ id: `slow${i}`, sleep: 400 }, LATER);
  await runInDurableObject(stub, (inst) => void ((inst as unknown as { alarmBudgetMs: number }).alarmBudgetMs = 1000));
  const s = await step(stub); // deadline 700 ms: the second delivery ends at ~800 ms
  expect(s.rows).toHaveLength(3);
  expect(s.alarm!).toBeLessThan(1000); // gap from the run's start: re-armed for its end (~800 ms), the rest are due
  expect((await kv.get(["done", "slow1"])).versionstamp).not.toBe(null);
});

it("kvport-only: keysIfUndelivered keys are validated (Deno 2.9.8 accepts and writes them unchecked)", async () => {
  const { kv } = fresh();
  await expect(kv.enqueue("x", { keysIfUndelivered: [[]] })).rejects.toThrow(/key cannot be empty/);
  await expect(kv.enqueue("x", { keysIfUndelivered: [["a".repeat(2100)]] })).rejects.toThrow(TypeError);
  const many = Array.from({ length: 101 }, (_, i) => ["k", i]);
  await expect(kv.enqueue("x", { keysIfUndelivered: many })).rejects.toThrow(/Too many keysIfUndelivered \(max 100\)/);
});

it("a handler gets the value as Deno would deliver it, and a kv for the same database", async () => {
  const { kv, stub } = fresh();
  await kv.enqueue(new Uint8Array([1, 2, 3]), LATER); // no id: the handler stores it under ["done", "raw", uuid]
  await kv.enqueue(new KvU64(7n), LATER);
  await step(stub);
  const vals = [];
  for await (const e of kv.list({ prefix: ["done", "raw"] })) vals.push(e.value);
  expect(vals).toHaveLength(2);
  expect(vals).toContainEqual(new Uint8Array([1, 2, 3]));
  expect(vals).toContainEqual({ value: 7n }); // as in Deno: a queued KvU64 arrives as a plain object
});
