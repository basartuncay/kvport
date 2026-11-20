// Test entry for vitest-pool-workers: the library worker plus a KvPortDO subclass with a queue handler.
import { KvPortDO } from "../src/do.ts";
import type { KvPort } from "../src/client.ts";
export { KvPortDO };
export { default } from "../src/index.ts";

/**
 * Handler driven by the message: `{ id, fail: n, sleep: ms }` waits `ms`, then throws on the first n attempts. Every attempt is
 * recorded under ["attempts", id]; a success writes ["done", id] = value.
 */
export class QueueTestDO extends KvPortDO {
  override async onQueue(value: unknown, kv: KvPort) {
    const m = value as { id?: string; fail?: number; secret?: string; sleep?: number };
    if (typeof m?.id !== "string") {
      await kv.set(["done", "raw", crypto.randomUUID()], value);
      return;
    }
    const n = ((await kv.get<number>(["attempts", m.id])).value ?? 0) + 1;
    await kv.set(["attempts", m.id], n);
    if (m.sleep) await new Promise((r) => setTimeout(r, m.sleep));
    if (n <= (m.fail ?? 0)) throw new Error(`fail ${m.secret ?? ""}`);
    await kv.set(["done", m.id], value);
  }
}

/** kv.watch limits lowered so tests can reach them. */
export class WatchTestDO extends KvPortDO {
  protected override watchLimits = { perDatabase: 3, perKey: 2 };
}
