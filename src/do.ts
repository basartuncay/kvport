import { DurableObject } from "cloudflare:workers";
import { compareBytes, decodeKey, encodeKey, MAX_READ_KEY_BYTES, MAX_WRITE_KEY_BYTES } from "./codec/key.ts";
import { decodeValue, encodeValue, MAX_VALUE_BYTES, valueSize } from "./codec/value.ts";
import { isKvU64, KvU64 } from "./codec/kvu64.ts";

import { KvPort, MAX_BACKOFF_INTERVAL, MAX_BACKOFF_INTERVALS, MAX_QUEUE_DELAY, MAX_UNDELIVERED_KEYS, MAX_WATCH_KEYS } from "./client.ts";
import type { Check, CommitResult, Enqueue, KvPortStub, ListRow, Mutation, Row } from "./client.ts";
import { cronJob, type CronResult } from "./cron.ts";

const SWEEP_BATCH = 1000;
const IMPORT_MAX = 500;
// workerd's setAlarm rejects dates after year 2189; later expiries get an early sweep that reschedules.
const ALARM_MAX = Date.UTC(2189, 0, 1);
const LIVE = "(expires IS NULL OR expires > ?)";
// Queue (see docs/queues.md). Default schedule and 100,000 cap are Deno's (denokv 0.14 sqlite backend; Deploy docs).
export const DEFAULT_BACKOFF = [100, 1000, 5000, 30000, 60000];
export const MAX_QUEUED = 100_000;
/** A delivery that has not finished after this long (isolate died) counts as a failed attempt. */
export const LEASE_MS = 60_000;
/** Deliveries per alarm run; more due messages get a follow-up alarm right away. */
const QUEUE_BATCH = 100;
/**
 * Wall-clock budget of one alarm run. Cloudflare cuts an alarm handler off after 15 minutes of wall time
 * (developers.cloudflare.com/durable-objects/platform/limits, "Wall time limits by invocation type");
 * deliveries stop at 70 % of it and the alarm is re-armed at once.
 */
export const ALARM_BUDGET_MS = 15 * 60_000;

/**
 * Deno.cron (see docs/cron.md): a run holds the lease row for at most this long. Matches the 15-minute wall-time limit
 * of Cron Triggers and alarms; a run whose isolate died stops blocking the next one after it.
 */
export const CRON_LEASE_MS = 15 * 60_000;

// kv.watch (see docs/watch.md): one hibernatable WebSocket per watch; keys in the `watch` table.
export const MAX_WATCHERS = 10_000;
export const MAX_WATCHERS_PER_KEY = 1_000;
/** Socket attachment: `vs` = versionstamps last sent (null until the watch request arrived). */
type WatchState = { id: string; raw: boolean; vs: (string | null)[] | null };

export const stamp = (n: number) => n.toString(16).padStart(20, "0");

class CommitError extends Error {
  constructor(readonly kind: "TypeError" | "RangeError" | "Error", message: string) {
    super(message);
  }
}

