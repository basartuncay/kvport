// Shared digest helper (docs/internals.md): SHA-256 over `k_base64 + "\t" + v + "\n"` per entry, in key order.
import { createHash } from "node:crypto";

export interface Digest {
  count: number;
  sha256: string;
}

export class Digester {
  #hash = createHash("sha256");
  #count = 0;
  add(k: string, v: string): void {
    this.#hash.update(k + "\t" + v + "\n");
    this.#count++;
  }
  get count(): number {
    return this.#count;
  }
  result(): Digest {
    return { count: this.#count, sha256: this.#hash.copy().digest("hex") };
  }
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(s);
}

// Strict check: valid alphabet and canonical round-trip.
export function isBase64(s: string): boolean {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return false;
  try {
    return btoa(atob(s)) === s;
  } catch {
    return false;
  }
}

// Digest of an export file (header line skipped). Whole file in memory.
// shortcut: reads the file at once, switch to line streaming for multi-GB exports.
export async function digestFile(path: string): Promise<Digest> {
  const d = new Digester();
  const lines = (await Deno.readTextFile(path)).split("\n");
  lines.forEach((line, i) => {
    if (line === "") return;
    const o = JSON.parse(line);
    if (i === 0 && o.kvport !== undefined) return;
    d.add(o.k, o.v);
  });
  return d.result();
}

export async function digestKv(
  source: string,
  prefix: Deno.KvKey = [],
): Promise<Digest> {
  const { encodeKey } = await import("../src/codec/key.ts");
  type KvKey = Parameters<typeof encodeKey>[0];
  const { encodeValue } = await import("../src/codec/value.ts");
  const kv = await Deno.openKv(source);
  try {
    const d = new Digester();
    for await (const e of kv.list({ prefix }, { batchSize: 500 })) {
      d.add(
        toBase64(encodeKey(e.key as unknown as KvKey)),
        encodeValue(e.value),
      );
    }
    return d.result();
  } finally {
    kv.close();
  }
}

export function redactSource(source: string): string {
  try {
    const u = new URL(source);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.origin; // the path holds the database id
    }
  } catch { /* local path */ }
  return source.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || source; // base name only: no local directory names in the file
}
