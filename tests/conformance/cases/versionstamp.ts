import type { Case } from "../harness.ts";
import { VS } from "./util.ts";

export const versionstamp: Case[] = [
  {
    name: "versionstamp: strictly increasing across sets, deletes and atomics",
    async fn(kv, assert) {
      const seen: string[] = [];
      seen.push((await kv.set(["a"], 1)).versionstamp);
      seen.push((await kv.set(["b"], 1)).versionstamp);
      await kv.delete(["a"]);
      const c = await kv.atomic().set(["c"], 1).commit();
      if (c.ok) seen.push(c.versionstamp);
      seen.push((await kv.set(["a"], 2)).versionstamp);
      for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1], `${seen[i]} <= ${seen[i - 1]}`);
      for (const s of seen) assert.ok(VS.test(s), `bad shape ${s}`);
    },
  },
  {
    name: "versionstamp: failed atomic does not break monotonicity",
    async fn(kv, assert) {
      const a = await kv.set(["a"], 1);
      await kv.atomic().check({ key: ["a"], versionstamp: null }).set(["x"], 1).commit();
      const b = await kv.set(["b"], 1);
      assert.ok(b.versionstamp > a.versionstamp);
    },
  },
  {
    name: "versionstamp: one atomic commit gives all its keys the same versionstamp",
    async fn(kv, assert) {
      await kv.atomic().set(["a"], 1).set(["b"], 2).set(["c"], 3).sum(["d"], 1n).commit();
      const vs = (await kv.getMany([["a"], ["b"], ["c"], ["d"]])).map((e) => e.versionstamp);
      assert.ok(vs.every((v) => v === vs[0]), "all same");
      assert.ok(VS.test(vs[0]!));
    },
  },
  {
    name: "versionstamp: separate commits give different versionstamps",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      await kv.set(["b"], 1);
      assert.ok((await kv.get(["a"])).versionstamp !== (await kv.get(["b"])).versionstamp);
    },
  },
  {
    name: "versionstamp: untouched entry keeps its versionstamp",
    async fn(kv, assert) {
      const a = await kv.set(["a"], 1);
      await kv.set(["b"], 1);
      assert.equal((await kv.get(["a"])).versionstamp, a.versionstamp);
    },
  },
];
