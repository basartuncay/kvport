// Codec tests with Deno KV (":memory:") as the oracle.
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import {
  compareBytes,
  decodeKey,
  encodeKey,
  type KvKey,
  type KvKeyPart,
  MAX_READ_KEY_BYTES,
  MAX_WRITE_KEY_BYTES,
  prefixRange,
} from "../src/codec/key.ts";
import { decodeValue, encodeValue, MAX_VALUE_BYTES, valueSize } from "../src/codec/value.ts";
import { KvU64 } from "../src/codec/kvu64.ts";

// deno-lint-ignore no-explicit-any
const core = (Deno as any)[(Deno as any).internal].core;
const v8Size = (v: unknown) => core.serialize(v, { forStorage: true }).length as number;
const rt = (v: unknown) => decodeValue(encodeValue(v));

async function oracle(v: unknown): Promise<unknown> {
  const kv = await Deno.openKv(":memory:");
  try {
    await kv.set(["v"], v);
    return (await kv.get(["v"])).value;
  } finally {
    kv.close();
  }
}

async function errorClass(f: () => unknown): Promise<string> {
  try {
    await f();
  } catch (e) {
    return (e as Error).constructor.name;
  }
  return "none";
}

// ---------------- values ----------------

const shared = { s: 1 };
const cyclic: Record<string, unknown> = { a: 1 };
cyclic.self = cyclic;
const sparse = [1, , 3];
const withProps = Object.assign([1, 2], { p: "x" });
const ab = new ArrayBuffer(8);
new Uint8Array(ab).set([1, 2, 3, 4, 5, 6, 7, 8]);
class Foo {
  a = 1;
  m() {}
}

const VALUES: Record<string, unknown> = {
  undefined: undefined,
  null: null,
  true: true,
  false: false,
  int: 42,
  negative: -7,
  double: 1.5,
  big_number: 2 ** 31,
  NaN: NaN,
  Infinity: Infinity,
  negInfinity: -Infinity,
  negZero: -0,
  max: Number.MAX_VALUE,
  string: "hello",
  emptyString: "",
  unicode: "é€😀\u0000",
  bigint: 123456789012345678901234567890n,
  negBigint: -5n,
  zeroBigint: 0n,
  date: new Date(1700000000000),
  invalidDate: new Date(NaN),
  regexp: /a.b/gimsuy,
  regexpIndices: /x/dv,
  u8: new Uint8Array([0, 1, 255]),
  emptyU8: new Uint8Array(0),
  nestedU8: { b: new Uint8Array([1, 2]) },
  i8: new Int8Array([-1, 2]),
  u8c: new Uint8ClampedArray([3]),
  i16: new Int16Array([-300]),
  u16: new Uint16Array([65535]),
  i32: new Int32Array([-1]),
  u32: new Uint32Array([4294967295]),
  f32: new Float32Array([1.5]),
  f64: new Float64Array([NaN, -0]),
  bi64: new BigInt64Array([-1n]),
  bu64: new BigUint64Array([2n ** 64n - 1n]),
  f16: new Float16Array([1.5]),
  arrayBuffer: ab,
  resizable: new ArrayBuffer(2, { maxByteLength: 8 }),
  dataView: new DataView(ab, 1, 3),
  sharedBuffer: [ab, new Uint16Array(ab, 2, 2), new DataView(ab)],
  map: new Map<unknown, unknown>([[1, "a"], ["k", { x: 1 }], [{ o: 1 }, [1]]]),
  set: new Set([1, "a", 2n]),
  object: { a: 1, b: { c: [1, "x", null] }, 2: "int key" },
  array: [1, "a", [2, [3]], {}],
  sparse,
  holesAtEnd: Object.assign([1], { length: 4 }),
  arrayProps: withProps,
  shared: { a: shared, b: shared },
  cyclic,
  classInstance: new Foo(),
  boxedNumber: Object(3),
  boxedString: Object("s"),
  boxedBool: Object(false),
  boxedBigint: Object(5n),
  error: new TypeError("boom"),
  errorNoMessage: new Error(),
  errorCause: new Error("outer", { cause: new RangeError("inner") }),
  customError: (() => {
    class MyErr extends Error {
      override name = "MyErr";
    }
    return new MyErr("m");
  })(),
  errorNameOverride: Object.assign(new Error("x"), { name: "SyntaxError" }),
  aggregate: new AggregateError([1], "agg"),
  nestedKvU64: { u: new Deno.KvU64(5n) },
  tagLookalikes: {
    __kvport: "u64",
    v: "1",
    "0": ["U", "1"],
    arr: ["U", "1"],
    r: ["r", 0],
  },
};

