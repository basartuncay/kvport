import type { Case } from "../harness.ts";
import { VS } from "./util.ts";

// Not covered: "entry is gone after expiry". Deno's local KV evicts lazily (a 100 ms entry was
// still readable 3 s later), so the oracle does not guarantee it within a short test.
export const expire: Case[] = [
  {
    name: "expire: entry with expireIn is readable before expiry",
    async fn(kv, assert) {
      const r = await kv.set(["e"], "v", { expireIn: 60_000 });
      assert.ok(VS.test(r.versionstamp));
      const g = await kv.get(["e"]);
      assert.equal(g.value, "v");
      assert.equal(g.versionstamp, r.versionstamp);
    },
  },
  {
    name: "expire: expiring entry shows up in list and getMany",
    async fn(kv, assert) {
      await kv.set(["x", 1], 1, { expireIn: 60_000 });
      const it = kv.list({ prefix: ["x"] });
      const out = [];
      for await (const e of it) out.push(e.key);
      assert.equal(out, [["x", 1]]);
      assert.equal((await kv.getMany([["x", 1]]))[0].value, 1);
    },
  },
  {
    name: "expire: atomic set with expireIn is readable before expiry",
    async fn(kv, assert) {
      await kv.atomic().set(["e"], 1, { expireIn: 60_000 }).commit();
      assert.equal((await kv.get(["e"])).value, 1);
    },
  },
  {
    name: "expire: overwrite without expireIn is still readable",
    async fn(kv, assert) {
      await kv.set(["e"], 1, { expireIn: 60_000 });
      await kv.set(["e"], 2);
      assert.equal((await kv.get(["e"])).value, 2);
    },
  },
  {
    name: "expire: negative expireIn rejects",
    async fn(kv, assert) {
      await assert.rejects(() => kv.set(["e"], 1, { expireIn: -1 }));
    },
  },
  {
    name: "expire: expireIn too large rejects with TypeError and writes nothing",
    async fn(kv, assert) {
      for (
        const run of [
          () => kv.set(["big"], 1, { expireIn: Number.MAX_SAFE_INTEGER }),
          () => kv.atomic().set(["big"], 1, { expireIn: 9e15 }).commit(),
        ]
      ) {
        let err: unknown;
        try {
          await run();
        } catch (e) {
          err = e;
        }
        assert.ok(err instanceof TypeError, "expected TypeError");
        assert.ok(/expireIn is too large/.test((err as Error).message), (err as Error).message);
      }
      assert.equal((await kv.get(["big"])).versionstamp, null);
    },
  },
];
