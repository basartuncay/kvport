import type { Case } from "../harness.ts";
import { VS } from "./util.ts";

// Enqueue-side behaviour only: delivery needs a listener (Deno) or an alarm (kvport), so it is
// tested per target in tests/queue.test.ts. Messages and limits probed on Deno 2.9.8.
const DAY = 24 * 60 * 60 * 1000;

async function typeError(run: () => unknown, re: RegExp): Promise<string> {
  try {
    await run();
  } catch (e) {
    if (!(e instanceof TypeError)) return `expected TypeError, got ${(e as Error)?.constructor?.name}`;
    return re.test(e.message) ? "" : `message: ${e.message}`;
  }
  return "expected a rejection";
}

export const queue: Case[] = [
  {
    name: "queue: enqueue returns ok and a versionstamp newer than the last write",
    async fn(kv, assert) {
      const a = await kv.set(["k"], 1);
      const r = await kv.enqueue({ hello: "world" });
      assert.equal(r.ok, true);
      assert.ok(VS.test(r.versionstamp), r.versionstamp);
      assert.ok(r.versionstamp > a.versionstamp, "versionstamp increases");
    },
  },
  {
    name: "queue: delay limits (0, fraction and 30 days ok; negative, NaN, over 30 days TypeError)",
    async fn(kv, assert) {
      for (const delay of [0, 1.5, 30 * DAY]) assert.equal((await kv.enqueue("x", { delay })).ok, true);
      assert.equal(await typeError(() => kv.enqueue("x", { delay: -1 }), /^Delay must be >= 0: received -1$/), "");
      assert.equal(await typeError(() => kv.enqueue("x", { delay: NaN }), /^Delay cannot be NaN$/), "");
      assert.equal(
        await typeError(() => kv.enqueue("x", { delay: 30 * DAY + 1 }), /^Delay cannot be greater than 30 days: received 2592000001$/),
        "",
      );
      assert.equal(await typeError(() => kv.enqueue("x", { delay: "5" as never }), /./), "");
    },
  },
  {
    name: "queue: backoffSchedule limits (max 5 intervals, each 0..3600000 ms)",
    async fn(kv, assert) {
      for (const backoffSchedule of [[], [0], [1, 2, 3, 4, 5], [3600000], [1.5]]) {
        assert.equal((await kv.enqueue("x", { backoffSchedule })).ok, true, JSON.stringify(backoffSchedule));
      }
      assert.equal(
        await typeError(
          () => kv.enqueue("x", { backoffSchedule: [1, 2, 3, 4, 5, 6] }),
          /^Invalid backoffSchedule, max 5 intervals allowed$/,
        ),
        "",
      );
      for (const bad of [[-1], [3600001], [1, NaN]]) {
        assert.equal(
          await typeError(() => kv.enqueue("x", { backoffSchedule: bad }), /^Invalid backoffSchedule, interval at index \d is invalid$/),
          "",
          JSON.stringify(bad),
        );
      }
    },
  },
  {
    name: "queue: atomic().enqueue validates synchronously; kv.enqueue rejects",
    async fn(kv, assert) {
      let sync = "";
      try {
        kv.atomic().enqueue("x", { delay: -1 });
      } catch (e) {
        sync = (e as Error).message;
      }
      assert.equal(sync, "Delay must be >= 0: received -1");
      let clone = "";
      try {
        kv.atomic().enqueue(() => 1);
      } catch (e) {
        clone = (e as Error).constructor.name;
      }
      assert.equal(clone, "TypeError");
      const p = kv.enqueue("x", { backoffSchedule: [-1] });
      assert.ok(p instanceof Promise, "kv.enqueue returns a promise");
      await assert.rejects(() => p);
    },
  },
  {
    name: "queue: payload limit is the V8-serialised size (65536), stricter than set for Uint8Array",
    async fn(kv, assert) {
      assert.equal((await kv.enqueue("a".repeat(65530))).ok, true);
      assert.equal(await typeError(() => kv.enqueue("a".repeat(65531)), /^enqueue payload too large \(max 65536 bytes\)$/), "");
      assert.equal((await kv.enqueue(new Uint8Array(65523))).ok, true);
      assert.equal(await typeError(() => kv.enqueue(new Uint8Array(65524)), /^enqueue payload too large/), "");
      assert.equal((await kv.set(["u8"], new Uint8Array(65536))).ok, true);
      // too large is detected at commit, not at atomic().enqueue
      const op = kv.atomic().enqueue("a".repeat(70000));
      assert.equal(await typeError(() => op.commit(), /^enqueue payload too large/), "");
    },
  },
  {
    name: "queue: any cloneable value can be enqueued",
    async fn(kv, assert, ctx) {
      for (const v of [undefined, null, 1n, new Map([[1, 2]]), new Set([1]), new Date(0), [1, [2]], new ctx.KvU64(7n)]) {
        assert.equal((await kv.enqueue(v)).ok, true);
      }
    },
  },
  {
    name: "queue: enqueues count towards the 1000 mutations per atomic",
    async fn(kv, assert) {
      const a = kv.atomic();
      for (let i = 0; i < 1000; i++) a.enqueue(i);
      assert.equal((await a.commit()).ok, true);
      const b = kv.atomic();
      for (let i = 0; i < 1001; i++) b.enqueue(i);
      assert.equal(await typeError(() => b.commit(), /^Too many mutations \(max 1000\)$/), "");
      const c = kv.atomic();
      for (let i = 0; i < 999; i++) c.set(["s", i], i);
      c.enqueue("last");
      assert.equal((await c.commit()).ok, true);
      const d = kv.atomic();
      for (let i = 0; i < 1000; i++) d.set(["t", i], i);
      d.enqueue("one too many");
      assert.equal(await typeError(() => d.commit(), /^Too many mutations \(max 1000\)$/), "");
      assert.equal((await kv.get(["t", 0])).versionstamp, null, "nothing written");
    },
  },
  {
    name: "queue: enqueue payloads count towards the total mutation size",
    async fn(kv, assert) {
      const big = "a".repeat(65000);
      const ok = kv.atomic();
      for (let i = 0; i < 12; i++) ok.enqueue(big);
      assert.equal((await ok.commit()).ok, true);
      const over = kv.atomic().set(["marker"], 1);
      for (let i = 0; i < 13; i++) over.enqueue(big);
      assert.equal(await typeError(() => over.commit(), /^Total mutation size too large \(max 819200 bytes\)$/), "");
      assert.equal((await kv.get(["marker"])).versionstamp, null);
    },
  },
  {
    name: "queue: atomic enqueue commits with the other mutations, or not at all on a failed check",
    async fn(kv, assert) {
      const r = await kv.atomic().check({ key: ["n"], versionstamp: null }).set(["n"], 1).enqueue({ n: 1 }).commit();
      assert.equal(r.ok, true);
      const g = await kv.get(["n"]);
      assert.equal(g.versionstamp, (r as { versionstamp: string }).versionstamp);
      const again = await kv.atomic().check({ key: ["n"], versionstamp: null }).set(["n"], 2).enqueue({ n: 2 }).commit();
      assert.equal(again.ok, false);
      assert.equal((await kv.get(["n"])).value, 1);
    },
  },
  {
    name: "queue: keysIfUndelivered with valid keys is accepted",
    async fn(kv, assert) {
      assert.equal((await kv.enqueue("x", { keysIfUndelivered: [["dead", 1]] })).ok, true);
      const keys = Array.from({ length: 100 }, (_, i) => ["dead", i]);
      assert.equal((await kv.enqueue("x", { keysIfUndelivered: keys, backoffSchedule: [1000] })).ok, true);
      assert.equal((await kv.get(["dead", 1])).versionstamp, null, "nothing written at enqueue time");
    },
  },
];