for (const [name, v] of Object.entries(VALUES)) {
  Deno.test(`value round trip matches Deno KV: ${name}`, async () => {
    const want = await oracle(v);
    const got = rt(v);
    deepStrictEqual(got, want);
    if (want instanceof Error) {
      const g = got as Error;
      equal(g.constructor, want.constructor);
      equal(g.name, want.name);
      equal(g.stack, want.stack);
      deepStrictEqual(
        Object.getOwnPropertyNames(g).sort(),
        Object.getOwnPropertyNames(want).sort(),
      );
    }
    if (ArrayBuffer.isView(want)) {
      const g = got as ArrayBufferView;
      deepStrictEqual([g.byteOffset, g.buffer.byteLength], [
        want.byteOffset,
        want.buffer.byteLength,
      ]);
    }
  });
}

Deno.test("value: shared references, cycles and shared buffers keep identity", () => {
  const s = rt(VALUES.shared) as { a: object; b: object };
  equal(s.a, s.b);
  const c = rt(cyclic) as { self: unknown };
  equal(c.self, c);
  const [buf, view, dv] = rt(VALUES.sharedBuffer) as [
    ArrayBuffer,
    Uint16Array,
    DataView,
  ];
  equal(view.buffer, buf);
  equal(dv.buffer, buf);
  equal(view.byteOffset, 2);
  const e = new Error("self");
  (e as { cause?: unknown }).cause = e;
  const d = rt(e) as Error;
  equal(d.cause, d);
});

Deno.test("value: KvU64 top level decodes to KvU64, Deno.KvU64 input accepted", async () => {
  for (const n of [0n, 1n, 2n ** 64n - 1n]) {
    const want = await oracle(new Deno.KvU64(n)) as Deno.KvU64;
    const got = rt(new Deno.KvU64(n));
    ok(got instanceof KvU64);
    equal((got as KvU64).value, want.value);
    equal(rt(new KvU64(n)) instanceof KvU64, true);
  }
  equal(encodeValue(new KvU64(7n)), '["U","7"]');
});

Deno.test("KvU64: constructor checks match Deno.KvU64", () => {
  for (const bad of [-1n, 2n ** 64n, 5, "5", undefined]) {
    let want = "", got = "";
    try {
      new Deno.KvU64(bad as bigint);
    } catch (e) {
      want = `${(e as Error).name}: ${(e as Error).message}`;
    }
    try {
      new KvU64(bad as bigint);
    } catch (e) {
      got = `${(e as Error).name}: ${(e as Error).message}`;
    }
    equal(got, want);
  }
  const u = new KvU64(9n);
  ok(Object.isFrozen(u));
  deepStrictEqual(Object.keys(u), ["value"]);
  equal(Object.prototype.toString.call(u), "[object Deno.KvU64]");
});

Deno.test("value: prototype pollution is impossible, special keys round trip as data", async () => {
  const evil = JSON.parse(
    '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"prototype":3}',
  );
  const got = rt(evil) as Record<string, unknown>;
  deepStrictEqual(got, await oracle(evil));
  equal(Object.getPrototypeOf(got), Object.prototype);
  deepStrictEqual(Object.keys(got), ["__proto__", "constructor", "prototype"]);
  equal(({} as Record<string, unknown>).polluted, undefined);
  equal((got as { polluted?: unknown }).polluted, undefined);
  // hand-crafted encoded input
  const crafted = decodeValue(
    '{"__proto__":{"polluted":1},"a":["A",1,"__proto__",{"x":1}]}',
  ) as Record<string, unknown>;
  ok(Object.hasOwn(crafted, "__proto__"));
  equal(Object.getPrototypeOf(crafted), Object.prototype);
  equal(Object.getPrototypeOf(crafted.a), Array.prototype);
  equal(({} as Record<string, unknown>).polluted, undefined);
  const m = rt(new Map([["__proto__", 1]])) as Map<string, number>;
  equal(m.get("__proto__"), 1);
});

