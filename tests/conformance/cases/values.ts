import type { Assert, Case, Ctx, KvLike } from "../harness.ts";

async function rt(kv: KvLike, v: unknown) {
  await kv.set(["v"], v);
  return (await kv.get(["v"])).value;
}

// deno-lint-ignore no-explicit-any -- callers probe arbitrary shapes of the round-tripped value
const mk = (name: string, v: () => unknown, extra?: (got: any, assert: Assert) => void): Case => ({
  name: `values: round-trip ${name}`,
  async fn(kv, assert) {
    const input = v();
    const got = await rt(kv, input);
    assert.equal(got, input);
    extra?.(got, assert);
  },
});

export const values: Case[] = [
  mk("string", () => "héllo \u{1F600}"),
  mk("empty string", () => ""),
  mk("number", () => 3.14),
  mk("integer", () => 42),
  mk("true", () => true),
  mk("false", () => false),
  mk("null", () => null, (g, a) => a.ok(g === null)),
  mk("NaN", () => NaN, (g, a) => a.ok(Number.isNaN(g))),
  mk("-0", () => -0, (g, a) => a.ok(Object.is(g, -0), "sign of zero lost")),
  mk("Infinity", () => Infinity),
  mk("-Infinity", () => -Infinity),
  mk("bigint", () => 2n ** 80n + 7n, (g, a) => a.equal(typeof g, "bigint")),
  mk("negative bigint", () => -(2n ** 70n)),
  mk("Date", () => new Date(1_700_000_000_123), (g, a) => a.ok(g instanceof Date)),
  mk("RegExp", () => /a+b/gi, (g, a) => a.ok(g instanceof RegExp && g.flags === "gi")),
  mk("Uint8Array", () => new Uint8Array([0, 1, 254, 255]), (g, a) => a.ok(g instanceof Uint8Array)),
  mk("empty Uint8Array", () => new Uint8Array(0)),
  mk("Int16Array", () => new Int16Array([-1, 2, 300]), (g, a) => a.ok(g instanceof Int16Array)),
  mk("Float64Array", () => new Float64Array([1.5, -2.5]), (g, a) => a.ok(g instanceof Float64Array)),
  mk("BigUint64Array", () => new BigUint64Array([1n, 2n]), (g, a) => a.ok(g instanceof BigUint64Array)),
  mk("ArrayBuffer", () => new Uint8Array([9, 8, 7]).buffer, (g, a) => a.ok(g instanceof ArrayBuffer)),
  mk("Map", () => new Map<unknown, unknown>([["a", 1], [2, { x: 1 }]]), (g, a) => a.ok(g instanceof Map)),
  mk("Set", () => new Set([1, "two", 3n]), (g, a) => a.ok(g instanceof Set)),
  mk("array", () => [1, "a", null, [2, 3]]),
  mk("nested object", () => ({ a: { b: [1, { c: new Date(0) }], d: new Map([[1, new Set([2])]]) } })),
  mk("object with undefined property", () => ({ a: undefined, b: 1 }), (g, a) => a.ok(Object.hasOwn(g, "a"))),
  {
    name: "values: round-trip undefined",
    async fn(kv, assert) {
      await kv.set(["u"], undefined);
      const g = await kv.get(["u"]);
      assert.ok(g.value === undefined, "value should be undefined, not null");
      assert.ok(g.versionstamp !== null, "entry must exist");
    },
  },
  {
    name: "values: round-trip KvU64",
    async fn(kv, assert, { KvU64 }: Ctx) {
      const got = await rt(kv, new KvU64(2n ** 64n - 1n));
      assert.ok(got instanceof KvU64);
      assert.equal(got.value, 2n ** 64n - 1n);
    },
  },
  {
    name: "values: KvU64 zero",
    async fn(kv, assert, { KvU64 }: Ctx) {
      const got = await rt(kv, new KvU64(0n));
      assert.ok(got instanceof KvU64);
      assert.equal(got.value, 0n);
    },
  },
  {
    name: "values: object with own __proto__ key keeps it as data",
    async fn(kv, assert) {
      const got = await rt(kv, JSON.parse('{"__proto__": {"polluted": true}, "x": 1}'));
      assert.ok(Object.hasOwn(got, "__proto__"), "own __proto__ lost");
      assert.equal(Object.getPrototypeOf(got), Object.prototype);
      assert.equal(got.polluted, undefined);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(got.x, 1);
    },
  },
  {
    name: "values: object with own constructor key keeps it as data",
    async fn(kv, assert) {
      const got = await rt(kv, { constructor: "evil", toString: 1, hasOwnProperty: 2 });
      assert.equal(got.constructor, "evil");
      assert.equal(got.toString, 1);
      assert.equal(got.hasOwnProperty, 2);
      assert.equal(Object.getPrototypeOf(got), Object.prototype);
    },
  },
  {
    name: "values: shared and circular references survive",
    async fn(kv, assert) {
      const o: { n: number; self?: unknown } = { n: 1 };
      o.self = o;
      const got = await rt(kv, o);
      assert.ok(got.self === got, "cycle lost");
    },
  },
  {
    name: "values: large string (60 KB) round-trips",
    async fn(kv, assert) {
      const s = "x".repeat(60_000);
      assert.equal(await rt(kv, s), s);
    },
  },
  {
    name: "values: value type changes on overwrite",
    async fn(kv, assert) {
      await kv.set(["v"], "s");
      await kv.set(["v"], { a: 1 });
      assert.equal((await kv.get(["v"])).value, { a: 1 });
    },
  },
];
