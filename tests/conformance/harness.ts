// deno-lint-ignore-file no-explicit-any
export type Entry = { key: any[]; value: any; versionstamp: string | null };
export type Commit = { ok: true; versionstamp: string } | { ok: false };

export type EnqueueOpts = { delay?: number; keysIfUndelivered?: any[][]; backoffSchedule?: number[] };

export interface AtomicLike {
  check(...checks: { key: any[]; versionstamp: string | null }[]): AtomicLike;
  mutate(...m: any[]): AtomicLike;
  set(key: any[], value: unknown, opts?: { expireIn?: number }): AtomicLike;
  delete(key: any[]): AtomicLike;
  sum(key: any[], n: bigint): AtomicLike;
  min(key: any[], n: bigint): AtomicLike;
  max(key: any[], n: bigint): AtomicLike;
  enqueue(value: unknown, opts?: EnqueueOpts): AtomicLike;
  commit(): Promise<Commit>;
}

export interface ListIter extends AsyncIterableIterator<Entry> {
  readonly cursor: string;
}

export interface KvLike {
  get(key: any[]): Promise<Entry>;
  getMany(keys: any[][]): Promise<Entry[]>;
  set(key: any[], value: unknown, opts?: { expireIn?: number }): Promise<{ ok: boolean; versionstamp: string }>;
  delete(key: any[]): Promise<void>;
  list(selector: any, opts?: { limit?: number; reverse?: boolean; cursor?: string; batchSize?: number }): ListIter;
  atomic(): AtomicLike;
  enqueue(value: unknown, opts?: EnqueueOpts): Promise<{ ok: boolean; versionstamp: string }>;
  watch(keys: any[][], opts?: { raw?: boolean }): ReadableStream<Entry[]>;
}

export interface Ctx {
  KvU64: new (v: bigint) => { value: bigint };
}

export interface Assert {
  equal(actual: unknown, expected: unknown, msg?: string): void;
  ok(value: unknown, msg?: string): void;
  rejects(fn: () => Promise<unknown>, msg?: string): Promise<void>;
}

export type Case = { name: string; fn: (kv: KvLike, assert: Assert, ctx: Ctx) => Promise<void> };

function deepEqual(a: any, b: any): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return a.getTime() === (b as Date).getTime() || (isNaN(+a) && isNaN(+(b as Date)));
  if (a instanceof RegExp) return String(a) === String(b);
  if (a instanceof ArrayBuffer) a = new Uint8Array(a), b = new Uint8Array(b as ArrayBuffer);
  if (ArrayBuffer.isView(a)) {
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const bv = b as ArrayBufferView;
    const y = new Uint8Array(bv.buffer, bv.byteOffset, bv.byteLength);
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }
  if (a instanceof Map) {
    const m = b as Map<unknown, unknown>;
    return a.size === m.size && [...a].every(([k, v], i) => deepEqual(k, [...m][i][0]) && deepEqual(v, [...m][i][1]));
  }
  if (a instanceof Set) {
    const m = b as Set<unknown>;
    return a.size === m.size && [...a].every((v, i) => deepEqual(v, [...m][i]));
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length &&
    ka.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const show = (v: unknown) => {
  try {
    return JSON.stringify(v, (_, x) => typeof x === "bigint" ? `${x}n` : x);
  } catch {
    return String(v);
  }
};

export const assert: Assert = {
  equal(actual, expected, msg) {
    if (!deepEqual(actual, expected)) {
      throw new Error(`${msg ?? "not equal"}: got ${show(actual)}, expected ${show(expected)}`);
    }
  },
  ok(value, msg) {
    if (!value) throw new Error(msg ?? "expected truthy");
  },
  async rejects(fn, msg) {
    try {
      await fn();
    } catch {
      return;
    }
    throw new Error(msg ?? "expected rejection");
  },
};
