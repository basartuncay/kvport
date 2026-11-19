import { DurableObject } from "cloudflare:workers";

export class KvPortDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS kv(k BLOB PRIMARY KEY, v TEXT, vs INTEGER, expires INTEGER)",
    );
  }

  get(k: ArrayBuffer): { v: string; vs: number } | null {
    const row = this.ctx.storage.sql
      .exec("SELECT v, vs FROM kv WHERE k = ?", k)
      .toArray()[0];
    return row ? { v: row.v as string, vs: row.vs as number } : null;
  }

  set(k: ArrayBuffer, v: string): number {
    const vs = this.ctx.storage.sql
      .exec("SELECT COALESCE(MAX(vs), 0) + 1 AS n FROM kv")
      .one().n as number;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv(k, v, vs, expires) VALUES(?, ?, ?, NULL)",
      k,
      v,
      vs,
    );
    return vs;
  }
}
