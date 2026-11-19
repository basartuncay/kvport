import type { Case } from "../harness.ts";

const many = (n: number) => Array.from({ length: n }, (_, i) => ["g", i]);

export const getmany: Case[] = [
  {
    name: "getMany: empty input returns empty array",
    async fn(kv, assert) {
      assert.equal(await kv.getMany([]), []);
    },
  },
  {
    name: "getMany: order of keys is preserved",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      await kv.set(["b"], 2);
      await kv.set(["c"], 3);
      const r = await kv.getMany([["c"], ["a"], ["b"]]);
      assert.equal(r.map((e) => e.value), [3, 1, 2]);
      assert.equal(r.map((e) => e.key), [["c"], ["a"], ["b"]]);
    },
  },
  {
    name: "getMany: missing entries have null value and versionstamp in place",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      const r = await kv.getMany([["x"], ["a"], ["y"]]);
      assert.equal(r[0], { key: ["x"], value: null, versionstamp: null });
      assert.equal(r[1].value, 1);
      assert.equal(r[2], { key: ["y"], value: null, versionstamp: null });
    },
  },
  {
    name: "getMany: duplicate keys return duplicate entries",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      const r = await kv.getMany([["a"], ["a"]]);
      assert.equal(r.length, 2);
      assert.equal(r[0], r[1]);
    },
  },
  {
    name: "getMany: versionstamps match get",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      await kv.set(["b"], 2);
      const r = await kv.getMany([["a"], ["b"]]);
      assert.equal(r[0], await kv.get(["a"]));
      assert.equal(r[1], await kv.get(["b"]));
    },
  },
  {
    name: "getMany: 10 keys (oracle max) succeeds",
    async fn(kv, assert) {
      assert.equal((await kv.getMany(many(10))).length, 10);
    },
  },
  {
    name: "getMany: 11 keys exceeds the max of 10 and rejects",
    async fn(kv, assert) {
      await assert.rejects(() => kv.getMany(many(11)));
    },
  },
];