Deno.test("value: malformed encodings are rejected with TypeError", () => {
  for (
    const s of [
      '["zz"]',
      '["r",0]',
      '["r",5]',
      '["V","Function",["B",""],0,0]',
      '["E","Function",{}]',
      '["b","1e3"]',
      '["n","1"]',
      '["O",{}]',
      '["A",-1]',
      '["M",1]',
      '["D","x"]',
    ]
  ) {
    throws(() => decodeValue(s), TypeError, s);
  }
});

Deno.test("value: unsupported values throw the same error class as Deno KV", async () => {
  function* gen() {}
  const cases: Record<string, unknown> = {
    function: () => 1,
    symbol: Symbol("x"),
    nestedFunction: { a: () => 1 },
    weakMap: new WeakMap(),
    weakSet: new WeakSet(),
    weakRef: new WeakRef({}),
    promise: Promise.resolve(),
    generator: gen(),
    mapIterator: new Map().keys(),
    sharedArrayBuffer: new SharedArrayBuffer(4),
    resizableTopU8: new Uint8Array(new ArrayBuffer(2, { maxByteLength: 4 })),
  };
  for (const [name, v] of Object.entries(cases)) {
    const kv = await Deno.openKv(":memory:");
    const want = await errorClass(() => kv.set(["v"], v));
    kv.close();
    notNone(want, name);
    equal(await errorClass(() => encodeValue(v)), want, name);
  }
});

function notNone(s: string, name: string) {
  ok(s !== "none", `Deno accepted ${name}`);
}

Deno.test("value: size limit matches Deno at the boundaries", async () => {
  equal(MAX_VALUE_BYTES, 65536);
  const cases = [
    "a".repeat(65530),
    "a".repeat(65531),
    "é".repeat(65530),
    "€".repeat(32765),
    "€".repeat(32766),
    new Uint8Array(65536),
    new Uint8Array(65537),
    { s: "a".repeat(65524) },
    { s: "a".repeat(65525) },
    [new Uint8Array(65500)],
    [new Uint8Array(65530)],
  ];
  for (const v of cases) {
    const kv = await Deno.openKv(":memory:");
    const want = await errorClass(() => kv.set(["v"], v));
    kv.close();
    equal(
      await errorClass(() => encodeValue(v)),
      want === "none" ? "none" : "TypeError",
      `size ${valueSize(v)}`,
    );
  }
});

Deno.test("value: size estimate equals V8 serialisation for common shapes", () => {
  const exact = Object.entries(VALUES).filter(([n]) =>
    ![
      "u8",
      "emptyU8",
      "nestedKvU64",
      "error",
      "errorNoMessage",
      "errorCause",
      "customError",
      "errorNameOverride",
      "aggregate",
      "regexpIndices",
      "cyclic",
      "shared",
      "sharedBuffer",
    ].includes(n)
  );
  const off: string[] = [];
  for (const [name, v] of exact) {
    if (valueSize(v) !== v8Size(v)) {
      off.push(`${name}: ${valueSize(v)} vs ${v8Size(v)}`);
    }
  }
  for (
    const v of [{ a: "€", b: "€x" }, { "€": 1 }, [1.5, 2], [1, 2.5, "x"], {
      "4294967295": 1,
    }]
  ) {
    if (valueSize(v) !== v8Size(v)) {
      off.push(`${JSON.stringify(v)}: ${valueSize(v)} vs ${v8Size(v)}`);
    }
  }
  deepStrictEqual(off, []);
  // shapes with V8-internal details (stack strings, refs) stay within a few bytes
  for (const n of ["error", "errorCause", "cyclic", "shared", "sharedBuffer"]) {
    ok(Math.abs(valueSize(VALUES[n]) - v8Size(VALUES[n])) <= 8, n);
  }
});

// ---------------- keys ----------------

let seed = 0x2f6b1d;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];

