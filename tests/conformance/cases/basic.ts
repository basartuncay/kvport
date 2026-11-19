import type { Case } from "../harness.ts";

export const basic: Case = {
  name: "set then get returns value and versionstamp",
  async fn(kv, assert) {
    const key = ["a", 1];
    const res = await kv.set(key, { x: 1 });
    assert.ok(res.ok);
    const got = await kv.get(key);
    assert.equal(got.key, key);
    assert.equal(got.value, { x: 1 });
    assert.equal(got.versionstamp, res.versionstamp);
    assert.equal((await kv.get(["missing"])).value, null);
  },
};
