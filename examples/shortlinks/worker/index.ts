// DEMO ONLY: add authentication and rate limiting before deploying. POST /api/links is public and unauthenticated, and
// GET /api/links/:slug returns the collected referers.
// Cloudflare Worker entry point (was ../deno/main.ts). app.ts is the Deno app with Deno.Kv -> KvPort.
import { handleAdmin } from "../../../src/admin.ts";
import { cron, type KvPort, KvPortDO as Base, openKv } from "../../../src/index.ts";
import { cleanup, handler, onVisit } from "./app.ts";

// was: Deno.cron(...). Same arguments; the trigger "0 3 * * *" is in wrangler.jsonc (from `kvport cron extract`).
cron.register("cleanup", { hour: { exact: 3 } }, { backoffSchedule: [60_000] }, async ({ kv }) => {
  const removed = await cleanup(kv);
  console.log(`cleanup: removed ${removed.length} links`);
});

// was: kv.listenQueue((msg) => onVisit(kv, msg)). Delivered by the Durable Object's alarm.
export class KvPortDO extends Base {
  override async onQueue(msg: unknown, kv: KvPort) {
    await onVisit(kv, msg);
  }
}

interface Env {
  KVPORT: DurableObjectNamespace;
  KVPORT_ADMIN_TOKEN?: string; // only during the migration (kvport import/verify); delete afterwards
}

export default {
  scheduled: cron.dispatch, // was: Deno.cron's own scheduler
  async fetch(req: Request, env: Env): Promise<Response> {
    return (await handleAdmin(req, env)) ?? handler(openKv(env.KVPORT))(req); // was: Deno.serve(handler(await Deno.openKv()))
  },
};
