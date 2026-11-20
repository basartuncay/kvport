// kv.watch on workerd: cleanup, limits, fan-out, reconnect and the non-commit write paths
// (expiry sweep, queue dead letters, import). Deno-observable behaviour is in conformance/cases/watch.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { openKv } from "../src/client.ts";
import { encodeKey } from "../src/codec/key.ts";
import { encodeValue } from "../src/codec/value.ts";
import type { KvPortDO } from "../src/do.ts";
import worker from "../src/index.ts";

type Stub = DurableObjectStub<KvPortDO>;
type Reader = ReadableStreamDefaultReader<{ key: unknown; value: unknown; versionstamp: string | null }[]>;

const fresh = (ns: DurableObjectNamespace = env.KVPORT) => {
  const name = crypto.randomUUID();
  return { kv: openKv(ns, name), stub: ns.get(ns.idFromName(name)) as unknown as Stub };
};
const sockets = (stub: Stub) => runInDurableObject(stub, (_i, s) => s.getWebSockets().length);
const rows = (stub: Stub) =>
  runInDurableObject(stub, (_i, s) => s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM watch").one().n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => Promise<boolean>, ms = 3000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(20)) if (await f()) return;
  throw new Error("condition not reached");
}
async function next(r: Reader, ms = 3000) {
  const x = await Promise.race([r.read(), sleep(ms).then(() => { throw new Error("no emit"); })]);
  if (x.done) throw new Error("stream ended");
  return x.value;
}

it("cancel closes the socket and deletes the watch rows", async () => {
  const { kv, stub } = fresh();
  const r = kv.watch([["a"], ["b"]]).getReader() as Reader;
  await next(r);
  expect(await rows(stub)).toBe(2);
  expect(await sockets(stub)).toBe(1);
  await r.cancel();
  await until(async () => (await rows(stub)) === 0 && (await sockets(stub)) === 0);
});

it("per-database limit: the next watch errors with TypeError, and a freed slot can be reused", async () => {
  const { kv, stub } = fresh(env.KVPORT_W);
  const rs = [1, 2, 3].map((i) => kv.watch([["k", i]]).getReader() as Reader);
  for (const r of rs) await next(r);
  const over = kv.watch([["k", 4]]).getReader();
  await expect(over.read()).rejects.toThrow(new TypeError("Too many watchers (max 3 per database)"));
  await rs[0].cancel();
  await until(async () => (await sockets(stub)) === 2);
  const again = kv.watch([["k", 4]]).getReader() as Reader;
  expect((await next(again))[0].key).toEqual(["k", 4]);
  for (const r of [...rs.slice(1), again]) await r.cancel();
});

it("per-key limit: a third watcher of one key errors; other keys still work", async () => {
  const { kv, stub } = fresh(env.KVPORT_W);
  const a = kv.watch([["k"]]).getReader() as Reader;
  const b = kv.watch([["x"], ["k"]]).getReader() as Reader;
  await next(a);
  await next(b);
  await expect(kv.watch([["k"]]).getReader().read()).rejects.toThrow(
    new TypeError("Too many watchers for one key (max 2)"),
  );
  await until(async () => (await sockets(stub)) === 2);
  expect(await rows(stub)).toBe(3);
  await a.cancel();
  await b.cancel();
});

it("duplicate keys in one watch count toward the per-key limit", async () => {
  const { kv } = fresh(env.KVPORT_W);
  await expect(kv.watch([["d"], ["d"], ["d"]]).getReader().read()).rejects.toThrow(
    new TypeError("Too many watchers for one key (max 2)"),
  );
  const ok = kv.watch([["d"], ["d"]]).getReader() as Reader;
  expect(await next(ok)).toHaveLength(2);
  await ok.cancel();
});

it("the public Worker route does not expose the watch upgrade", async () => {
  const res = await worker.fetch(new Request("https://x/watch", { headers: { Upgrade: "websocket" } }), env as never);
  expect(res.status).toBe(404);
  expect((res as Response & { webSocket?: unknown }).webSocket ?? null).toBe(null);
});

it("100 watchers of one key all get the change; watchers of other keys get nothing", async () => {
  const { kv } = fresh();
  const same = Array.from({ length: 100 }, () => kv.watch([["hot"]]).getReader() as Reader);
  const other = Array.from({ length: 10 }, (_, i) => kv.watch([["cold", i]]).getReader() as Reader);
  for (const r of [...same, ...other]) await next(r);
  const res = await kv.set(["hot"], "x");
  for (const r of same) expect((await next(r))[0]).toEqual({ key: ["hot"], value: "x", versionstamp: res.versionstamp });
  for (const [i, r] of other.entries()) {
    const c = await kv.set(["cold", i], i);
    expect((await next(r))[0].versionstamp).toBe(c.versionstamp); // first emit is its own change
  }
  for (const r of [...same, ...other]) await r.cancel();
});

