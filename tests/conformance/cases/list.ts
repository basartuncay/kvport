import type { Case, KvLike } from "../harness.ts";
import { collect, keys } from "./util.ts";

async function seed(kv: KvLike) {
  for (const k of [["a"], ["a", 1], ["a", 2], ["a", 3], ["a", 4], ["b"], ["b", 1]]) await kv.set(k, k.join("/"));
}

export const list: Case[] = [
  {
    name: "list: prefix excludes the exact prefix key",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"] }))), [["a", 1], ["a", 2], ["a", 3], ["a", 4]]);
    },
  },
  {
    name: "list: entries carry value and versionstamp",
    async fn(kv, assert) {
      const r = await kv.set(["p", 1], "v");
      const [e] = await collect(kv.list({ prefix: ["p"] }));
      assert.equal(e, { key: ["p", 1], value: "v", versionstamp: r.versionstamp });
    },
  },
  {
    name: "list: start is inclusive, end is exclusive",
    async fn(kv, assert) {
      await seed(kv);
      const r = await collect(kv.list({ start: ["a", 2], end: ["a", 4] }));
      assert.equal(keys(r), [["a", 2], ["a", 3]]);
    },
  },
  {
    name: "list: prefix + start",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"], start: ["a", 3] }))), [["a", 3], ["a", 4]]);
    },
  },
  {
    name: "list: prefix + end",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"], end: ["a", 3] }))), [["a", 1], ["a", 2]]);
    },
  },
  {
    name: "list: reverse order",
    async fn(kv, assert) {
      await seed(kv);
      const r = await collect(kv.list({ prefix: ["a"] }, { reverse: true }));
      assert.equal(keys(r), [["a", 4], ["a", 3], ["a", 2], ["a", 1]]);
    },
  },
  {
    name: "list: reverse with start/end",
    async fn(kv, assert) {
      await seed(kv);
      const r = await collect(kv.list({ start: ["a", 2], end: ["a", 4] }, { reverse: true }));
      assert.equal(keys(r), [["a", 3], ["a", 2]]);
    },
  },
  {
    name: "list: limit",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"] }, { limit: 2 }))), [["a", 1], ["a", 2]]);
    },
  },
  {
    name: "list: limit with reverse takes from the end",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"] }, { limit: 2, reverse: true }))), [["a", 4], ["a", 3]]);
    },
  },
  {
    name: "list: limit larger than result returns everything",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal((await collect(kv.list({ prefix: ["a"] }, { limit: 100 }))).length, 4);
    },
  },
  {
    name: "list: cursor resumes forward",
    async fn(kv, assert) {
      await seed(kv);
      const it = kv.list({ prefix: ["a"] }, { limit: 2 });
      assert.equal(keys(await collect(it)), [["a", 1], ["a", 2]]);
      const rest = await collect(kv.list({ prefix: ["a"] }, { cursor: it.cursor }));
      assert.equal(keys(rest), [["a", 3], ["a", 4]]);
    },
  },
  {
    name: "list: cursor resumes reverse",
    async fn(kv, assert) {
      await seed(kv);
      const it = kv.list({ prefix: ["a"] }, { limit: 2, reverse: true });
      assert.equal(keys(await collect(it)), [["a", 4], ["a", 3]]);
      const rest = await collect(kv.list({ prefix: ["a"] }, { reverse: true, cursor: it.cursor }));
      assert.equal(keys(rest), [["a", 2], ["a", 1]]);
    },
  },
  {
    name: "list: cursor is a string and walking pages by cursor sees every entry once",
    async fn(kv, assert) {
      await seed(kv);
      const seen: unknown[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const it = kv.list({ prefix: ["a"] }, { limit: 1, cursor });
        const page = await collect(it);
        if (page.length === 0) break;
        assert.equal(typeof it.cursor, "string");
        seen.push(...keys(page));
        cursor = it.cursor;
      }
      assert.equal(seen, [["a", 1], ["a", 2], ["a", 3], ["a", 4]]);
    },
  },
  {
    name: "list: cursor works with start/end selector",
    async fn(kv, assert) {
      await seed(kv);
      const sel = { start: ["a", 1], end: ["a", 4] };
      const it = kv.list(sel, { limit: 1 });
      await collect(it);
      assert.equal(keys(await collect(kv.list(sel, { cursor: it.cursor }))), [["a", 2], ["a", 3]]);
    },
  },
  {
    name: "list: invalid cursor rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({ prefix: ["a"] }, { cursor: "zzz" })));
    },
  },
  {
    name: "list: batchSize does not change results",
    async fn(kv, assert) {
      await seed(kv);
      const r = await collect(kv.list({ prefix: ["a"] }, { batchSize: 1 }));
      assert.equal(keys(r), [["a", 1], ["a", 2], ["a", 3], ["a", 4]]);
    },
  },
  {
    name: "list: batchSize with limit and reverse",
    async fn(kv, assert) {
      await seed(kv);
      const r = await collect(kv.list({ prefix: ["a"] }, { batchSize: 2, limit: 3, reverse: true }));
      assert.equal(keys(r), [["a", 4], ["a", 3], ["a", 2]]);
    },
  },
  {
    name: "list: batchSize above 1000 rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({ prefix: ["a"] }, { batchSize: 1001 })));
    },
  },
  {
    name: "list: empty store returns no entries",
    async fn(kv, assert) {
      assert.equal(await collect(kv.list({ prefix: ["a"] })), []);
    },
  },
  {
    name: "list: empty prefix result and empty cursor",
    async fn(kv, assert) {
      await seed(kv);
      const it = kv.list({ prefix: ["zzz"] });
      assert.equal(await collect(it), []);
      assert.equal(it.cursor, "");
    },
  },
  {
    name: "list: empty range (start == end) returns nothing",
    async fn(kv, assert) {
      await seed(kv);
      assert.equal(await collect(kv.list({ start: ["a", 2], end: ["a", 2] })), []);
    },
  },
  {
    name: "list: empty prefix [] lists everything in key order",
    async fn(kv, assert) {
      await seed(kv);
      const r = keys(await collect(kv.list({ prefix: [] })));
      assert.equal(r, [["a"], ["a", 1], ["a", 2], ["a", 3], ["a", 4], ["b"], ["b", 1]]);
    },
  },
  {
    name: "list: prefix does not match sibling that merely shares leading chars",
    async fn(kv, assert) {
      await kv.set(["ab", 1], 1);
      await kv.set(["a", 1], 2);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"] }))), [["a", 1]]);
    },
  },
  {
    name: "list: mixed key part types order bytes < string < bigint < number < false < true",
    async fn(kv, assert) {
      const parts: unknown[] = [true, false, 1.5, -1, 0, 1n, "s", new Uint8Array([1])];
      for (const p of parts) await kv.set(["m", p], 1);
      const r = (await collect(kv.list({ prefix: ["m"] }))).map((e) => e.key[1]);
      assert.equal(r, [new Uint8Array([1]), "s", 1n, -1, 0, 1.5, false, true]);
    },
  },
  {
    name: "list: strings order bytewise, numbers numerically",
    async fn(kv, assert) {
      for (const p of ["b", "a", "ab", "B", ""]) await kv.set(["s", p], 1);
      for (const p of [10, 2, -5, 0.5]) await kv.set(["n", p], 1);
      assert.equal((await collect(kv.list({ prefix: ["s"] }))).map((e) => e.key[1]), ["", "B", "a", "ab", "b"]);
      assert.equal((await collect(kv.list({ prefix: ["n"] }))).map((e) => e.key[1]), [-5, 0.5, 2, 10]);
    },
  },
  {
    name: "list: selector with prefix + start + end rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({ prefix: ["a"], start: ["a", 1], end: ["a", 2] })));
    },
  },
  {
    name: "list: selector without prefix or start+end rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({})));
    },
  },
  {
    name: "list: start greater than end rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({ start: ["b"], end: ["a"] })));
    },
  },
  {
    name: "list: start outside prefix rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({ prefix: ["a"], start: ["b"] })));
    },
  },
  {
    name: "list: non-positive limit rejects",
    async fn(kv, assert) {
      await assert.rejects(() => collect(kv.list({ prefix: ["a"] }, { limit: -1 })));
    },
  },
  {
    name: "list: deleted entries are not listed",
    async fn(kv, assert) {
      await seed(kv);
      await kv.delete(["a", 2]);
      assert.equal(keys(await collect(kv.list({ prefix: ["a"] }))), [["a", 1], ["a", 3], ["a", 4]]);
    },
  },
];
