// Value codec: tagged JSON that round-trips what Deno KV (V8 serialisation) round-trips.
// Format: JSON strings/finite numbers/booleans/null stand for themselves, JSON objects are plain
// objects, and every JSON array is a tag node ["<tag>", ...]. User arrays are tagged too, so user
// data can never collide with a tag. Objects get ids in pre-order (as V8 does); ["r", id] is a
// back-reference, which keeps shared references and cycles.
import { isKvU64, KvU64 } from "./kvu64.ts";

/** Deno: "Value too large (max 65536 bytes)", measured on the V8-serialised value (raw bytes for a top-level Uint8Array, 8 for KvU64). */
export const MAX_VALUE_BYTES = 65536;

type J = null | boolean | number | string | J[] | { [k: string]: J };
type ViewCtor = new (
  buf: ArrayBuffer,
  off: number,
  len: number,
) => ArrayBufferView;

const VIEWS: Record<string, ViewCtor> = Object.create(null);
for (
  const n of [
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float16Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "DataView",
  ]
) {
  const c = (globalThis as Record<string, unknown>)[n];
  if (typeof c === "function") VIEWS[n] = c as ViewCtor;
}

// V8 keeps the prototype only for these error names; everything else comes back as Error.
const ERRORS: Record<string, ErrorConstructor> = Object.assign(
  Object.create(null),
  {
    Error,
    EvalError,
    RangeError,
    ReferenceError,
    SyntaxError,
    TypeError,
    URIError,
  },
);

// Objects V8 refuses with DataCloneError (surfaced by Deno as TypeError).
const UNCLONABLE = [
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "FinalizationRegistry",
  "Promise",
]
  .map((n) => (globalThis as Record<string, unknown>)[n])
  .filter((c): c is new () => object => typeof c === "function");

// ---- V8 serialised-size estimate (approximate: matches V8 for the common shapes, see tests) ----
const vl = (n: number) => {
  let len = 1;
  while (n >= 128) (n = Math.floor(n / 128), len++);
  return len;
};
const isSmi = (n: number) =>
  Number.isInteger(n) && n >= -(2 ** 31) && n < 2 ** 31 && !Object.is(n, -0);
const numSize = (
  n: number,
) => (isSmi(n) ? 1 + vl(n >= 0 ? 2 * n : -2 * n - 1) : 9);
const bigSize = (b: bigint) => {
  const bytes = b === 0n
    ? 0
    : 8 * Math.ceil((b < 0n ? -b : b).toString(16).length / 16);
  return vl(bytes * 2 + 1) + bytes;
};
const strSize = (s: string, pos: number) => {
  if (!/[^\0-\xff]/.test(s)) return 1 + vl(s.length) + s.length;
  const n = s.length * 2;
  return ((pos + 1 + vl(n)) & 1) + 1 + vl(n) + n; // V8 pads two-byte strings to an even offset
};
const isIndex = (k: string) =>
  /^(0|[1-9]\d*)$/.test(k) && Number(k) < 2 ** 32 - 1;