it("reconnects after a dropped socket and delivers the change made while it was gone", async () => {
  const { kv, stub } = fresh();
  const r = kv.watch([["a"]]).getReader() as Reader;
  await next(r);
  await runInDurableObject(stub, (_i, s) => s.getWebSockets()[0].close(1011, "gone"));
  const res = await kv.set(["a"], "while away");
  expect((await next(r))[0]).toEqual({ key: ["a"], value: "while away", versionstamp: res.versionstamp });
  await until(async () => (await sockets(stub)) === 1 && (await rows(stub)) === 1);
  await r.cancel();
});

it("a reconnect without changes does not emit again", async () => {
  const { kv, stub } = fresh();
  await kv.set(["a"], 1);
  const r = kv.watch([["a"]]).getReader() as Reader;
  await next(r);
  await runInDurableObject(stub, (_i, s) => s.getWebSockets()[0].close(1011, "gone"));
  await until(async () => (await sockets(stub)) === 1 && (await rows(stub)) === 1);
  const res = await kv.set(["a"], 2);
  expect((await next(r))[0].versionstamp).toBe(res.versionstamp);
  await r.cancel();
});

it("the expiry sweep emits null", async () => {
  const { kv, stub } = fresh();
  await kv.set(["e"], 1, { expireIn: 60_000 });
  const r = kv.watch([["e"]]).getReader() as Reader;
  expect((await next(r))[0].value).toBe(1);
  await runInDurableObject(stub, async (inst, s) => {
    s.storage.sql.exec("UPDATE kv SET expires = 1");
    await inst.alarm();
  });
  expect((await next(r))[0]).toEqual({ key: ["e"], value: null, versionstamp: null });
  await r.cancel();
});

it("a queue dead-letter write to keysIfUndelivered emits", async () => {
  const { kv, stub } = fresh(env.KVPORT_Q);
  const r = kv.watch([["dl"]]).getReader() as Reader;
  await next(r);
  await kv.enqueue({ id: "x", fail: 99 }, { delay: 60_000, backoffSchedule: [], keysIfUndelivered: [["dl"]] });
  await runInDurableObject(stub, async (inst, s) => {
    s.storage.sql.exec("UPDATE queue SET ts = 0");
    await inst.alarm();
  });
  expect((await next(r))[0].value).toEqual({ id: "x", fail: 99 });
  await r.cancel();
});

it("an admin import emits", async () => {
  const { kv, stub } = fresh();
  const r = kv.watch([["imp"]]).getReader() as Reader;
  await next(r);
  await runInDurableObject(stub, (inst) =>
    inst.importBatch([{ k: encodeKey(["imp"]).slice().buffer as ArrayBuffer, v: encodeValue("in") }]));
  expect((await next(r))[0].value).toBe("in");
  await r.cancel();
});

it("the object rejects malformed, binary, oversized and repeated watch requests with 1008, and plain fetches with 404", async () => {
  const { stub } = fresh();
  expect((await stub.fetch("http://kvport/watch")).status).toBe(404);
  const open = async () => {
    const ws = (await stub.fetch("http://kvport/watch", { headers: { Upgrade: "websocket" } })).webSocket!;
    const closed = new Promise<number>((res) => ws.addEventListener("close", (e) => res(e.code)));
    const msgs: string[] = [];
    ws.addEventListener("message", (e) => void msgs.push(e.data as string));
    ws.accept();
    return { ws, closed, msgs };
  };
  for (const bad of ["garbage", new Uint8Array([123]).buffer, JSON.stringify({ keys: ["AQ=="], pad: "x".repeat(70_000) }), JSON.stringify({ keys: [] }), JSON.stringify({ keys: ["!!"] }), JSON.stringify({ keys: ["AQ=="], vs: ["x"] })]) {
    const c = await open();
    c.ws.send(bad);
    expect(await c.closed).toBe(1008);
  }
  const c = await open();
  const key = btoa(String.fromCharCode(...encodeKey(["a"])));
  c.ws.send(JSON.stringify({ keys: [key] }));
  await until(async () => c.msgs.length === 1);
  expect(JSON.parse(c.msgs[0])).toEqual([null]);
  c.ws.send(JSON.stringify({ keys: [key] }));
  expect(await c.closed).toBe(1008);
  await until(async () => (await rows(stub)) === 0);
});

it("10 keys with 64 KiB values fit in one message", async () => {
  const { kv } = fresh();
  const keys = Array.from({ length: 10 }, (_, i) => ["big", i]);
  for (const k of keys) await kv.set(k, new Uint8Array(65_000).fill(7));
  const r = kv.watch(keys).getReader() as Reader;
  const e = await next(r);
  expect(e.map((x) => (x.value as Uint8Array).length)).toEqual(keys.map(() => 65_000));
  await r.cancel();
});
