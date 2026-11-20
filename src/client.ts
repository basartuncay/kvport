// Deno.Kv-compatible client over a KvPortDO stub. Validation mirrors Deno 2.9.8 (messages and
// sync-vs-async throwing probed against Deno.openKv(":memory:")).
import { compareBytes, decodeKey, encodeKey, type KvKey, MAX_READ_KEY_BYTES, MAX_WRITE_KEY_BYTES, prefixRange } from "./codec/key.ts";
import { decodeValue, encodeQueueValue, encodeValue, MAX_QUEUE_PAYLOAD_BYTES, valueSize } from "./codec/value.ts";
import { isKvU64, KvU64 } from "./codec/kvu64.ts";

export type { KvKey, KvKeyPart } from "./codec/key.ts";

// RPC wire types shared with src/do.ts
export type Row = { v: string; vs: string };
export type ListRow = { k: ArrayBuffer; v: string; vs: string };
export type Check = { k: ArrayBuffer; vs: string | null };
export type Mutation = {
  type: "set" | "delete" | "sum" | "min" | "max";
  k: ArrayBuffer;
  v?: string;
  expireIn?: number;
};
/** Queue message as sent to the DO; `backoff: null` means Deno's default schedule. */
export type Enqueue = { v: string; delay: number; backoff: number[] | null; kiu: ArrayBuffer[] };
/** Errors travel as data: RPC does not promise to keep the error class. */
export type CommitResult =
  | { ok: false }
  | { ok: true; versionstamp: string }
  | { error: { name: string; message: string } };

export type KvEntryMaybe<T = unknown> = { key: KvKey; value: T | null; versionstamp: string | null };
export type KvEntry<T = unknown> = { key: KvKey; value: T; versionstamp: string };
export type KvCommitResult = { ok: true; versionstamp: string };
export type KvCommitError = { ok: false };
export type KvConsistencyLevel = "strong" | "eventual";
export type KvListSelector =
  | { prefix: KvKey }
  | { prefix: KvKey; start: KvKey }
  | { prefix: KvKey; end: KvKey }
  | { start: KvKey; end: KvKey };
export type KvListOptions = {
  limit?: number;
  cursor?: string;
  reverse?: boolean;
  consistency?: KvConsistencyLevel;
  batchSize?: number;
};
export type AtomicCheck = { key: KvKey; versionstamp: string | null };
export type KvMutation =
  | { type: "set"; key: KvKey; value: unknown; expireIn?: number }
  | { type: "delete"; key: KvKey }
  | { type: "sum" | "min" | "max"; key: KvKey; value: KvU64 };

/** The DO's RPC surface as seen by the client (keeps this file free of cloudflare:workers). */
export interface KvPortStub {
  getMany(keys: ArrayBuffer[]): Promise<(Row | null)[]>;
  list(start: ArrayBuffer, end: ArrayBuffer, reverse: boolean, limit: number): Promise<{ rows: ListRow[]; more: boolean }>;
  commit(checks: Check[], mutations: Mutation[], enqueues?: Enqueue[]): Promise<CommitResult>;
  /** WebSocket upgrade for watch (a Durable Object stub has it). */
  fetch?(url: string, init?: RequestInit): Promise<Response>;
}
type Namespace = { idFromName(name: string): unknown; get(id: never): unknown };

const MAX_GET_MANY = 10;
const MAX_CHECKS = 100;
const MAX_MUTATIONS = 1000;
const MAX_TOTAL_MUTATION_BYTES = 819200;
const MAX_TOTAL_KEY_BYTES = 81920;
const MAX_BATCH = 1000;
const DEFAULT_BATCH = 500;
const VS_RE = /^[0-9a-fA-F]{20}$/;
const ERRORS: Record<string, ErrorConstructor> = { TypeError, RangeError, Error };

const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;

