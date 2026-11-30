// DEMO ONLY: add authentication and rate limiting before deploying. GET / is unauthenticated and writes to the database
// and enqueues a message on every request.
import { type KvPort, openKv } from "../../src/client.ts";
import { handleAdmin } from "../../src/admin.ts";
import { cron, KvPortDO as Base } from "../../src/index.ts";

// Deno.cron, moved: same name, schedule, options and handler as before. The trigger string goes into wrangler.jsonc;
// `kvport cron extract examples/worker/index.ts` prints it. Each run bumps ["ticks"].
cron.register("tick", { minute: { every: 5 } }, { backoffSchedule: [1000] }, async ({ kv }) => {
  await kv.atomic().sum(["ticks"], 1n).commit();
});

// Queue handler (Deno: kv.listenQueue). Each delivered message bumps ["delivered"].
export class KvPortDO extends Base {
  override async onQueue(_value: unknown, kv: KvPort) {
    await kv.atomic().sum(["delivered"], 1n).commit();
  }
}

interface Env {
  KVPORT: DurableObjectNamespace;
  KVPORT_ADMIN_TOKEN?: string; // set only during migration; delete afterwards
}

// GET /  -> increments and returns a counter using check + sum (retries on conflict), and enqueues
// a message that onQueue counts under ["delivered"].
export default {
  scheduled: cron.dispatch,
  async fetch(req: Request, env: Env): Promise<Response> {
    // /__kvport/import and /__kvport/digest; returns 404 unless the secret is set
    const admin = await handleAdmin(req, env);
    if (admin) return admin;
    const kv = openKv(env.KVPORT);
    const key = ["counter"];
    for (let i = 0; i < 5; i++) {
      const cur = await kv.get(key);
      const res = await kv.atomic().check(cur).sum(key, 1n).commit();
      if (res.ok) {
        await kv.enqueue({ at: Date.now() });
        const total = (await kv.get<{ value: bigint }>(key)).value;
        return Response.json({ counter: String(total?.value) });
      }
    }
    return new Response("conflict", { status: 409 });
  },
};
