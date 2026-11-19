import { assert } from "./conformance/harness.ts";
import { cases } from "./conformance/cases/index.ts";

for (const c of cases) {
  Deno.test(c.name, async () => {
    const kv = await Deno.openKv(":memory:");
    try {
      await c.fn(kv as never, assert, { KvU64: Deno.KvU64 });
    } finally {
      kv.close();
    }
  });
}
