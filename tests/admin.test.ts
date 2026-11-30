import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { handleAdmin } from "../src/admin.ts";
import { openKv } from "../src/client.ts";
import { KvU64 } from "../src/codec/kvu64.ts";
import { encodeKey } from "../src/codec/key.ts";
import { encodeValue } from "../src/codec/value.ts";

const TOKEN = "t".repeat(40);
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const line = (key: unknown[], v: unknown) => JSON.stringify({ k: b64(encodeKey(key as never)), v: encodeValue(v) });
const call = (path: string, init: RequestInit = {}, token: string | null = TOKEN, e: unknown = env) =>
  handleAdmin(
    new Request("https://x" + path, { ...init, headers: token ? { authorization: `Bearer ${token}`, ...init.headers } : init.headers }),
    e as never,
  ) as Promise<Response>;
const post = (body: string, db = "") => call(`/__kvport/import${db}`, { method: "POST", body });
const digest = async (db = "") => (await call(`/__kvport/digest${db}`)).json() as Promise<{ count: number; sha256: string }>;
const hex = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

it("non-admin path returns null", async () => {
  expect(await handleAdmin(new Request("https://x/other"), env as never)).toBe(null);
});

it("feature off without a long secret", async () => {
  for (const t of [undefined, "short"]) {
    const e = { KVPORT: env.KVPORT, KVPORT_ADMIN_TOKEN: t };
    expect((await call("/__kvport/digest", {}, t ?? "x", e)).status).toBe(404);
    expect((await call("/__kvport/import", { method: "POST", body: "" }, t ?? "x", e)).status).toBe(404);
  }
});

it("wrong or missing token gives 401", async () => {
  expect((await call("/__kvport/digest", {}, "wrong")).status).toBe(401);
  expect((await call("/__kvport/digest", {}, null)).status).toBe(401);
  expect((await call("/__kvport/import", { method: "POST", body: "" }, "w".repeat(40))).status).toBe(401);
});

it("method and db name checks", async () => {
  expect((await call("/__kvport/import")).status).toBe(405);
  expect((await call("/__kvport/digest?db=a/b")).status).toBe(400);
  expect((await call("/__kvport/digest?db=" + "a".repeat(65))).status).toBe(400);
});

it("size limits give 413", async () => {
  const big = await call("/__kvport/import?db=big", { method: "POST", body: "x".repeat(2 * 1024 * 1024) });
  expect(big.status).toBe(413);
  const lines = Array.from({ length: 501 }, (_, i) => line(["n", i], i)).join("\n");
  expect((await post(lines, "?db=many")).status).toBe(413);
  expect((await digest("?db=many")).count).toBe(0);
});

it("invalid lines give 400 with line number and write nothing", async () => {
  const ok = line(["a"], 1);
  const bad = [
    '{"k":"!!!!","v":"x"}',
    JSON.stringify({ k: b64(new Uint8Array([0xff, 0xff])), v: encodeValue(1) }),
    // non-canonical encodings of the integer 5 (canonical: 15 05)
    JSON.stringify({ k: b64(new Uint8Array([0x1d, 0x01, 0x05])), v: encodeValue(1) }),
    JSON.stringify({ k: b64(new Uint8Array([0x16, 0x00, 0x05])), v: encodeValue(1) }),
    JSON.stringify({ k: b64(encodeKey(["a"])), v: 5 }),
    JSON.stringify({ k: b64(encodeKey(["a"])), v: "garbage" }),
    "not json",
  ];
  for (const b of bad) {
    const res = await post(`${ok}\n\n${b}\n`, "?db=bad");
    expect(res.status).toBe(400);
    expect((await res.json() as { line: number }).line).toBe(3);
  }
  expect((await digest("?db=bad")).count).toBe(0);
});

it("valid import matches the digest algorithm and is readable via openKv", async () => {
  const rows: [unknown[], unknown][] = [
    [["map"], new Map([["a", 1]])],
    [["u64"], new KvU64(42n)],
    [["bytes"], new Uint8Array([1, 2, 3])],
    [[10n, "x"], "big"],
  ];
  const lines = rows.map(([k, v]) => ({ k: b64(encodeKey(k as never)), v: encodeValue(v) }));
  const header = JSON.stringify({ kvport: 1, exportedAt: "now", source: "t" });
  const res = await post([header, ...lines.map((l) => JSON.stringify(l))].join("\n") + "\n", "?db=a");
  expect(await res.json()).toEqual({ imported: 4 });
  expect(res.headers.get("cache-control")).toBe("no-store");

  const sorted = [...lines].sort((x, y) => {
    const a = atob(x.k), b = atob(y.k);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const d = await digest("?db=a");
  expect(d).toEqual({ count: 4, sha256: await hex(sorted.map((l) => l.k + "\t" + l.v + "\n").join("")) });

  const kv = openKv(env.KVPORT, "a");
  expect((await kv.get<Map<string, number>>(["map"])).value).toEqual(new Map([["a", 1]]));
  expect((await kv.get<KvU64>(["u64"])).value).toEqual(new KvU64(42n));
  expect((await kv.get<Uint8Array>(["bytes"])).value).toEqual(new Uint8Array([1, 2, 3]));
  expect((await kv.get([10n, "x"])).value).toBe("big");
  expect((await digest("?db=b")).count).toBe(0);
});

it("a value near the 64 KiB limit with a long JSON encoding imports (7000 random doubles)", async () => {
  const doubles = Array.from({ length: 7000 }, () => Math.random() * 1e300);
  const l = { k: b64(encodeKey(["d"])), v: encodeValue(doubles) };
  expect(l.v.length).toBeGreaterThan(96 * 1024);
  const res = await post(JSON.stringify(l) + "\n", "?db=dbl");
  expect(await res.json()).toEqual({ imported: 1 });
  expect(await digest("?db=dbl")).toEqual({ count: 1, sha256: await hex(l.k + "\t" + l.v + "\n") });
  expect((await openKv(env.KVPORT, "dbl").get(["d"])).value).toEqual(doubles);

  const big = JSON.stringify(["a", ...Array(9000).fill(0.5)]); // encodeValue refuses this, so build it by hand
  const tooBig = await post(line(["x"], "pad") + "\n" + JSON.stringify({ k: l.k, v: big }) + "\n", "?db=dbl2");
  expect(tooBig.status).toBe(400);
  expect(await tooBig.json()).toEqual({ error: "value too large", line: 2 });
  expect((await digest("?db=dbl2")).count).toBe(0);
});

it("DO validation errors map to 400 (no CLI retry), other failures to 500", async () => {
  const withDo = (err: Error) => ({
    KVPORT_ADMIN_TOKEN: TOKEN,
    KVPORT: { idFromName: () => "id", get: () => ({ importBatch: () => Promise.reject(err) }) },
  });
  const req = { method: "POST", body: line(["a"], 1) };
  expect((await call("/__kvport/import", req, TOKEN, withDo(new TypeError("Invalid import value size")))).status).toBe(400);
  expect((await call("/__kvport/import", req, TOKEN, withDo(new RangeError("r")))).status).toBe(400);
  expect((await call("/__kvport/import", req, TOKEN, withDo(new Error("disk")))).status).toBe(500);
});