const STRINGS = [
  "",
  "a",
  "a\u0000",
  "a\u0000b",
  "\u0000",
  "ab",
  "b",
  "é",
  "€",
  "😀",
  "z",
  "￿",
  "A",
];
const NUMBERS = [
  -0,
  0,
  NaN,
  Infinity,
  -Infinity,
  Number.MIN_VALUE,
  -Number.MIN_VALUE,
  Number.MAX_VALUE,
  -Number.MAX_VALUE,
  1,
  -1,
  1.5,
  -1.5,
  2 ** 53,
  0.1,
];
const BIGINTS = [
  0n,
  1n,
  -1n,
  255n,
  256n,
  -255n,
  -256n,
  2n ** 63n,
  -(2n ** 63n),
  2n ** 64n - 1n,
  2n ** 64n,
  -(2n ** 64n),
  2n ** 70n,
  -(2n ** 70n),
  2n ** 200n,
  -(2n ** 200n),
];
const BYTES = [[], [0], [0, 0], [0, 255], [1], [255], [255, 255], [1, 2, 3]];

function randomPart(): KvKeyPart {
  switch (Math.floor(rnd() * 5)) {
    case 0:
      return rnd() < 0.8 ? pick(STRINGS) : String.fromCharCode(Math.floor(rnd() * 0x3000));
    case 1:
      return rnd() < 0.7 ? pick(NUMBERS) : (rnd() - 0.5) * 2 ** Math.floor(rnd() * 80 - 40);
    case 2:
      return rnd() < 0.7 ? pick(BIGINTS) : BigInt(Math.floor((rnd() - 0.5) * 2 ** 40));
    case 3:
      return new Uint8Array(pick(BYTES));
    default:
      return rnd() < 0.5;
  }
}

const KEYS: KvKeyPart[][] = [];
{
  const pool: KvKeyPart[][] = [];
  for (let i = 0; i < 600; i++) {
    // reuse earlier keys as prefixes so nested prefixes collide often
    const base = pool.length && rnd() < 0.5 ? pick(pool).slice(0, 1 + Math.floor(rnd() * 3)) : [];
    while (base.length < 1 + Math.floor(rnd() * 4)) base.push(randomPart());
    pool.push(base.slice(0, 4));
  }
  KEYS.push(...pool);
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

Deno.test("key: 600 random keys sort like Deno KV and round trip", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    for (const k of KEYS) await kv.set(k, 1);
    const listed: Deno.KvKey[] = [];
    for await (const e of kv.list({ prefix: [] })) listed.push(e.key);
    const uniq = new Map(KEYS.map((k) => [hex(encodeKey(k)), k]));
    const ours = [...uniq.values()].sort((a, b) => compareBytes(encodeKey(a), encodeKey(b)));
    equal(ours.length, listed.length);
    ok(listed.length >= 400, `only ${listed.length} distinct keys`);
    deepStrictEqual(ours, listed);
    for (const k of listed) {
      deepStrictEqual(decodeKey(encodeKey(k as KvKey)), k);
    }
    for (const k of KEYS) {
      if (
        k.some((p) =>
          typeof p === "string" && /[\ud800-\udfff]/.test(p) &&
          !/[\ud800-\udbff][\udc00-\udfff]/.test(p)
        )
      ) continue;
      deepStrictEqual(decodeKey(encodeKey(k)), k);
    }
  } finally {
    kv.close();
  }
});

Deno.test("key: prefixRange selects exactly what list({prefix}) returns", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    for (const k of KEYS) await kv.set(k, 1);
    const all = [
      ...new Map(KEYS.map((k) => [hex(encodeKey(k)), encodeKey(k)])).values(),
    ];
    const prefixes: KvKey[] = [
      [],
      ...KEYS.slice(0, 60).map((k) => k.slice(0, 1 + Math.floor(rnd() * k.length))),
    ];
    for (const p of prefixes) {
      const { start, end } = prefixRange(p);
      const ours = all.filter((b) => compareBytes(b, start) >= 0 && compareBytes(b, end) < 0)
        .sort(compareBytes).map(hex);
      const want: string[] = [];
      for await (const e of kv.list({ prefix: p as Deno.KvKey })) {
        want.push(hex(encodeKey(e.key as KvKey)));
      }
      deepStrictEqual(ours, want);
      ok(
        !ours.includes(hex(encodeKey(p))),
        "prefix key itself must be excluded",
      );
    }
  } finally {
    kv.close();
  }
});

