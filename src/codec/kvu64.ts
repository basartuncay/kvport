// Mirror of Deno.KvU64: frozen, own enumerable `value`, same error classes/messages as Deno 2.9.8.
const MAX_U64 = (1n << 64n) - 1n;

export class KvU64 {
  readonly value!: bigint;

  constructor(value: bigint) {
    if (typeof value !== "bigint") {
      throw new TypeError(`Value must be a bigint: received ${typeof value}`);
    }
    if (value < 0n) {
      throw new RangeError(
        `Value must be a positive bigint: received ${value}`,
      );
    }
    if (value > MAX_U64) {
      throw new RangeError("Value must fit in a 64-bit unsigned integer");
    }
    Object.defineProperty(this, "value", { value, enumerable: true });
    Object.freeze(this);
  }

  valueOf(): bigint {
    return this.value;
  }

  toString(): string {
    return this.value.toString();
  }

  get [Symbol.toStringTag](): string {
    return "Deno.KvU64";
  }
}

/** True for our KvU64 and for Deno.KvU64 (duck-typed, so this file needs no Deno global). */
export function isKvU64(v: unknown): v is { readonly value: bigint } {
  return typeof v === "object" && v !== null &&
    Object.prototype.toString.call(v) === "[object Deno.KvU64]" &&
    typeof (v as { value?: unknown }).value === "bigint";
}
