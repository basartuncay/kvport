import { openKv } from "../../src/client.ts";
import { handleAdmin } from "../../src/admin.ts";
export { KvPortDO } from "../../src/index.ts";

interface Env {
  KVPORT: DurableObjectNamespace;
  KVPORT_ADMIN_TOKEN?: string; // set only during migration; delete afterwards
}

// GET /  -> increments and returns a counter using check + sum (retries on conflict).
export default {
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
        const total = (await kv.get<{ value: bigint }>(key)).value;
        return Response.json({ counter: String(total?.value) });
      }
    }
    return new Response("conflict", { status: 409 });
  },
};