function readKey(key: KvKey): Uint8Array {
  const b = encodeKey(key);
  if (b.length + 1 > MAX_READ_KEY_BYTES) throw new TypeError(`Key too large for read (max ${MAX_READ_KEY_BYTES} bytes)`);
  return b;
}

function writeKey(key: KvKey): Uint8Array {
  const b = encodeKey(key);
  if (b.length === 0) throw new TypeError("key cannot be empty");
  if (b.length > MAX_WRITE_KEY_BYTES) throw new TypeError(`Key too large for write (max ${MAX_WRITE_KEY_BYTES} bytes)`);
  return b;
}

function checkExpireIn(expireIn: unknown) {
  if (expireIn !== undefined && !(Number.isSafeInteger(expireIn) && (expireIn as number) >= 0)) {
    throw new TypeError(`expireIn must be a non-negative integer: received ${expireIn}`);
  }
  // Deno 2.9.8 rejects expiry times past chrono's max UTC millis (year 262142), probed by binary search.
  if (expireIn !== undefined && Date.now() + (expireIn as number) > MAX_EXPIRES_AT) {
    throw new TypeError(`Invalid mutation: expireIn is too large: ${expireIn}`);
  }
}
const MAX_EXPIRES_AT = 8_210_266_876_799_999;

// Queue limits: Deno 2.9.8 ext/kv/01_db.ts (messages copied); MAX_UNDELIVERED_KEYS is kvport's own.
export const MAX_QUEUE_DELAY = 30 * 24 * 60 * 60 * 1000;
export const MAX_BACKOFF_INTERVALS = 5;
export const MAX_BACKOFF_INTERVAL = 60 * 60 * 1000;
export const MAX_UNDELIVERED_KEYS = 100;

/** Deno 2.9.8: `Too many keys (max 10)`, thrown synchronously. */
export const MAX_WATCH_KEYS = 10;
/** Consecutive failed reconnects before a watch stream errors. */
const WATCH_RETRIES = 10;

export type EnqueueOptions = { delay?: number; keysIfUndelivered?: KvKey[]; backoffSchedule?: number[] };

function checkEnqueueOptions(opts: EnqueueOptions | undefined) {
  const delay = opts?.delay;
  if (delay !== undefined) {
    if (delay < 0) throw new TypeError(`Delay must be >= 0: received ${delay}`);
    if (delay > MAX_QUEUE_DELAY) throw new TypeError(`Delay cannot be greater than 30 days: received ${delay}`);
    if (Number.isNaN(delay)) throw new TypeError("Delay cannot be NaN");
    if (typeof delay !== "number") throw new TypeError("Invalid delay: expected a number");
  }
  const bo = opts?.backoffSchedule;
  if (bo !== undefined) {
    if (!Array.isArray(bo)) throw new TypeError("Invalid backoffSchedule: expected an array");
    if (bo.length > MAX_BACKOFF_INTERVALS) {
      throw new TypeError(`Invalid backoffSchedule, max ${MAX_BACKOFF_INTERVALS} intervals allowed`);
    }
    bo.forEach((x, i) => {
      if (typeof x !== "number" || !(x >= 0 && x <= MAX_BACKOFF_INTERVAL)) {
        throw new TypeError(`Invalid backoffSchedule, interval at index ${i} is invalid`);
      }
    });
  }
  const kiu = opts?.keysIfUndelivered;
  if (kiu !== undefined && !Array.isArray(kiu)) throw new TypeError("Invalid keysIfUndelivered: expected an array of keys");
  if (kiu && kiu.length > MAX_UNDELIVERED_KEYS) {
    throw new TypeError(`Too many keysIfUndelivered (max ${MAX_UNDELIVERED_KEYS})`);
  }
}

/**
 * kv.watch over a hibernatable WebSocket to the Durable Object (docs/watch.md). Pull-based like Deno's:
 * a reader that falls behind gets the latest entries, not every intermediate state. On a dropped
 * connection it reconnects with the last versionstamps it saw, so nothing is re-sent and no change is lost.
 */
