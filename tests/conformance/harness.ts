export interface KvLike {
  get(key: unknown[]): Promise<{ key: unknown; value: unknown; versionstamp: string | null }>;
  set(key: unknown[], value: unknown): Promise<{ ok: boolean; versionstamp: string }>;
}

export interface Assert {
  equal(actual: unknown, expected: unknown, msg?: string): void;
  ok(value: unknown, msg?: string): void;
  rejects(fn: () => Promise<unknown>, msg?: string): Promise<void>;
}

export type Case = { name: string; fn: (kv: KvLike, assert: Assert) => Promise<void> };

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Uint8Array) {
    const y = b as Uint8Array;
    return a.length === y.length && a.every((x, i) => x === y[i]);
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length &&
    ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

const show = (v: unknown) => {
  try { return JSON.stringify(v, (_, x) => typeof x === "bigint" ? `${x}n` : x); } catch { return String(v); }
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
    try { await fn(); } catch { return; }
    throw new Error(msg ?? "expected rejection");
  },
};
