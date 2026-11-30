import type { Case } from "../harness.ts";
import { collect, VS } from "./util.ts";

export const crud: Case[] = [
  {
    name: "crud: get missing returns null value and versionstamp",
    async fn(kv, assert) {
      assert.equal(await kv.get(["nope"]), { key: ["nope"], value: null, versionstamp: null });
    },
  },
  {
    name: "crud: set returns ok and a 20-hex versionstamp",
    async fn(kv, assert) {
      const r = await kv.set(["a"], 1);
      assert.equal(r.ok, true);
      assert.ok(VS.test(r.versionstamp), `bad versionstamp ${r.versionstamp}`);
    },
  },
  {
    name: "crud: set then get round-trips and versionstamp matches",
    async fn(kv, assert) {
      const r = await kv.set(["a", "b"], "hello");
      const g = await kv.get(["a", "b"]);
      assert.equal(g, { key: ["a", "b"], value: "hello", versionstamp: r.versionstamp });
    },
  },
  {
    name: "crud: a leading U+FEFF in a string key part is kept by get and list",
    async fn(kv, assert) {
      await kv.set(["\ufeffa"], 1);
      assert.equal((await kv.get(["\ufeffa"])).key, ["\ufeffa"]);
      assert.equal((await collect(kv.list({ prefix: [] }))).map((e) => e.key), [["\ufeffa"]]);
    },
  },
  {
    name: "crud: overwrite replaces value and bumps versionstamp",
    async fn(kv, assert) {
      const r1 = await kv.set(["k"], 1);
      const r2 = await kv.set(["k"], 2);
      assert.ok(r2.versionstamp > r1.versionstamp, "versionstamp must increase");
      const g = await kv.get(["k"]);
      assert.equal(g.value, 2);
      assert.equal(g.versionstamp, r2.versionstamp);
    },
  },
  {
    name: "crud: delete removes the entry",
    async fn(kv, assert) {
      await kv.set(["k"], 1);
      await kv.delete(["k"]);
      assert.equal(await kv.get(["k"]), { key: ["k"], value: null, versionstamp: null });
    },
  },
  {
    name: "crud: delete missing key is ok",
    async fn(kv, assert) {
      await kv.delete(["never"]);
      assert.equal((await kv.get(["never"])).value, null);
    },
  },
  {
    name: "crud: keys are distinct by exact tuple (prefix is not equal)",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      await kv.set(["a", 1], 2);
      assert.equal((await kv.get(["a"])).value, 1);
      assert.equal((await kv.get(["a", 1])).value, 2);
      assert.equal((await kv.get(["a", "1"])).value, null);
    },
  },
  {
    name: "crud: set after delete works",
    async fn(kv, assert) {
      await kv.set(["k"], 1);
      await kv.delete(["k"]);
      await kv.set(["k"], 3);
      assert.equal((await kv.get(["k"])).value, 3);
    },
  },
  {
    name: "crud: empty key is rejected",
    async fn(kv, assert) {
      await assert.rejects(() => kv.set([], 1));
    },
  },
  {
    name: "crud: unsupported key part type is rejected",
    async fn(kv, assert) {
      await assert.rejects(() => kv.set([{}], 1));
    },
  },
];