function watchStream(stub: KvPortStub, keys: readonly KvKey[], raw: boolean): ReadableStream<KvEntryMaybe[]> {
  if (!Array.isArray(keys)) throw new TypeError("Invalid keys: expected an array of keys");
  if (keys.length > MAX_WATCH_KEYS) throw new TypeError(`Too many keys (max ${MAX_WATCH_KEYS})`);
  const enc = keys.map(readKey);
  const norm = enc.map(decodeKey);
  const wire = enc.map((b) => btoa(String.fromCharCode(...b)));
  let latest: KvEntryMaybe[] | null = null;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  let seen: (string | null)[] | null = null;
  let ws: WebSocket | null = null;
  let done = false;
  let retries = 0;
  const signal = () => {
    wake?.();
    wake = null;
  };
  const fail = (e: Error) => {
    failure ??= e;
    signal();
  };
  const retry = () => {
    if (done) return;
    if (++retries > WATCH_RETRIES) return fail(new Error("kvport: watch connection lost"));
    setTimeout(connect, Math.min(100 * 2 ** (retries - 1), 5000));
  };
  const connect = async () => {
    if (!stub.fetch) return fail(new TypeError("kvport: watch needs a Durable Object stub"));
    let res: Response;
    try {
      res = await stub.fetch("http://kvport/watch", { headers: { Upgrade: "websocket" } });
    } catch {
      return retry(); // object reset or network error
    }
    const sock = (res as Response & { webSocket?: WebSocket | null }).webSocket;
    if (!sock) return fail(new TypeError(await res.text())); // limit reached or not a KvPortDO
    if (done) return sock.accept(), sock.close(1000);
    ws = sock;
    let ended = false;
    const end = (code: number, reason: string) => {
      if (ended) return;
      ended = true;
      ws = null;
      if (done) return;
      if (code === 1008) fail(new TypeError(reason)); // rejected by the object: limit or bad request
      else retry();
    };
    sock.addEventListener("message", (ev) => {
      const rows = JSON.parse(ev.data as string) as (Row | null)[];
      retries = 0;
      seen = rows.map((r) => r?.vs ?? null);
      latest = rows.map((r, i) => entry(norm[i], r));
      signal();
    });
    sock.addEventListener("close", (ev) => end(ev.code, ev.reason));
    sock.addEventListener("error", () => end(1006, ""));
    sock.accept();
    sock.send(JSON.stringify({ keys: wire, raw, vs: seen }));
  };
  return new ReadableStream<KvEntryMaybe[]>({
    start(ctrl) {
      if (enc.length === 0) ctrl.close(); // as in Deno: no keys, empty stream
      else connect();
    },
    async pull(ctrl) {
      while (latest === null && failure === null && !done) await new Promise<void>((r) => (wake = r));
      if (done) return;
      if (latest) ctrl.enqueue(latest), latest = null;
      else ctrl.error(failure);
    },
    cancel() {
      done = true;
      signal();
      ws?.close(1000);
    },
  });
}

const entry = (key: KvKey, r: { v: string; vs: string } | null): KvEntryMaybe =>
  r ? { key, value: decodeValue(r.v), versionstamp: r.vs } : { key, value: null, versionstamp: null };

function b64url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new TypeError("invalid cursor");
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    throw new TypeError("invalid cursor");
  }
}

function positiveInt(name: string, n: unknown) {
  if (!(Number.isSafeInteger(n) && (n as number) > 0)) throw new Error(`${name} must be a positive integer: received ${n}`);
}

/** Async iterator over a key range; `cursor` is base64url of the last returned key (opaque to callers). */
export class KvListIterator<T = unknown> implements AsyncIterableIterator<KvEntry<T>> {
  #stub: KvPortStub;
  #start: Uint8Array;
  #end: Uint8Array;
  #reverse: boolean;
  #left: number;
  #batch: number;
  #buf: ListRow[] = [];
  #more = true;
  #started = false;
  #cursor = "";
  #err?: Error;