// ---- base64 without Deno/node APIs ----
function toB64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
function fromB64(s: string): Uint8Array {
  if (typeof s !== "string") bad();
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

class Encoder {
  ids = new Map<object, number>();
  size = 2; // V8 header: 0xFF + version

  key(k: string) {
    this.size += isIndex(k) ? numSize(Number(k)) : strSize(k, this.size);
  }

  enc(v: unknown): J {
    switch (typeof v) {
      case "string":
        this.size += strSize(v, this.size);
        return v;
      case "boolean":
        this.size += 1;
        return v;
      case "undefined":
        this.size += 1;
        return ["u"];
      case "number":
        this.size += numSize(v);
        if (Object.is(v, -0)) return ["n", "-0"];
        return Number.isFinite(v) ? v : ["n", String(v)];
      case "bigint":
        this.size += 1 + bigSize(v);
        return ["b", v.toString()];
      case "function":
      case "symbol":
        throw new TypeError(`${String(v)} could not be cloned.`);
    }
    if (v === null) {
      this.size += 1;
      return null;
    }
    const o = v as object;
    const seen = this.ids.get(o);
    if (seen !== undefined) {
      this.size += 1 + vl(seen);
      return ["r", seen];
    }
    this.ids.set(o, this.ids.size);

    if (Array.isArray(o)) {
      const keys = Object.keys(o);
      const len = o.length;
      let dense = keys.length >= len;
      for (let i = 0; dense && i < len; i++) dense = Object.hasOwn(o, i);
      this.size += 1 + vl(len);
      if (dense && keys.length === len) {
        // V8 writes packed double arrays as 9-byte doubles each (approximation of elements kinds)
        const doubles = o.every((x) => typeof x === "number") &&
          o.some((x) => !isSmi(x));
        const out: J[] = ["a"];
        for (const x of o) {
          const before = this.size;
          out.push(this.enc(x));
          if (doubles) this.size = before + 9;
        }
        this.size += 1 + vl(0) + vl(len);
        return out;
      }
      const out: J[] = ["A", len];
      for (const k of keys) {
        if (!dense || !isIndex(k) || Number(k) >= len) this.key(k); // dense V8 arrays write no index keys
        out.push(k, this.enc((o as unknown as Record<string, unknown>)[k]));
      }
      this.size += 1 + vl(dense ? keys.length - len : keys.length) + vl(len);
      return out;
    }
    if (o instanceof Date) {
      this.size += 9;
      const t = o.getTime();
      return ["D", Number.isNaN(t) ? null : t];
    }
    if (o instanceof RegExp) {
      this.size += 1 + strSize(o.source, this.size + 1) +
        (/[dv]/.test(o.flags) ? 2 : 1);
      return ["R", o.source, o.flags];
    }
    if (o instanceof Map) {
      const out: J[] = ["M"];
      this.size += 1;
      for (const [k, x] of o) out.push(this.enc(k), this.enc(x));
      this.size += 1 + vl(o.size * 2);
      return out;
    }
    if (o instanceof Set) {
      const out: J[] = ["S"];
      this.size += 1;
      for (const x of o) out.push(this.enc(x));
      this.size += 1 + vl(o.size);
      return out;
    }
    if (o instanceof ArrayBuffer) {
      const out: J[] = ["B", toB64(new Uint8Array(o))];
      this.size += 1 + vl(o.byteLength) + o.byteLength;
      if (o.resizable) {
        (out.push(o.maxByteLength), this.size += vl(o.maxByteLength));
      }
      return out;
    }
    if (ArrayBuffer.isView(o)) {
      const name = Object.keys(VIEWS).find((n) => o instanceof VIEWS[n]);
      if (!name || !(o.buffer instanceof ArrayBuffer)) {
        throw new Error(`#<${name ?? "Object"}> could not be cloned.`);
      }
      const buf = this.enc(o.buffer);
      this.size += 3 + vl(o.byteOffset) + vl(o.byteLength);
      const len = name === "DataView"
        ? o.byteLength
        : (o as unknown as { length: number }).length;
      return ["V", name, buf, o.byteOffset, len];
    }
    if (o instanceof Error) {
      const name = String(o.name) in ERRORS ? String(o.name) : "Error";
      const f: { [k: string]: J } = {};
      this.size += 2 + (name === "Error" ? 0 : 1);
      if (Object.hasOwn(o, "message")) {
        f.m = String(o.message);
        this.size += 1 + strSize(f.m, this.size + 1);
      }
      if (typeof o.stack === "string") {
        f.s = o.stack;
        this.size += 1 + strSize(o.stack, this.size + 1);
      }
      if (Object.hasOwn(o, "cause")) (this.size += 1, f.c = this.enc(o.cause));
      return ["E", name, f];
    }
    if (
      o instanceof Number || o instanceof String || o instanceof Boolean ||
      o instanceof BigInt
    ) {
      const before = this.size;
      const p = o.valueOf();
      const j = this.enc(p);
      this.size = before +
        (typeof p === "string"
          ? 1 + strSize(p, before + 1)
          : typeof p === "bigint"
          ? 1 + bigSize(p)
          : typeof p === "number"
          ? 9
          : 1);
      return ["O", j];
    }
    const SAB = (globalThis as { SharedArrayBuffer?: new () => object })
      .SharedArrayBuffer;
    if (SAB && o instanceof SAB) {
      throw new Error("#<SharedArrayBuffer> could not be cloned.");
    }
    const tag = Object.prototype.toString.call(o);
    if (
      UNCLONABLE.some((c) => o instanceof c) ||
      /(Iterator|Generator)\]$/.test(tag)
    ) {
      throw new TypeError(
        `${tag === "[object Object]" ? "#<Object>" : tag} could not be cloned.`,
      );
    }
    // Plain objects and class instances: own enumerable string keys, prototype dropped (as V8 does).
    const out: { [k: string]: J } = Object.create(null); // null prototype: "__proto__" stays a plain key
    const keys = Object.keys(o);
    this.size += 1;
    for (const k of keys) {
      this.key(k);
      out[k] = this.enc((o as Record<string, unknown>)[k]);
    }
    this.size += 1 + vl(keys.length);
    return out;
  }
}

function encodeTop(v: unknown): { json: J; size: number } {
  if (isKvU64(v)) return { json: ["U", v.value.toString()], size: 8 };
  if (v instanceof Uint8Array) {
    if ((v.buffer as ArrayBuffer).resizable) {
      throw new TypeError("can't create slice from resizable ArrayBuffer");
    }
    return { json: ["Y", toB64(v)], size: v.byteLength };
  }
  const e = new Encoder();
  const json = e.enc(v);
  return { json, size: e.size };
}

/** Estimated stored size in bytes, compared against MAX_VALUE_BYTES. */
export function valueSize(v: unknown): number {
  return encodeTop(v).size;
}

export function encodeValue(v: unknown): string {
  const { json, size } = encodeTop(v);
  if (size > MAX_VALUE_BYTES) {
    throw new TypeError(`Value too large (max ${MAX_VALUE_BYTES} bytes)`);
  }
  return JSON.stringify(json);
}

/** Deno: "enqueue payload too large (max 65536 bytes)". */
export const MAX_QUEUE_PAYLOAD_BYTES = MAX_VALUE_BYTES;

