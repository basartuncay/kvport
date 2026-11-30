import type { Case } from "../harness.ts";

export const limits: Case[] = [
  {
    name: "limits: key of 2048 bytes is accepted",
    async fn(kv, assert) {
      // one string part costs len + 2 bytes (type tag + terminator) in the encoded key
      const k = ["a".repeat(2046)];
      assert.equal((await kv.set(k, 1)).ok, true);
      assert.equal((await kv.get(k)).value, 1);
    },
  },
  {
    name: "limits: key over 2048 bytes rejects with TypeError",
    async fn(kv, assert) {
      try {
        await kv.set(["a".repeat(2049)], 1);
      } catch (e) {
        assert.equal((e as Error).constructor.name, "TypeError");
        return;
      }
      assert.ok(false, "expected rejection");
    },
  },
  {
    name: "limits: value of 65536 bytes is accepted",
    async fn(kv, assert) {
      assert.equal((await kv.set(["v"], new Uint8Array(65536))).ok, true);
      assert.equal((await kv.get(["v"])).value.length, 65536);
    },
  },
  {
    name: "limits: value over 65536 bytes rejects with TypeError",
    async fn(kv, assert) {
      try {
        await kv.set(["v"], new Uint8Array(65537));
      } catch (e) {
        assert.equal((e as Error).constructor.name, "TypeError");
        return;
      }
      assert.ok(false, "expected rejection");
    },
  },
  {
    name: "limits: oversized key in get rejects",
    async fn(kv, assert) {
      await assert.rejects(() => kv.get(["a".repeat(3000)]));
    },
  },
  {
    name: "limits: uncloneable value (function) rejects",
    async fn(kv, assert) {
      await assert.rejects(() => kv.set(["f"], () => 1));
    },
  },
  {
    name: "limits: symbol value rejects",
    async fn(kv, assert) {
      await assert.rejects(() => kv.set(["f"], Symbol("x")));
    },
  },
];
