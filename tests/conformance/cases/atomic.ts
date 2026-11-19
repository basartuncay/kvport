import type { Case } from "../harness.ts";
import { VS } from "./util.ts";

const MAX64 = 2n ** 64n - 1n;

export const atomic: Case[] = [
  {
    name: "atomic: commit with no operations succeeds",
    async fn(kv, assert) {
      const r = await kv.atomic().commit();
      assert.equal(r.ok, true);
    },
  },
  {
    name: "atomic: check with matching versionstamp succeeds and applies mutations",
    async fn(kv, assert) {
      const w = await kv.set(["k"], 1);
      const r = await kv.atomic().check({ key: ["k"], versionstamp: w.versionstamp }).set(["k"], 2).commit();
      assert.equal(r.ok, true);
      assert.equal((await kv.get(["k"])).value, 2);
    },
  },
  {
    name: "atomic: failed check returns {ok:false} and applies nothing",
    async fn(kv, assert) {
      const w = await kv.set(["k"], 1);
      await kv.set(["k"], 2);
      const r = await kv.atomic().check({ key: ["k"], versionstamp: w.versionstamp }).set(["other"], 1).commit();
      assert.equal(r, { ok: false });
      assert.equal((await kv.get(["other"])).value, null);
      assert.equal((await kv.get(["k"])).value, 2);
    },
  },
  {
    name: "atomic: check versionstamp null succeeds on missing key",
    async fn(kv, assert) {
      const r = await kv.atomic().check({ key: ["new"], versionstamp: null }).set(["new"], 1).commit();
      assert.equal(r.ok, true);
      assert.equal((await kv.get(["new"])).value, 1);
    },
  },
  {
    name: "atomic: check versionstamp null fails on present key",
    async fn(kv, assert) {
      await kv.set(["k"], 1);
      const r = await kv.atomic().check({ key: ["k"], versionstamp: null }).set(["k"], 2).commit();
      assert.equal(r, { ok: false });
      assert.equal((await kv.get(["k"])).value, 1);
    },
  },
  {
    name: "atomic: check with a versionstamp fails on missing key",
    async fn(kv, assert) {
      const r = await kv.atomic().check({ key: ["gone"], versionstamp: "00000000000000010000" }).commit();
      assert.equal(r, { ok: false });
    },
  },
  {
    name: "atomic: check after delete expects null",
    async fn(kv, assert) {
      await kv.set(["k"], 1);
      await kv.delete(["k"]);
      const r = await kv.atomic().check({ key: ["k"], versionstamp: null }).set(["k"], 5).commit();
      assert.equal(r.ok, true);
    },
  },
  {
    name: "atomic: multiple checks all must pass",
    async fn(kv, assert) {
      const a = await kv.set(["a"], 1);
      await kv.set(["b"], 1);
      const r = await kv.atomic()
        .check({ key: ["a"], versionstamp: a.versionstamp }, { key: ["b"], versionstamp: null })
        .set(["c"], 1)
        .commit();
      assert.equal(r, { ok: false });
      assert.equal((await kv.get(["c"])).value, null);
    },
  },
  {
    name: "atomic: multiple mutations apply together",
    async fn(kv, assert) {
      await kv.set(["del"], 1);
      const r = await kv.atomic().set(["a"], 1).set(["b"], 2).delete(["del"]).commit();
      assert.equal(r.ok, true);
      assert.equal((await kv.getMany([["a"], ["b"], ["del"]])).map((e) => e.value), [1, 2, null]);
    },
  },
  {
    name: "atomic: set then delete same key applies in order (deleted)",
    async fn(kv, assert) {
      await kv.atomic().set(["k"], 1).delete(["k"]).commit();
      assert.equal((await kv.get(["k"])).value, null);
    },
  },
  {
    name: "atomic: delete then set same key applies in order (set)",
    async fn(kv, assert) {
      await kv.atomic().delete(["k"]).set(["k"], 1).commit();
      assert.equal((await kv.get(["k"])).value, 1);
    },
  },
  {
    name: "atomic: set twice same key last wins",
    async fn(kv, assert) {
      await kv.atomic().set(["k"], 1).set(["k"], 2).commit();
      assert.equal((await kv.get(["k"])).value, 2);
    },
  },
  {
    name: "atomic: commit versionstamp equals versionstamp of all written entries",
    async fn(kv, assert) {
      const r = await kv.atomic().set(["a"], 1).set(["b"], 2).commit();
      assert.ok(r.ok && VS.test(r.versionstamp));
      if (!r.ok) return;
      assert.equal((await kv.get(["a"])).versionstamp, r.versionstamp);
      assert.equal((await kv.get(["b"])).versionstamp, r.versionstamp);
    },
  },
  {
    name: "atomic: sum on missing key creates KvU64",
    async fn(kv, assert, { KvU64 }) {
      await kv.atomic().sum(["c"], 5n).commit();
      const v = (await kv.get(["c"])).value;
      assert.ok(v instanceof KvU64, "value should be KvU64");
      assert.equal(v.value, 5n);
    },
  },
  {
    name: "atomic: sum adds to existing KvU64",
    async fn(kv, assert, { KvU64 }) {
      await kv.set(["c"], new KvU64(10n));
      await kv.atomic().sum(["c"], 5n).sum(["c"], 1n).commit();
      assert.equal((await kv.get(["c"])).value.value, 16n);
    },
  },
  {
    name: "atomic: sum wraps around on overflow (u64)",
    async fn(kv, assert, { KvU64 }) {
      await kv.set(["c"], new KvU64(MAX64));
      await kv.atomic().sum(["c"], 2n).commit();
      assert.equal((await kv.get(["c"])).value.value, 1n);
    },
  },
  {
    name: "atomic: sum with existing non-KvU64 value rejects",
    async fn(kv, assert) {
      await kv.set(["c"], 1);
      await assert.rejects(() => kv.atomic().sum(["c"], 1n).commit());
    },
  },
  {
    name: "atomic: sum with negative operand rejects",
    async fn(kv, assert) {
      await assert.rejects(async () => {
        await kv.atomic().sum(["c"], -1n).commit();
      });
    },
  },
  {
    name: "atomic: min on missing key stores the operand",
    async fn(kv, assert) {
      await kv.atomic().min(["c"], 3n).commit();
      assert.equal((await kv.get(["c"])).value.value, 3n);
    },
  },
  {
    name: "atomic: min keeps the smaller value",
    async fn(kv, assert, { KvU64 }) {
      await kv.set(["c"], new KvU64(5n));
      await kv.atomic().min(["c"], 3n).commit();
      assert.equal((await kv.get(["c"])).value.value, 3n);
      await kv.atomic().min(["c"], 9n).commit();
      assert.equal((await kv.get(["c"])).value.value, 3n);
    },
  },
  {
    name: "atomic: max on missing key stores the operand",
    async fn(kv, assert) {
      await kv.atomic().max(["c"], 3n).commit();
      assert.equal((await kv.get(["c"])).value.value, 3n);
    },
  },
  {
    name: "atomic: max keeps the larger value",
    async fn(kv, assert, { KvU64 }) {
      await kv.set(["c"], new KvU64(5n));
      await kv.atomic().max(["c"], 9n).commit();
      assert.equal((await kv.get(["c"])).value.value, 9n);
      await kv.atomic().max(["c"], 2n).commit();
      assert.equal((await kv.get(["c"])).value.value, 9n);
    },
  },
  {
    name: "atomic: min/max with existing non-KvU64 value rejects",
    async fn(kv, assert) {
      await kv.set(["c"], "x");
      await assert.rejects(() => kv.atomic().min(["c"], 1n).commit());
      await assert.rejects(() => kv.atomic().max(["c"], 1n).commit());
    },
  },
  {
    name: "atomic: sum bumps versionstamp",
    async fn(kv, assert) {
      await kv.atomic().sum(["c"], 1n).commit();
      const v1 = (await kv.get(["c"])).versionstamp!;
      await kv.atomic().sum(["c"], 1n).commit();
      assert.ok((await kv.get(["c"])).versionstamp! > v1);
    },
  },
  {
    name: "atomic: 1000 mutations (oracle max) commit",
    async fn(kv, assert) {
      const a = kv.atomic();
      for (let i = 0; i < 1000; i++) a.set(["m", i], i);
      assert.equal((await a.commit()).ok, true);
      assert.equal((await kv.get(["m", 999])).value, 999);
    },
  },
  {
    name: "atomic: 1001 mutations exceeds the max and rejects",
    async fn(kv, assert) {
      const a = kv.atomic();
      for (let i = 0; i < 1001; i++) a.set(["m", i], i);
      await assert.rejects(() => a.commit());
    },
  },
  {
    name: "atomic: 101 checks exceeds the max of 100 and rejects",
    async fn(kv, assert) {
      const a = kv.atomic();
      for (let i = 0; i < 101; i++) a.check({ key: ["c", i], versionstamp: null });
      await assert.rejects(() => a.commit());
    },
  },
  {
    name: "atomic: rejected commit (bad value) applies nothing",
    async fn(kv, assert) {
      await assert.rejects(() => kv.atomic().set(["a"], 1).set(["b"], () => 1).commit());
      assert.equal((await kv.get(["a"])).value, null);
    },
  },
];