  constructor(stub: KvPortStub, selector: KvListSelector, opts: KvListOptions = {}) {
    const sel = selector as { prefix?: KvKey; start?: KvKey; end?: KvKey };
    const has = (k: string) => k in sel && (sel as Record<string, unknown>)[k] !== undefined;
    if (has("prefix") && has("start") && has("end")) {
      throw new TypeError("Selector can not specify a 'prefix', 'start' and 'end' key at the same time");
    }
    if (!has("prefix") && !(has("start") && has("end"))) {
      throw new TypeError("Selector must specify either 'prefix' or both 'start' and 'end' key");
    }
    let start: Uint8Array, end: Uint8Array;
    if (sel.prefix) {
      ({ start, end } = prefixRange(sel.prefix));
      readKey(sel.prefix);
      if (sel.start) {
        const s = readKey(sel.start);
        if (compareBytes(s, start) < 0 || compareBytes(s, end) > 0) {
          throw new TypeError("Start key is not in the keyspace defined by prefix");
        }
        start = s;
      }
      if (sel.end) {
        const e = readKey(sel.end);
        if (compareBytes(e, start) < 0 || compareBytes(e, end) > 0) throw new TypeError("End key is not in the keyspace defined by prefix");
        end = e;
      }
    } else {
      start = readKey(sel.start!);
      end = readKey(sel.end!);
      if (compareBytes(start, end) > 0) throw new TypeError("Start key is greater than end key");
    }
    if (opts.limit !== undefined) positiveInt("Limit", opts.limit);
    this.#stub = stub;
    this.#start = start;
    this.#end = end;
    this.#reverse = !!opts.reverse;
    this.#left = opts.limit ?? Infinity;
    this.#batch = Math.min(opts.limit ?? DEFAULT_BATCH, DEFAULT_BATCH);
    try {
      if (opts.batchSize !== undefined) {
        positiveInt("batchSize", opts.batchSize);
        if (opts.batchSize > MAX_BATCH) throw new TypeError(`Too many entries (max ${MAX_BATCH})`);
        this.#batch = opts.batchSize;
      }
      if (opts.cursor !== undefined && opts.cursor !== "") {
        // Deno reports cursor and batchSize problems on the first next(), not here.
        const c = fromB64url(opts.cursor);
        if (compareBytes(c, start) < 0 || compareBytes(c, end) >= 0) throw new TypeError("invalid cursor");
        if (this.#reverse) this.#end = c;
        else this.#start = after(c);
      }
    } catch (e) {
      this.#err = e as Error;
    }
  }

  get cursor(): string {
    if (!this.#started) throw new Error("Cannot get cursor before first iteration");
    return this.#cursor;
  }

  async next(): Promise<IteratorResult<KvEntry<T>, undefined>> {
    this.#started = true;
    if (this.#err) throw this.#err;
    if (this.#left <= 0) return { done: true, value: undefined };
    if (this.#buf.length === 0 && this.#more && compareBytes(this.#start, this.#end) < 0) {
      const page = await this.#stub.list(buf(this.#start), buf(this.#end), this.#reverse, Math.min(this.#batch, this.#left));
      this.#buf = page.rows;
      this.#more = page.more;
    }
    const r = this.#buf.shift();
    if (!r) {
      this.#cursor = "";
      return { done: true, value: undefined };
    }
    const k = new Uint8Array(r.k);
    if (this.#reverse) this.#end = k;
    else this.#start = after(k);
    this.#left--;
    this.#cursor = b64url(k);
    return { done: false, value: { key: decodeKey(k), value: decodeValue(r.v) as T, versionstamp: r.vs } };
  }

  [Symbol.asyncIterator](): KvListIterator<T> {
    return this;
  }
}

/** Smallest key strictly greater than `k`. */
function after(k: Uint8Array): Uint8Array {
  const out = new Uint8Array(k.length + 1);
  out.set(k);
  return out;
}

export class AtomicOperation {
  #stub: KvPortStub;
  #checks: AtomicCheck[] = [];
  #muts: { type: Mutation["type"]; key: KvKey; v?: string; expireIn?: number; size: number }[] = [];
  #enqs: { v: string; size: number; delay: number; backoff: number[] | null; kiu: KvKey[] }[] = [];

  constructor(stub: KvPortStub) {
    this.#stub = stub;
  }

  check(...checks: AtomicCheck[]): this {
    for (const c of checks) {
      if (c.versionstamp !== null && !(typeof c.versionstamp === "string" && VS_RE.test(c.versionstamp))) {
        throw new TypeError("Invalid check");
      }
      this.#checks.push({ key: c.key, versionstamp: c.versionstamp });
    }
    return this;
  }

  mutate(...mutations: KvMutation[]): this {
    for (const m of mutations) {
      switch (m.type) {
        case "set":
          checkExpireIn(m.expireIn);
          this.#muts.push({ type: "set", key: m.key, v: encodeValue(m.value), expireIn: m.expireIn, size: valueSize(m.value) });
          break;
        case "delete":
          this.#muts.push({ type: "delete", key: m.key, size: 0 });
          break;
        case "sum":
        case "min":
        case "max": {
          const v = m.value as unknown;
          const u = isKvU64(v) ? v : new KvU64(v as bigint); // Deno also accepts a bare bigint here
          this.#muts.push({ type: m.type, key: m.key, v: encodeValue(new KvU64(u.value)), size: 8 });
          break;
        }
        default:
          throw new TypeError("Invalid mutation type");
      }
    }
    return this;
  }

  set(key: KvKey, value: unknown, options?: { expireIn?: number }): this {
    return this.mutate({ type: "set", key, value, expireIn: options?.expireIn });
  }

  delete(key: KvKey): this {
    return this.mutate({ type: "delete", key });
  }

  sum(key: KvKey, n: bigint): this {
    return this.mutate({ type: "sum", key, value: new KvU64(n) });
  }

  min(key: KvKey, n: bigint): this {
    return this.mutate({ type: "min", key, value: new KvU64(n) });
  }

  max(key: KvKey, n: bigint): this {
    return this.mutate({ type: "max", key, value: new KvU64(n) });
  }

  /** Validation and clone errors throw here (synchronously, as in Deno); size and key errors at commit. */
  enqueue(value: unknown, options?: EnqueueOptions): this {
    checkEnqueueOptions(options);
    const { v, size } = encodeQueueValue(value);
    this.#enqs.push({
      v,
      size,
      delay: Math.floor(options?.delay ?? 0),
      backoff: options?.backoffSchedule?.map(Math.floor) ?? null,
      kiu: [...(options?.keysIfUndelivered ?? [])],
    });
    return this;
  }

  async commit(): Promise<KvCommitResult | KvCommitError> {
    if (this.#checks.length > MAX_CHECKS) throw new TypeError(`Too many checks (max ${MAX_CHECKS})`);
    if (this.#muts.length + this.#enqs.length > MAX_MUTATIONS) throw new TypeError(`Too many mutations (max ${MAX_MUTATIONS})`);
    let keyBytes = 0, total = 0;
    const checks: Check[] = this.#checks.map((c) => {
      const k = writeKey(c.key);
      keyBytes += k.length;
      return { k: buf(k), vs: c.versionstamp?.toLowerCase() ?? null };
    });
    const muts: Mutation[] = this.#muts.map((m) => {
      const k = writeKey(m.key);
      keyBytes += k.length;
      total += k.length + m.size;
      return { type: m.type, k: buf(k), v: m.v, expireIn: m.expireIn };
    });
    const enqs: Enqueue[] = this.#enqs.map((e) => {
      if (e.size > MAX_QUEUE_PAYLOAD_BYTES) throw new TypeError(`enqueue payload too large (max ${MAX_QUEUE_PAYLOAD_BYTES} bytes)`);
      total += e.size + 4 * (e.backoff?.length ?? 0);
      // kvport: undelivered keys are validated and counted as write keys (Deno writes them unchecked)
      const kiu = e.kiu.map((key) => {
        const k = writeKey(key);
        keyBytes += k.length;
        return buf(k);
      });
      return { v: e.v, delay: e.delay, backoff: e.backoff, kiu };
    });
    if (total > MAX_TOTAL_MUTATION_BYTES) throw new TypeError(`Total mutation size too large (max ${MAX_TOTAL_MUTATION_BYTES} bytes)`);
    if (keyBytes > MAX_TOTAL_KEY_BYTES) throw new TypeError(`Total key size too large (max ${MAX_TOTAL_KEY_BYTES} bytes)`);
    const r = await this.#stub.commit(checks, muts, enqs);
    if ("error" in r) throw new (ERRORS[r.error.name] ?? Error)(r.error.message);
    return r;
  }
}

