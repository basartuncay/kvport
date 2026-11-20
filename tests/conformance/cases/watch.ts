// kv.watch, observable parts only (probed on Deno 2.9.8, see docs/watch.md). Every case reads the
// stream in order, so "no emit" is shown by the next value being the next real change.
import type { Case, Entry } from "../harness.ts";

type Reader = ReadableStreamDefaultReader<Entry[]>;

/** Next emitted array; fails instead of hanging when nothing comes within `ms`. */
async function next(r: Reader, ms = 3000): Promise<Entry[]> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error("watch: no emit")), ms)));
  try {
    const x = await Promise.race([r.read(), timeout]);
    if (x.done) throw new Error("watch: stream ended");
    return x.value;
  } finally {
    clearTimeout(t);
  }
}

const vs = (es: Entry[]) => es.map((e) => e.versionstamp);

async function watching(kv: Parameters<Case["fn"]>[0], keys: unknown[][], fn: (r: Reader) => Promise<void>, raw = false) {
  const r = kv.watch(keys as never, { raw }).getReader();
  try {
    await fn(r);
  } finally {
    await r.cancel();
  }
}

export const watch: Case[] = [
  {
    name: "watch: first emit is the current entries, equal to getMany",
    async fn(kv, assert) {
      await kv.set(["a"], { x: 1 });
      await watching(kv, [["a"], ["missing"]], async (r) => {
        const first = await next(r);
        assert.equal(first, await kv.getMany([["a"], ["missing"]]));
        assert.equal(first[1], { key: ["missing"], value: null, versionstamp: null });
      });
    },
  },
  {
    name: "watch: set emits the new entry with the commit's versionstamp",
    async fn(kv, assert) {
      await watching(kv, [["a"], ["b"]], async (r) => {
        await next(r);
        const res = await kv.set(["a"], "v1");
        const e = await next(r);
        assert.equal(e[0], { key: ["a"], value: "v1", versionstamp: res.versionstamp });
        assert.equal(e[1], { key: ["b"], value: null, versionstamp: null });
      });
    },
  },
  {
    name: "watch: unwatched writes, deleting a missing key and failed checks do not emit",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      await watching(kv, [["a"], ["gone"]], async (r) => {
        await next(r);
        await kv.set(["other"], 1);
        await kv.delete(["gone"]);
        await kv.atomic().check({ key: ["a"], versionstamp: null }).set(["a"], 99).commit();
        await kv.enqueue("msg", { delay: 60_000 });
        const res = await kv.set(["a"], 2);
        const e = await next(r);
        assert.equal(e[0].value, 2, "next emit is the real change");
        assert.equal(e[0].versionstamp, res.versionstamp);
      });
    },
  },
  {
    name: "watch: setting the same value emits (new versionstamp)",
    async fn(kv, assert) {
      const a = await kv.set(["a"], 1);
      await watching(kv, [["a"]], async (r) => {
        await next(r);
        const b = await kv.set(["a"], 1);
        const e = await next(r);
        assert.equal(e[0].versionstamp, b.versionstamp);
        assert.ok(b.versionstamp !== a.versionstamp);
      });
    },
  },
  {
    name: "watch: delete emits a null entry",
    async fn(kv, assert) {
      await kv.set(["a"], 1);
      await watching(kv, [["a"]], async (r) => {
        assert.equal((await next(r))[0].value, 1);
        await kv.delete(["a"]);
        assert.equal(await next(r), [{ key: ["a"], value: null, versionstamp: null }]);
      });
    },
  },
  {
    name: "watch: one atomic over two watched keys emits once, both with the same versionstamp",
    async fn(kv, assert) {
      await watching(kv, [["a"], ["b"]], async (r) => {
        await next(r);
        const res = await kv.atomic().set(["a"], 1).set(["b"], 2).commit();
        const e = await next(r);
        assert.equal(vs(e), [res.ok ? res.versionstamp : "", res.ok ? res.versionstamp : ""]);
        const c = await kv.set(["a"], 3);
        assert.equal((await next(r))[0].versionstamp, c.versionstamp, "no second emit for the atomic");
      });
    },
  },
  {
    name: "watch: sum emits a KvU64",
    async fn(kv, assert, ctx) {
      await watching(kv, [["n"]], async (r) => {
        await next(r);
        await kv.atomic().sum(["n"], 5n).commit();
        const e = await next(r);
        assert.ok(e[0].value instanceof ctx.KvU64);
        assert.equal(e[0].value.value, 5n);
      });
    },
  },
  {
    name: "watch: a slow reader ends on the latest entries",
    async fn(kv, assert) {
      await watching(kv, [["s"]], async (r) => {
        await next(r);
        for (let i = 0; i < 5; i++) await kv.set(["s"], i);
        const seen: number[] = [];
        while (seen.at(-1) !== 4 && seen.length < 5) seen.push((await next(r))[0].value);
        assert.equal(seen.at(-1), 4);
        assert.ok(seen.every((v, i) => i === 0 || v > seen[i - 1]), `in order: ${seen}`);
      });
    },
  },
  {
    name: "watch: raw emits for a delete of a missing watched key",
    async fn(kv, assert) {
      await watching(kv, [["a"]], async (r) => {
        await next(r);
        await kv.delete(["a"]);
        assert.equal(await next(r), [{ key: ["a"], value: null, versionstamp: null }]);
      }, true);
    },
  },
  {
    name: "watch: duplicate keys give duplicate entries",
    async fn(kv, assert) {
      await watching(kv, [["a"], ["a"]], async (r) => {
        await next(r);
        const res = await kv.set(["a"], 9);
        assert.equal(vs(await next(r)), [res.versionstamp, res.versionstamp]);
      });
    },
  },
  {
    name: "watch: 10 keys allowed, 11 throw synchronously, 0 keys end the stream",
    async fn(kv, assert) {
      const ten = Array.from({ length: 10 }, (_, i) => ["k", i]);
      await watching(kv, ten, async (r) => assert.equal((await next(r)).length, 10));
      let msg = "";
      try {
        kv.watch([...ten, ["k", 10]]);
      } catch (e) {
        msg = `${(e as Error).constructor.name}: ${(e as Error).message}`;
      }
      assert.equal(msg, "TypeError: Too many keys (max 10)");
      assert.equal((await kv.watch([]).getReader().read()).done, true);
    },
  },
  {
    name: "watch: invalid keys throw TypeError synchronously",
    // deno-lint-ignore require-await -- Case.fn must return a Promise
    async fn(kv, assert) {
      for (const keys of [[["x".repeat(3000)]], [[{}]]]) {
        let err: unknown;
        try {
          kv.watch(keys as never);
        } catch (e) {
          err = e;
        }
        assert.ok(err instanceof TypeError, `${JSON.stringify(keys).slice(0, 20)}: ${err}`);
      }
    },
  },
  {
    name: "watch: cancel ends the stream",
    async fn(kv, assert) {
      const r = kv.watch([["a"]]).getReader();
      await next(r);
      await r.cancel();
      assert.equal((await r.read()).done, true);
    },
  },
];
