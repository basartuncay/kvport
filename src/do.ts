import { DurableObject } from "cloudflare:workers";
import { decodeKey, MAX_WRITE_KEY_BYTES } from "./codec/key.ts";
import { decodeValue, encodeValue, valueSize, MAX_VALUE_BYTES } from "./codec/value.ts";
import { isKvU64, KvU64 } from "./codec/kvu64.ts";

import type { Check, CommitResult, ListRow, Mutation, Row } from "./client.ts";

const SWEEP_BATCH = 1000;
const IMPORT_MAX = 500;
// workerd's setAlarm rejects dates after year 2189; later expiries get an early sweep that reschedules.
const ALARM_MAX = Date.UTC(2189, 0, 1);
const LIVE = "(expires IS NULL OR expires > ?)";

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

  async commit(checks: Check[], mutations: Mutation[]): Promise<CommitResult> {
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
        return { ok: true, versionstamp: stamp(vs) } as const;
      });
    } catch (e) {
      if (e instanceof CommitError) return { error: { name: e.kind, message: e.message } };
      throw e;
    }
    if (earliest !== undefined) await this.scheduleSweep(earliest);
    return res;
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
    const now = Date.now();
    this.sql.exec(
      "DELETE FROM kv WHERE k IN (SELECT k FROM kv WHERE expires <= ? LIMIT ?)",
      now,
      SWEEP_BATCH,
    );
    const next = this.sql.exec<{ e: number | null }>("SELECT MIN(expires) AS e FROM kv").one().e;
    if (next !== null) await this.ctx.storage.setAlarm(Math.min(Math.max(next, now), ALARM_MAX));
  }

  /** Upsert of exported entries; one versionstamp per batch, all-or-nothing. */
  importBatch(entries: { k: ArrayBuffer; v: string }[]): number {
    if (!Array.isArray(entries) || entries.length > IMPORT_MAX) {
      throw new TypeError(`importBatch takes at most ${IMPORT_MAX} entries`);
    }
    for (const e of entries) {
      if (!(e?.k instanceof ArrayBuffer) || typeof e.v !== "string") throw new TypeError("Invalid import entry");
      if (e.k.byteLength === 0 || e.k.byteLength > MAX_WRITE_KEY_BYTES) throw new TypeError("Invalid import key size");
      decodeKey(new Uint8Array(e.k));
      if (valueSize(decodeValue(e.v)) > MAX_VALUE_BYTES) throw new TypeError("Invalid import value size");
    }
    return this.ctx.storage.transactionSync(() => {
      const vs = this.nextStamp();
      for (const e of entries) {
        this.sql.exec("INSERT OR REPLACE INTO kv(k, v, vs, expires) VALUES (?, ?, ?, NULL)", e.k, e.v, vs);
      }
      return entries.length;
    });
  }

  /** SHA-256 over `base64(k) \t v \n` of live entries in key order (format fixed in docs/plans/quirks.md). */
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

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