export class KvPort {
  #stub: KvPortStub;

  constructor(stub: KvPortStub) {
    this.#stub = stub;
  }

  async get<T = unknown>(key: KvKey, _opts?: { consistency?: KvConsistencyLevel }): Promise<KvEntryMaybe<T>> {
    return (await this.getMany<[T]>([key]))[0];
  }

  getMany<T extends readonly unknown[]>(
    keys: readonly KvKey[],
    _opts?: { consistency?: KvConsistencyLevel },
  ): Promise<{ [K in keyof T]: KvEntryMaybe<T[K]> }> {
    if (keys.length > MAX_GET_MANY) throw new TypeError(`Too many ranges (max ${MAX_GET_MANY})`);
    return (async () => {
      const enc = keys.map(readKey);
      const rows = enc.length ? await this.#stub.getMany(enc.map(buf)) : [];
      return rows.map((r, i) => entry(decodeKey(enc[i]), r)) as never;
    })();
  }

  async set(key: KvKey, value: unknown, options?: { expireIn?: number }): Promise<KvCommitResult> {
    return (await this.atomic().set(key, value, options).commit()) as KvCommitResult;
  }

  async delete(key: KvKey): Promise<void> {
    await this.atomic().delete(key).commit();
  }

  list<T = unknown>(selector: KvListSelector, options?: KvListOptions): KvListIterator<T> {
    return new KvListIterator<T>(this.#stub, selector, options);
  }

  atomic(): AtomicOperation {
    return new AtomicOperation(this.#stub);
  }

  /** Same as Deno: `{ ok: true, versionstamp }`; delivery goes to `onQueue` in your KvPortDO subclass. */
  async enqueue(value: unknown, options?: EnqueueOptions): Promise<KvCommitResult> {
    return (await this.atomic().enqueue(value, options).commit()) as KvCommitResult;
  }

  /** Workers have no long-lived listener: override `onQueue(value, kv)` in a KvPortDO subclass instead. */
  listenQueue(_handler?: unknown): never {
    throw new Error("kvport: listenQueue is not available in a Worker; override onQueue(value, kv) in a KvPortDO subclass (see COMPAT.md)");
  }

  /** Same as Deno's: the current entries at once, then a new array whenever a versionstamp changes. */
  watch<T extends readonly unknown[]>(
    keys: readonly KvKey[],
    options?: { raw?: boolean },
  ): ReadableStream<{ [K in keyof T]: KvEntryMaybe<T[K]> }> {
    return watchStream(this.#stub, keys, !!options?.raw) as never;
  }

  close(): void {}

  [Symbol.dispose](): void {}
}

/** Opens the database `name` (one Durable Object per name) on a KvPortDO namespace binding. */
export function openKv(ns: Namespace, name = "default"): KvPort {
  return new KvPort(ns.get(ns.idFromName(name) as never) as KvPortStub);
}
