import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { openKv } from "../src/client.ts";
import { encodeKey } from "../src/codec/key.ts";
import { encodeValue } from "../src/codec/value.ts";
import type { KvPortDO } from "../src/do.ts";

const fresh = () => {
  const name = crypto.randomUUID();
  const stub = env.KVPORT.get(env.KVPORT.idFromName(name)) as unknown as DurableObjectStub<KvPortDO>;
  return { kv: openKv(env.KVPORT, name), stub };
};
const rowCount = (stub: DurableObjectStub<KvPortDO>) =>
  runInDurableObject(stub, (_i, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM kv").one().n);

it("versionstamps increase strictly across 1000 commits", async () => {
  const { kv } = fresh();
  let prev = "";
  for (let i = 0; i < 1000; i++) {
    const { versionstamp } = await kv.set(["k", i % 7], i);
    expect(versionstamp > prev).toBe(true);
    prev = versionstamp;
  }
});

it("expired rows are invisible to reads and checks, and the alarm deletes them", async () => {
  const { kv, stub } = fresh();
  await kv.set(["e"], 1, { expireIn: 60_000 });
  await kv.set(["keep"], 2);
  // move the expiry into the past without waiting; the alarm stays scheduled for +60 s
  await runInDurableObject(stub, (_i, s) => void s.storage.sql.exec("UPDATE kv SET expires = 1 WHERE expires IS NOT NULL"));
  expect((await kv.get(["e"])).value).toBe(null);
  const listed = [];
  for await (const e of kv.list({ prefix: [] })) listed.push(e.key);
  expect(listed).toEqual([["keep"]]);
  expect((await kv.atomic().check({ key: ["e"], versionstamp: null }).commit()).ok).toBe(true);
  expect(await rowCount(stub)).toBe(2);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await rowCount(stub)).toBe(1);
});

it("importBatch + digest are deterministic and match the fixed wire format", async () => {
  const entries = [[["b"], { x: 1 }], [["a", 1n], "s"], [["a"], new Uint8Array([1, 2])]].map(([k, v]) => ({
    k: encodeKey(k as never).slice().buffer as ArrayBuffer,
    v: encodeValue(v),
  }));
  const one = fresh().stub, two = fresh().stub;
  expect(await one.importBatch(entries)).toBe(3);
  await two.importBatch(entries.slice(2));
  await two.importBatch(entries.slice(0, 2).reverse());
  const d1 = await one.digest(), d2 = await two.digest();
  expect(d1).toEqual(d2);
  const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
  const sorted = [entries[2], entries[1], entries[0]]; // key order: ["a"] < ["a", 1n] < ["b"]
  const text = sorted.map((e) => `${b64(e.k)}\t${e.v}\n`).join("");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  expect(d1).toEqual({ count: 3, sha256: [...hash].map((x) => x.toString(16).padStart(2, "0")).join("") });
  // called in-object: an RPC throw would be reported by the pool as an unhandled DO error
  await runInDurableObject(one, (o) => {
    expect(() => o.importBatch(Array(501).fill(entries[0]))).toThrow(TypeError);
    expect(() => o.importBatch([{ k: new ArrayBuffer(0), v: "1" }])).toThrow(TypeError);
    expect(() => o.importBatch([{ k: entries[0].k, v: "{bad" }])).toThrow();
    // non-canonical encodings of the integer 5 (canonical: 15 05) are rejected, the canonical one is not
    for (const k of [[0x1d, 0x01, 0x05], [0x16, 0x00, 0x05]]) {
      expect(() => o.importBatch([{ k: new Uint8Array(k).buffer, v: entries[0].v }])).toThrow(TypeError);
    }
    expect(o.importBatch([{ k: new Uint8Array([0x15, 0x05]).buffer, v: entries[0].v }])).toBe(1);
  });
});

it("a key part with a leading U+FEFF is listed and read back unchanged", async () => {
  const { kv } = fresh();
  await kv.set(["\ufeffadmin"], 1);
  const listed = [];
  for await (const e of kv.list({ prefix: [] })) listed.push(e.key);
  expect(listed).toEqual([["\ufeffadmin"]]);
  expect((await kv.get(["\ufeffadmin"])).key).toEqual(["\ufeffadmin"]);
});

it("SQL-injection-shaped keys and values round-trip as data", async () => {
  const { kv, stub } = fresh();
  const evil = "'); DROP TABLE kv;--";
  await kv.set([evil], evil);
  expect(await kv.get([evil])).toMatchObject({ key: [evil], value: evil });
  expect(await rowCount(stub)).toBe(1);
});

it("DO errors keep their class in the client", async () => {
  const { kv } = fresh();
  await kv.set(["n"], 1);
  await expect(kv.atomic().sum(["n"], 1n).commit()).rejects.toBeInstanceOf(TypeError);
});

it("expireIn far past the alarm limit (year 2189) writes and does not throw", async () => {
  const { kv, stub } = fresh();
  const r = await kv.set(["long"], "v", { expireIn: 6e12 });
  expect(r.ok).toBe(true);
  expect((await kv.get(["long"])).value).toBe("v");
  const alarm = await runInDurableObject(stub, (_i, s) => s.storage.getAlarm());
  expect(alarm).toBe(Date.UTC(2189, 0, 1));
  expect(await runDurableObjectAlarm(stub)).toBe(true); // sweep keeps the row and reschedules at the cap
  expect((await kv.get(["long"])).value).toBe("v");
});