export class KvPortDO extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: never) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS kv(k BLOB PRIMARY KEY, v TEXT NOT NULL, vs INTEGER NOT NULL, expires INTEGER)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS kv_expires ON kv(expires) WHERE expires IS NOT NULL");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY CHECK (id = 1), vs INTEGER NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO meta(id, vs) VALUES (1, 0)");
    // attempt = deliveries started; leased = 1 while a delivery runs (ts is then its lease deadline)
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS queue(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, v TEXT NOT NULL, " +
        "backoff TEXT NOT NULL, kiu TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, leased INTEGER NOT NULL DEFAULT 0)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS queue_ts ON queue(ts, id)");
    // row count kept separately: COUNT(*) would read (and bill) every queued row on each enqueue
    this.sql.exec("CREATE TABLE IF NOT EXISTS qmeta(id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO qmeta(id, n) VALUES (1, 0)");
    // Deno.cron per job name: lease = end of the running run (0 when idle); retry_at = next retry (lease end while a retry runs), attempt = retries started
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS cron(name TEXT PRIMARY KEY, lease INTEGER NOT NULL, retry_at INTEGER, attempt INTEGER NOT NULL)",
    );
    // watched keys per socket; the attachment (max 2 KB) is too small for 10 keys of 2 KB
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS watch(ws TEXT NOT NULL, i INTEGER NOT NULL, k BLOB NOT NULL, PRIMARY KEY (ws, i))",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS watch_k ON watch(k)");
    // a restart drops every socket without a close event, so rows without any live socket are stale
    if (ctx.getWebSockets().length === 0) this.sql.exec("DELETE FROM watch");
    // messages enqueued before a handler was deployed: make sure an alarm picks them up
    if (this.hasHandler()) {
      ctx.blockConcurrencyWhile(async () => {
        const next = this.nextQueueTs();
        if (next !== null) await this.scheduleSweep(next);
      });
    }
  }

  /**
   * Queue handler, the Workers counterpart of `kv.listenQueue(handler)`: override it in a subclass.
   * Throwing (or rejecting) is a failed attempt and is retried per the message's backoffSchedule.
   * `kv` is this database, called in-process. Without an override, messages wait in the queue.
   */
  onQueue(_value: unknown, _kv: KvPort): void | Promise<void> {}

  private hasHandler(): boolean {
    return this.onQueue !== KvPortDO.prototype.onQueue;
  }

  private nextQueueTs(): number | null {
    return this.sql.exec<{ t: number | null }>("SELECT MIN(ts) AS t FROM queue").one().t;
  }

  private nextStamp(): number {
    return this.sql.exec("UPDATE meta SET vs = vs + 1 WHERE id = 1 RETURNING vs").one().vs as number;
  }

  private row(k: ArrayBuffer, now: number): { v: string; vs: number } | undefined {
    return this.sql
      .exec<{ v: string; vs: number }>(`SELECT v, vs FROM kv WHERE k = ? AND ${LIVE}`, k, now)
      .toArray()[0];
  }

  getMany(keys: ArrayBuffer[]): (Row | null)[] {
    const now = Date.now();
    return keys.map((k) => {
      const r = this.row(k, now);
      return r ? { v: r.v, vs: stamp(r.vs) } : null;
    });
  }

  /** Rows in [start, end), at most `limit`; `more` is true when rows beyond the page exist. */
  list(start: ArrayBuffer, end: ArrayBuffer, reverse: boolean, limit: number): { rows: ListRow[]; more: boolean } {
    const rows = this.sql
      .exec<{ k: ArrayBuffer; v: string; vs: number }>(
        `SELECT k, v, vs FROM kv WHERE k >= ? AND k < ? AND ${LIVE} ORDER BY k ${reverse ? "DESC" : "ASC"} LIMIT ?`,
        start,
        end,
        Date.now(),
        limit + 1,
      )
      .toArray();
    const more = rows.length > limit;
    return { rows: rows.slice(0, limit).map((r) => ({ k: r.k, v: r.v, vs: stamp(r.vs) })), more };
  }

  async commit(checks: Check[], mutations: Mutation[], enqueues: Enqueue[] = []): Promise<CommitResult> {
    const now = Date.now();
    let res: CommitResult;
    let earliest: number | undefined;
    try {
      res = this.ctx.storage.transactionSync(() => {
        for (const c of checks) {
          const r = this.row(c.k, now);
          if ((r ? stamp(r.vs) : null) !== c.vs) return { ok: false } as const;
        }
        const vs = this.nextStamp();
        for (const m of mutations) {
          if (m.type === "delete") {
            this.sql.exec("DELETE FROM kv WHERE k = ?", m.k);
            continue;
          }
          let v = m.v as string;
          let expires: number | null = null;
          if (m.type === "set") {
            if (m.expireIn !== undefined) {
              expires = now + m.expireIn;
              earliest = Math.min(earliest ?? expires, expires);
            }
          } else {
            v = this.combine(m.type, this.row(m.k, now)?.v, v);
          }
          this.sql.exec(
            "INSERT OR REPLACE INTO kv(k, v, vs, expires) VALUES (?, ?, ?, ?)",
            m.k,
            v,
            vs,
            expires,
          );
        }
        if (enqueues.length) earliest = Math.min(earliest ?? Infinity, this.insertQueued(enqueues, now));
        return { ok: true, versionstamp: stamp(vs) } as const;
      });
    } catch (e) {
      if (e instanceof CommitError) return { error: { name: e.kind, message: e.message } };
      throw e;
    }
    if ("versionstamp" in res) this.notify(mutations.map((m) => m.k));
    if (earliest !== undefined) await this.scheduleSweep(earliest);
    return res;
  }

  /** Inserts queue rows; returns the earliest delivery time. Re-checks the limits that bound retries and storage. */
  private insertQueued(enqueues: Enqueue[], now: number): number {
    const n = this.sql.exec<{ n: number }>("SELECT n FROM qmeta WHERE id = 1").one().n;
    if (n + enqueues.length > MAX_QUEUED) throw new CommitError("TypeError", `Queue is full (max ${MAX_QUEUED} messages)`);
    let earliest = Infinity;
    for (const e of enqueues) {
      const backoff = e.backoff ?? DEFAULT_BACKOFF;
      if (
        typeof e.delay !== "number" || !(e.delay >= 0 && e.delay <= MAX_QUEUE_DELAY) || !Array.isArray(backoff) ||
        backoff.length > MAX_BACKOFF_INTERVALS ||
        !backoff.every((x) => typeof x === "number" && x >= 0 && x <= MAX_BACKOFF_INTERVAL) ||
        typeof e.v !== "string" || !Array.isArray(e.kiu) || e.kiu.length > MAX_UNDELIVERED_KEYS ||
        !e.kiu.every((k) => k.byteLength > 0 && k.byteLength <= MAX_WRITE_KEY_BYTES)
      ) {
        throw new CommitError("TypeError", "Invalid enqueue");
      }
      const ts = now + e.delay;
      earliest = Math.min(earliest, ts);
      this.sql.exec(
        "INSERT INTO queue(ts, v, backoff, kiu) VALUES (?, ?, ?, ?)",
        ts,
        e.v,
        JSON.stringify(backoff),
        JSON.stringify(e.kiu.map((k) => b64(new Uint8Array(k)))),
      );
    }
    this.sql.exec("UPDATE qmeta SET n = n + ? WHERE id = 1", enqueues.length);
    return earliest;
  }

  private combine(type: "sum" | "min" | "max", current: string | undefined, operand: string): string {
    const op = decodeValue(operand);
    if (!isKvU64(op)) throw new CommitError("TypeError", `Invalid '${type}' operand`);
    if (current === undefined) return operand;
    const cur = decodeValue(current);
    if (!isKvU64(cur)) {
      throw new CommitError("TypeError", `Failed to perform '${type}' mutation on a non-U64 value in the database`);
    }
    const a = cur.value, b = op.value;
    const n = type === "sum" ? (a + b) & 0xffff_ffff_ffff_ffffn : type === "min" ? (a < b ? a : b) : a > b ? a : b;
    return encodeValue(new KvU64(n));
  }

  private async scheduleSweep(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    at = Math.min(at, ALARM_MAX);
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    const swept = this.sql.exec<{ k: ArrayBuffer }>(
      "DELETE FROM kv WHERE k IN (SELECT k FROM kv WHERE expires <= ? LIMIT ?) RETURNING k",
      Date.now(),
      SWEEP_BATCH,
    ).toArray();
    this.notify(swept.map((r) => r.k));
    const handler = this.hasHandler();
    // one budget for both; cron retries first, so a steady queue backlog cannot starve them
    const deadline = Date.now() + this.alarmBudgetMs * 0.7;
    await this.retryCrons(deadline);
    if (handler) await this.deliverDue(deadline);
    const e = this.sql.exec<{ e: number | null }>("SELECT MIN(expires) AS e FROM kv").one().e;
    const q = handler ? this.nextQueueTs() : null;
    const c = this.sql.exec<{ c: number | null }>("SELECT MIN(retry_at) AS c FROM cron").one().c;
    const next = Math.min(e ?? Infinity, q ?? Infinity, c ?? Infinity);
    if (next !== Infinity) await this.ctx.storage.setAlarm(Math.min(Math.max(next, Date.now()), ALARM_MAX));
  }

  /** Runs the cron job `name` now (called by cron.dispatch for a Cron Trigger), unless a run of it is in progress. */
  cronRun(name: string): Promise<CronResult> {
    return this.runCron(name, false);
  }

  /** Due retries until `deadline`; the rest keep their retry_at, so the alarm re-armed by alarm() runs them next. */
  private async retryCrons(deadline: number) {
    const due = this.sql.exec<{ name: string }>("SELECT name FROM cron WHERE retry_at <= ? ORDER BY retry_at", Date.now());
    for (const { name } of due.toArray()) {
      if (Date.now() >= deadline) return;
      await this.runCron(name, true);
    }
  }

  /**
   * One run, at most one at a time per name. A scheduled run replaces a pending retry; a retry that finds the job
   * running or already superseded is dropped. After a failure the next retry waits backoff[attempt] ms.
   */
  private async runCron(name: string, retry: boolean): Promise<CronResult> {
    const job = cronJob(name);
    if (!job) {
      this.sql.exec("UPDATE cron SET retry_at = NULL WHERE name = ?", name);
      console.error(`kvport: cron job "${name}" is not registered in this isolate (call cron.register at module top level)`);
      return "unknown";
    }
    // no await between this read and the write below, so two calls cannot both take the lease
    const now = Date.now();
    const row = this.sql
      .exec<{ lease: number; retry_at: number | null; attempt: number }>("SELECT lease, retry_at, attempt FROM cron WHERE name = ?", name)
      .toArray()[0];
    if (row && row.lease > now) return "skipped";
    // a retry re-checks due-ness: a run during the retry loop may have set a new retry_at with its own backoff
    if (retry && (row?.retry_at == null || row.retry_at > now)) return "skipped";
    const attempt = retry ? row!.attempt : 0;
    // the lease value is this run's token: only the run that holds it may release it
    const lease = now + CRON_LEASE_MS;
    // a retry keeps a retry_at (at its lease end) and counts as started, so a run cut off by a dying isolate is
    // retried after the lease instead of lost, and repeated deaths stay bounded by the backoff schedule
    this.sql.exec(
      "INSERT OR REPLACE INTO cron(name, lease, retry_at, attempt) VALUES (?, ?, ?, ?)",
      name,
      lease,
      retry ? lease : null,
      retry ? attempt + 1 : 0,
    );
    let ok = false;
    try {
      await job.handler({ name, env: this.env as unknown as Record<string, unknown>, kv: new KvPort(this as unknown as KvPortStub) });
      ok = true;
    } catch (err) {
      // class name only, as for queue handlers
      const kind = err instanceof Error ? err.constructor.name : typeof err;
      console.error(`kvport: cron job "${name}" failed (retry ${attempt} of ${job.backoff.length}): ${kind}`);
    }
    if (ok || attempt >= job.backoff.length) {
      this.sql.exec("UPDATE cron SET lease = 0, retry_at = NULL, attempt = 0 WHERE name = ? AND lease = ?", name, lease);
    } else {
      const at = Date.now() + job.backoff[attempt];
      const own = this.sql.exec(
        "UPDATE cron SET lease = 0, retry_at = ?, attempt = ? WHERE name = ? AND lease = ?",
        at,
        attempt + 1,
        name,
        lease,
      ).rowsWritten;
      if (own) await this.scheduleSweep(at);
    }
    return ok ? "ok" : "failed";
  }

  /** Wall-clock budget of one alarm run (ALARM_BUDGET_MS); a test may lower it. */
  protected alarmBudgetMs = ALARM_BUDGET_MS;

  /** At-least-once delivery of due messages, oldest first, one at a time, until `deadline`. */
  private async deliverDue(deadline: number) {
    type Q = { id: number; v: string; backoff: string; kiu: string; attempt: number; leased: number };
    for (let i = 0; i < QUEUE_BATCH && Date.now() < deadline; i++) {
      const m = this.sql
        .exec<Q>("SELECT id, v, backoff, kiu, attempt, leased FROM queue WHERE ts <= ? ORDER BY ts, id LIMIT 1", Date.now())
        .toArray()[0];
      if (!m) return;
      if (m.leased) {
        // the previous delivery never finished (isolate died): count it as failed, so retries stay bounded
        this.failed(m);
        continue;
      }
      m.attempt++;
      this.sql.exec("UPDATE queue SET leased = 1, attempt = ?, ts = ? WHERE id = ?", m.attempt, Date.now() + LEASE_MS, m.id);
      let ok = false;
      try {
        await this.onQueue(decodeValue(m.v), new KvPort(this as unknown as KvPortStub));
        ok = true;
      } catch (err) {
        // class name only: messages and stacks of handler errors often contain the payload
        const name = err instanceof Error ? err.constructor.name : typeof err;
        console.error(`kvport: queue handler failed (message ${m.id}, attempt ${m.attempt}): ${name}`);
      }
      if (ok) this.ctx.storage.transactionSync(() => this.removeQueued(m.id));
      else this.failed(m);
    }
  }

  /** Failed attempt `m.attempt`: retry after the next backoff interval, or write keysIfUndelivered and drop it. */
  private failed(m: { id: number; v: string; backoff: string; kiu: string; attempt: number }) {
    const backoff = JSON.parse(m.backoff) as number[];
    if (m.attempt <= backoff.length) {
      this.sql.exec("UPDATE queue SET leased = 0, ts = ? WHERE id = ?", Date.now() + backoff[m.attempt - 1], m.id);
      return;
    }
    const keys = JSON.parse(m.kiu) as string[];
    this.ctx.storage.transactionSync(() => {
      if (keys.length) {
        const vs = this.nextStamp();
        for (const k of keys) {
          this.sql.exec("INSERT OR REPLACE INTO kv(k, v, vs, expires) VALUES (?, ?, ?, NULL)", unb64(k), m.v, vs);
        }
      }
      this.removeQueued(m.id);
    });
    this.notify(keys.map(unb64));
  }

  private removeQueued(id: number) {
    if (this.sql.exec("DELETE FROM queue WHERE id = ?", id).rowsWritten > 0) {
      this.sql.exec("UPDATE qmeta SET n = n - 1 WHERE id = 1");
    }
  }

  /** Upsert of exported entries; one versionstamp per batch, all-or-nothing. */
  importBatch(entries: { k: ArrayBuffer; v: string }[]): number {
    if (!Array.isArray(entries) || entries.length > IMPORT_MAX) {
      throw new TypeError(`importBatch takes at most ${IMPORT_MAX} entries`);
    }
    for (const e of entries) {
      if (!(e?.k instanceof ArrayBuffer) || typeof e.v !== "string") throw new TypeError("Invalid import entry");
      if (e.k.byteLength === 0 || e.k.byteLength > MAX_WRITE_KEY_BYTES) throw new TypeError("Invalid import key size");
      const kb = new Uint8Array(e.k);
      if (compareBytes(encodeKey(decodeKey(kb)), kb) !== 0) throw new TypeError("Invalid import key encoding");
      if (valueSize(decodeValue(e.v)) > MAX_VALUE_BYTES) throw new TypeError("Invalid import value size");
    }
    const n = this.ctx.storage.transactionSync(() => {
      const vs = this.nextStamp();
      for (const e of entries) {
        this.sql.exec("INSERT OR REPLACE INTO kv(k, v, vs, expires) VALUES (?, ?, ?, NULL)", e.k, e.v, vs);
      }
      return entries.length;
    });
    this.notify(entries.map((e) => e.k));
    return n;
  }

  /** Limits for kv.watch; a subclass may lower them. */
  protected watchLimits = { perDatabase: MAX_WATCHERS, perKey: MAX_WATCHERS_PER_KEY };

  /** WebSocket upgrade for kv.watch; the client then sends one watch request (see docs/watch.md). */
  // deno-lint-ignore require-await -- DurableObject.fetch must return a Promise
  async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname !== "/watch" || req.headers.get("Upgrade") !== "websocket") {
      return new Response("Not found", { status: 404 });
    }
    const max = this.watchLimits.perDatabase;
    if (this.ctx.getWebSockets().length >= max) {
      return new Response(`Too many watchers (max ${max} per database)`, { status: 429 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, raw: false, vs: null } satisfies WatchState);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    const st = ws.deserializeAttachment() as WatchState;
    const req = st.vs === null ? parseWatch(msg) : null; // one request per socket
    if (!req) return ws.close(1008, "Invalid watch request");
    const perKey = this.watchLimits.perKey;
    const hex = req.keys.map(hexOf);
    for (const [i, k] of req.keys.entries()) {
      const dup = hex.filter((h) => h === hex[i]).length; // duplicate keys in one watch each take a row
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM watch WHERE k = ?", k).one().n + dup > perKey) {
        return ws.close(1008, `Too many watchers for one key (max ${perKey})`);
      }
    }
    this.ctx.storage.transactionSync(() => {
      req.keys.forEach((k, i) => this.sql.exec("INSERT INTO watch(ws, i, k) VALUES (?, ?, ?)", st.id, i, k));
    });
    st.raw = req.raw;
    st.vs = req.vs ?? req.keys.map(() => ""); // "" never matches, so the first request always gets an emit
    ws.serializeAttachment(st);
    this.send(ws, st, this.getMany(req.keys), false);
  }

  webSocketClose(ws: WebSocket) {
    this.unwatch(ws);
    try {
      ws.close();
    } catch { /* already closed */ }
  }

  webSocketError(ws: WebSocket) {
    this.unwatch(ws);
  }

  private unwatch(ws: WebSocket) {
    const st = ws.deserializeAttachment() as WatchState | null;
    if (st?.id) this.sql.exec("DELETE FROM watch WHERE ws = ?", st.id);
  }

  /** After a committed write: sends the current entries to every watcher of `keys` whose view changed. */
  private notify(keys: ArrayBuffer[]) {
    if (keys.length === 0 || this.ctx.getWebSockets().length === 0) return;
    try {
      this.notifyWatchers(keys);
    } catch (e) {
      // the write is already committed: a watcher problem must not turn it into an error
      console.error(`kvport: watch notify failed: ${e instanceof Error ? e.constructor.name : typeof e}`);
    }
  }

  private notifyWatchers(keys: ArrayBuffer[]) {
    const ids = new Set<string>();
    for (const k of keys) {
      for (const r of this.sql.exec<{ ws: string }>("SELECT ws FROM watch WHERE k = ?", k)) ids.add(r.ws);
    }
    // one read per distinct key, shared by all watchers (a hot key may have 1000)
    const now = Date.now();
    const cache = new Map<string, Row | null>();
    const read = (k: ArrayBuffer) => {
      const h = hexOf(k);
      if (!cache.has(h)) {
        const r = this.row(k, now);
        cache.set(h, r ? { v: r.v, vs: stamp(r.vs) } : null);
      }
      return cache.get(h)!;
    };
    for (const id of ids) {
      const ws = this.ctx.getWebSockets(id)[0];
      if (!ws) {
        this.sql.exec("DELETE FROM watch WHERE ws = ?", id);
        continue;
      }
      const st = ws.deserializeAttachment() as WatchState;
      const wk = this.sql.exec<{ k: ArrayBuffer }>("SELECT k FROM watch WHERE ws = ? ORDER BY i", id).toArray();
      this.send(ws, st, wk.map((r) => read(r.k)), st.raw);
    }
  }

  /** Sends `rows` unless their versionstamps equal the last ones sent (`force`: raw mode). */
  private send(ws: WebSocket, st: WatchState, rows: (Row | null)[], force: boolean) {
    const vs = rows.map((r) => r?.vs ?? null);
    if (!force && vs.every((v, i) => v === st.vs![i])) return;
    try {
      ws.send(JSON.stringify(rows));
    } catch {
      return; // closing; webSocketClose cleans up
    }
    st.vs = vs;
    ws.serializeAttachment(st);
  }

  /** SHA-256 over `base64(k) \t v \n` of live entries in key order (format fixed in docs/internals.md). */
  async digest(): Promise<{ count: number; sha256: string }> {
    const now = Date.now();
    const ds = new crypto.DigestStream("SHA-256");
    const w = ds.getWriter();
    const te = new TextEncoder();
    let count = 0;
    let after: ArrayBuffer | null = null;
    type R = { k: ArrayBuffer; v: string };
    for (;;) {
      const rows: R[] = this.sql
        .exec<R>(
          after === null
            ? `SELECT k, v FROM kv WHERE ${LIVE} ORDER BY k LIMIT 1000`
            : `SELECT k, v FROM kv WHERE ${LIVE} AND k > ? ORDER BY k LIMIT 1000`,
          ...(after === null ? [now] : [now, after]),
        )
        .toArray();
      if (rows.length === 0) break;
      let chunk = "";
      for (const r of rows) chunk += b64(new Uint8Array(r.k)) + "\t" + r.v + "\n";
      await w.write(te.encode(chunk));
      count += rows.length;
      after = rows[rows.length - 1].k;
    }
    await w.close();
    const hex = [...new Uint8Array(await ds.digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return { count, sha256: hex };
  }
}

const VS_RE = /^[0-9a-f]{20}$/;

/** Validates the client's watch request; null if malformed (the socket is then closed). */
function parseWatch(msg: string | ArrayBuffer): { keys: ArrayBuffer[]; raw: boolean; vs: (string | null)[] | null } | null {
  // 10 keys of 2 KB in base64 plus versionstamps stay under 32 KB; anything larger is not a watch request
  if (typeof msg !== "string" || msg.length > 65_536) return null;
  try {
    const m = JSON.parse(msg);
    if (!Array.isArray(m?.keys) || m.keys.length < 1 || m.keys.length > MAX_WATCH_KEYS) return null;
    const keys = m.keys.map((s: unknown) => {
      if (typeof s !== "string") throw 0;
      const k = unb64(s);
      if (k.byteLength + 1 > MAX_READ_KEY_BYTES) throw 0;
      decodeKey(new Uint8Array(k));
      return k;
    });
    let vs = null;
    if (m.vs != null) {
      if (!Array.isArray(m.vs) || m.vs.length !== keys.length) return null;
      if (!m.vs.every((v: unknown) => v === null || (typeof v === "string" && VS_RE.test(v)))) return null;
      vs = m.vs;
    }
    return { keys, raw: m.raw === true, vs };
  } catch {
    return null;
  }
}

const hexOf = (k: ArrayBuffer) => [...new Uint8Array(k)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
