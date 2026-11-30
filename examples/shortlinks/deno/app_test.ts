// deno test -A --unstable-kv examples/shortlinks/deno/
import { cases } from "../spec.ts";
import { cleanup, handler, onVisit } from "./app.ts";

const count = async (it: AsyncIterable<unknown>) => {
  let n = 0;
  for await (const _ of it) n++;
  return n;
};

for (const c of cases) {
  Deno.test(c.name, async () => {
    const kv = await Deno.openKv(":memory:");
    const listening = kv.listenQueue((msg) => onVisit(kv, msg));
    try {
      await c.fn({
        fetch: handler(kv),
        get: (key) => kv.get(key),
        count: (prefix) => count(kv.list({ prefix })),
        runCleanup: async () => void await cleanup(kv),
      });
    } finally {
      kv.close();
      await listening;
    }
  });
}