Deno.test("key: edge orderings", () => {
  const order: KvKey[] = [
    [new Uint8Array()],
    [new Uint8Array([0])],
    [""],
    ["a"],
    ["a", new Uint8Array()],
    ["a", ""],
    ["a", 1],
    ["a\u0000"],
    ["a\u0000b"],
    ["b"],
    ["z"],
    ["é"],
    [-(2n ** 70n)],
    [-256n],
    [-255n],
    [-1n],
    [0n],
    [255n],
    [256n],
    [2n ** 70n],
    [-Infinity],
    [-1.5],
    [-Number.MIN_VALUE],
    [-0],
    [0],
    [Number.MIN_VALUE],
    [1.5],
    [Infinity],
    [NaN],
    [false],
    [true],
  ];
  for (let i = 1; i < order.length; i++) {
    ok(
      compareBytes(encodeKey(order[i - 1]), encodeKey(order[i])) < 0,
      Deno.inspect(order[i]),
    );
  }
  ok(Object.is(decodeKey(encodeKey([-0]))[0], -0));
  ok(Number.isNaN(decodeKey(encodeKey([NaN]))[0]));
  const negNaN = new Float64Array(new BigUint64Array([0xfff8000000000000n]).buffer)[0];
  deepStrictEqual(encodeKey([negNaN]), encodeKey([NaN])); // Deno stores one NaN
  deepStrictEqual(
    decodeKey(encodeKey([new Uint16Array([0x0102]) as unknown as Uint8Array])),
    [new Uint8Array([2, 1])],
  );
  deepStrictEqual(decodeKey(encodeKey(["\ud800"])), ["�"]);
});

Deno.test("key: byte-identical to denokv for known vectors", () => {
  equal(hex(encodeKey(["a", 1n, true])), "026100" + "1501" + "27");
  equal(hex(encodeKey([1])), "21bff0000000000000");
  equal(hex(encodeKey([new Uint8Array([0])])), "0100ff00");
  equal(hex(encodeKey([-1n])), "13fe");
  equal(hex(encodeKey([2n ** 64n])), "1d09010000000000000000");
  equal(hex(encodeKey([-(2n ** 64n)])), "0bf6fe" + "ff".repeat(8));
});

Deno.test("key: a leading U+FEFF (BOM) in a string part survives the round trip", () => {
  const key = ["\ufeffa"];
  const bytes = encodeKey(key);
  equal(hex(bytes), "02efbbbf6100");
  deepStrictEqual(decodeKey(bytes), key);
  equal(hex(encodeKey(decodeKey(bytes))), hex(bytes));
});

Deno.test("key: invalid key parts throw TypeError like Deno", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const bad: unknown[] = [
      [{}],
      [undefined],
      [null],
      [Symbol()],
      [new Date()],
      "x",
      [new ArrayBuffer(1)],
      [new Deno.KvU64(1n)],
      [2n ** 2048n],
    ];
    for (const k of bad) {
      const want = await errorClass(() => kv.set(k as Deno.KvKey, 1));
      equal(want, "TypeError", Deno.inspect(k));
      equal(
        await errorClass(() => encodeKey(k as KvKey)),
        want,
        Deno.inspect(k),
      );
    }
    for (
      const b of [[0x99], [0x02, 0x61], [0x21, 1, 2], [0x02, 0xff, 0x00], [
        0x1d,
        3,
        1,
      ]]
    ) {
      throws(() => decodeKey(new Uint8Array(b)), TypeError);
    }
  } finally {
    kv.close();
  }
});

Deno.test("key: size limits match Deno", async () => {
  equal(MAX_WRITE_KEY_BYTES, 2048);
  equal(MAX_READ_KEY_BYTES, 2049);
  const kv = await Deno.openKv(":memory:");
  try {
    for (const n of [2046, 2047]) {
      const k = ["x".repeat(n)];
      const size = encodeKey(k).length;
      equal(size, n + 2);
      equal(
        await errorClass(() => kv.set(k, 1)),
        size > MAX_WRITE_KEY_BYTES ? "TypeError" : "none",
      );
      equal(
        await errorClass(() => kv.get(k)),
        size + 1 > MAX_READ_KEY_BYTES ? "TypeError" : "none",
      );
    }
  } finally {
    kv.close();
  }
});
