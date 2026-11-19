import { openKv } from "../../src/client.ts";
export { KvPortDO } from "../../src/index.ts";

interface Env {
  KVPORT: DurableObjectNamespace;
}

// GET /  -> increments and returns a counter using check + sum (retries on conflict).
export default {
  async fetch(_req: Request, env: Env): Promise<Response> {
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