/**
 * Queue payloads: Deno V8-serialises them with no top-level shortcuts, so the size counts V8
 * overhead for a Uint8Array and a KvU64 arrives as a plain `{ value }` object. Throws clone
 * errors; the size limit is checked by the caller at commit time, as in Deno.
 */
export function encodeQueueValue(v: unknown): { v: string; size: number } {
  const e = new Encoder();
  const json = e.enc(v);
  return { v: JSON.stringify(json), size: e.size };
}

function bad(): never {
  throw new TypeError("Invalid encoded value");
}

const define = (o: object, k: string, value: unknown) =>
  Object.defineProperty(o, k, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
const hidden = (o: object, k: string, value: unknown) =>
  Object.defineProperty(o, k, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
const big = (
  s: unknown,
) => (typeof s === "string" && /^-?\d+$/.test(s) ? BigInt(s) : bad());
const int = (
  n: unknown,
) => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : bad());

function dec(j: unknown, refs: unknown[]): unknown {
  if (j === null || typeof j === "string" || typeof j === "boolean") return j;
  if (typeof j === "number") return j;
  if (typeof j !== "object") bad();
  if (!Array.isArray(j)) {
    const o = {};
    refs.push(o);
    for (const k of Object.keys(j)) {
      define(o, k, dec((j as Record<string, unknown>)[k], refs));
    }
    return o;
  }
  switch (j[0]) {
    case "u":
      return undefined;
    case "n":
      return j[1] === "-0"
        ? -0
        : j[1] === "NaN"
        ? NaN
        : j[1] === "Infinity"
        ? Infinity
        : j[1] === "-Infinity"
        ? -Infinity
        : bad();
    case "b":
      return big(j[1]);
    case "r": {
      const id = int(j[1]);
      return id < refs.length && refs[id] !== undefined ? refs[id] : bad();
    }
    case "a": {
      const a: unknown[] = [];
      refs.push(a);
      for (let i = 1; i < j.length; i++) a.push(dec(j[i], refs));
      return a;
    }
    case "A": {
      const a = new Array(int(j[1]));
      refs.push(a);
      if (j.length % 2) bad();
      for (let i = 2; i < j.length; i += 2) {
        if (typeof j[i] !== "string" || j[i] === "length") bad();
        define(a, j[i], dec(j[i + 1], refs));
      }
      return a;
    }
    case "D": {
      const d = new Date(
        j[1] === null ? NaN : typeof j[1] === "number" ? j[1] : bad(),
      );
      refs.push(d);
      return d;
    }
    case "R": {
      const r = new RegExp(
        typeof j[1] === "string" ? j[1] : bad(),
        typeof j[2] === "string" ? j[2] : bad(),
      );
      refs.push(r);
      return r;
    }
    case "M": {
      const m = new Map();
      refs.push(m);
      if (j.length % 2 === 0) bad();
      for (let i = 1; i < j.length; i += 2) {
        m.set(dec(j[i], refs), dec(j[i + 1], refs));
      }
      return m;
    }
    case "S": {
      const s = new Set();
      refs.push(s);
      for (let i = 1; i < j.length; i++) s.add(dec(j[i], refs));
      return s;
    }
    case "B": {
      const bytes = fromB64(j[1]);
      const b = j.length > 2
        ? new ArrayBuffer(bytes.length, { maxByteLength: int(j[2]) })
        : new ArrayBuffer(bytes.length);
      new Uint8Array(b).set(bytes);
      refs.push(b);
      return b;
    }
    case "V": {
      const C = typeof j[1] === "string" && Object.hasOwn(VIEWS, j[1])
        ? VIEWS[j[1]]
        : bad();
      const slot = refs.push(undefined) - 1;
      const buf = dec(j[2], refs);
      if (!(buf instanceof ArrayBuffer)) bad();
      return (refs[slot] = new C(buf, int(j[3]), int(j[4])));
    }
    case "E": {
      const C = typeof j[1] === "string" && j[1] in ERRORS
        ? ERRORS[j[1]]
        : bad();
      const f = j[2] && typeof j[2] === "object" && !Array.isArray(j[2])
        ? j[2] as Record<string, unknown>
        : bad();
      const e = new C();
      refs.push(e);
      if ("m" in f) hidden(e, "message", typeof f.m === "string" ? f.m : bad());
      hidden(
        e,
        "stack",
        "s" in f ? (typeof f.s === "string" ? f.s : bad()) : undefined,
      );
      if ("c" in f) hidden(e, "cause", dec(f.c, refs));
      return e;
    }
    case "O": {
      const p = dec(j[1], refs);
      if (!["number", "string", "boolean", "bigint"].includes(typeof p)) bad();
      const o = Object(p);
      refs.push(o);
      return o;
    }
  }
  return bad();
}

export function decodeValue(s: string): unknown {
  const j = JSON.parse(s);
  if (Array.isArray(j) && j[0] === "U") return new KvU64(big(j[1]));
  if (Array.isArray(j) && j[0] === "Y") return fromB64(j[1]);
  return dec(j, []);
}
