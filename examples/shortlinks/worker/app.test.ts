// npx vitest run --config examples/shortlinks/worker/vitest.config.ts
// The cases of ../spec.ts against the migrated app: kvport in workerd, queue delivery by the real DO alarm,
// watch over the WebSocket, and the cron job through cron.dispatch with the trigger from wrangler.jsonc.
import { env } from "cloudflare:test";
import { it } from "vitest";
import { cron, openKv } from "../../../src/index.ts";
import { cases } from "../spec.ts";
import worker from "./index.ts";

const kv = () => openKv(env.KVPORT);
const count = async (it: AsyncIterable<unknown>) => {
  let n = 0;
  for await (const _ of it) n++;
  return n;
};

for (const c of cases) {
  it(c.name, async () => {
    await c.fn({
      fetch: (req) => worker.fetch(req, env),
      get: (key) => kv().get(key),
      count: (prefix) => count(kv().list({ prefix })),
      runCleanup: async () => {
        const res = await cron.dispatch({ cron: "0 3 * * *" }, env);
        if (res.cleanup !== "ok") throw new Error(`cleanup: ${JSON.stringify(res)}`);
      },
    });
  });
}
