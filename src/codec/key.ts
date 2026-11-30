// Deno KV key codec: byte-identical to denokv's FoundationDB-tuple layer (denokv/proto/codec.rs),
// so bytewise order of encodeKey() equals Deno KV key order.
export type KvKeyPart = Uint8Array | string | number | bigint | boolean;
export type KvKey = readonly KvKeyPart[];

/** Writes (set/delete/check) fail when the encoded key is larger (Deno: "Key too large for write (max 2048 bytes)"). */
export const MAX_WRITE_KEY_BYTES = 2048;
/** Reads fail when the encoded range bound is larger (Deno: "Key too large for read (max 2049 bytes)");
 * get(k) checks encodeKey(k)+1 byte, so get accepts keys up to 2048 encoded bytes, list prefixes too. */
export const MAX_READ_KEY_BYTES = 2049;

const BYTES = 0x01,
  STRING = 0x02,
  NEGINTSTART = 0x0b,
  INTZERO = 0x14,
  POSINTEND = 0x1d;
const DOUBLE = 0x21, FALSE = 0x26, TRUE = 0x27, ESCAPE = 0xff;

const te = new TextEncoder();
// ignoreBOM: true keeps a leading U+FEFF in the decoded string (Deno keeps it too)
const td = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function escapeInto(out: number[], bytes: Uint8Array) {
  for (const b of bytes) {
    out.push(b);
    if (b === 0) out.push(ESCAPE);
  }
  out.push(0);
}

function bigintBytes(n: bigint): number[] {
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const out: number[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    out.push(parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

function encodeBigint(out: number[], v: bigint) {
  if (v === 0n) return void out.push(INTZERO);
  const neg = v < 0n;
  const bytes = bigintBytes(neg ? -v : v);
  const n = bytes.length;
  if (n > 255) {
    throw new TypeError(
      "BigUint requires more than 255 bytes to be represented",
    );
  }
  if (neg) {
    if (n <= 8) out.push(INTZERO - n);
    else out.push(NEGINTSTART, n ^ 0xff);
    for (const b of bytes) out.push(~b & 0xff);
  } else {
    if (n <= 8) out.push(INTZERO + n);
    else out.push(POSINTEND, n);
    out.push(...bytes);
  }
}

const f64 = new DataView(new ArrayBuffer(8));

function encodeDouble(out: number[], v: number) {
  f64.setFloat64(0, Number.isNaN(v) ? NaN : v); // Deno canonicalises every NaN to 0x7ff8000000000000
  const neg = f64.getUint8(0) & 0x80;
  for (let i = 0; i < 8; i++) {
    const b = f64.getUint8(i);
    out.push(neg ? ~b & 0xff : i === 0 ? b ^ 0x80 : b);
  }
}

export function encodeKey(key: KvKey): Uint8Array {
  if (!Array.isArray(key)) throw new TypeError("Key must be an array");
  const out: number[] = [];
  for (const part of key as unknown[]) {
    if (typeof part === "string") {
      out.push(STRING);
      escapeInto(out, te.encode(part));
    } else if (ArrayBuffer.isView(part)) {
      out.push(BYTES);
      escapeInto(
        out,
        new Uint8Array(part.buffer, part.byteOffset, part.byteLength),
      );
    } else if (typeof part === "bigint") {
      encodeBigint(out, part);
    } else if (typeof part === "number") {
      out.push(DOUBLE);
      encodeDouble(out, part);
    } else if (typeof part === "boolean") {
      out.push(part ? TRUE : FALSE);
    } else {
      throw new TypeError(
        "expected string, number, bigint, ArrayBufferView, boolean",
      );
    }
  }
  return new Uint8Array(out);
}

function invalid(): never {
  throw new TypeError("Invalid encoded key");
}

export function decodeKey(bytes: Uint8Array): KvKeyPart[] {
  const key: KvKeyPart[] = [];
  let i = 0;
  const take = (n: number) => {
    if (i + n > bytes.length) invalid();
    return bytes.subarray(i, i += n);
  };
  const slice = () => {
    const out: number[] = [];
    while (i < bytes.length) {
      const b = bytes[i++];
      if (b !== 0) out.push(b);
      else if (bytes[i] === ESCAPE) (out.push(0), i++);
      else return new Uint8Array(out);
    }
    return invalid();
  };
  const magnitude = (raw: Uint8Array, invert: boolean) => {
    let n = 0n;
    for (const b of raw) n = (n << 8n) | BigInt(invert ? ~b & 0xff : b);
    return n;
  };
  while (i < bytes.length) {
    const tag = bytes[i++];
    if (tag === STRING) {
      try {
        key.push(td.decode(slice()));
      } catch {
        invalid();
      }
    } else if (tag === BYTES) {
      key.push(slice());
    } else if (tag === FALSE || tag === TRUE) {
      key.push(tag === TRUE);
    } else if (tag === DOUBLE) {
      const raw = take(8);
      for (let j = 0; j < 8; j++) {
        f64.setUint8(
          j,
          raw[0] & 0x80 ? (j === 0 ? raw[j] ^ 0x80 : raw[j]) : ~raw[j] & 0xff,
        );
      }
      key.push(f64.getFloat64(0));
    } else if (tag >= NEGINTSTART && tag <= POSINTEND) {
      if (tag === INTZERO) key.push(0n);
      else if (tag > INTZERO && tag <= INTZERO + 8) {
        key.push(magnitude(take(tag - INTZERO), false));
      } else if (tag < INTZERO && tag >= INTZERO - 8) {
        key.push(-magnitude(take(INTZERO - tag), true));
      } else if (tag === POSINTEND) {
        key.push(magnitude(take(take(1)[0]), false));
      } else if (tag === NEGINTSTART) {
        key.push(-magnitude(take(take(1)[0] ^ 0xff), true));
      } else invalid();
    } else {
      invalid();
    }
  }
  return key;
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** Range [start, end) of all keys strictly below `prefix` (the prefix key itself is excluded, like Deno's list({prefix})). */
export function prefixRange(
  prefix: KvKey,
): { start: Uint8Array; end: Uint8Array } {
  const p = encodeKey(prefix);
  const start = new Uint8Array(p.length + 1);
  start.set(p);
  const end = start.slice();
  end[p.length] = 0xff;
  return { start, end };
}
