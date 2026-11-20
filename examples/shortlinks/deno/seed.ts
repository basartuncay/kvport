// Seeds a Deno KV file through the app itself: N links, some with a TTL, and clicks whose visits the queue records.
// Waits until the queue is drained, because queued messages are not exported.
// usage: deno run -A --unstable-kv examples/shortlinks/deno/seed.ts <file.kv> [links=50]
import { handler, onVisit } from "./app.ts";

const [path, n = "50"] = Deno.args;
const kv = await Deno.openKv(path);
const listening = kv.listenQueue((msg) => onVisit(kv, msg));
const app = handler(kv);
let clicks = 0;
for (let i = 0; i < Number(n); i++) {
  const body = { url: `https://example.com/page/${i}`, slug: `link-${i}`, ...(i % 5 === 0 ? { ttlMs: 30 * 24 * 3600 * 1000 } : {}) };
  const r = await app(new Request("http://seed/api/links", { method: "POST", body: JSON.stringify(body) }));
  if (r.status !== 201) throw new Error(`create ${body.slug}: ${r.status}`);
  for (let c = 0; c < i % 4; c++, clicks++) {
    await app(new Request(`http://seed/${body.slug}`, { headers: c % 2 ? { referer: "https://news.example/" } : {} }));
  }
}
for (let visits = 0; visits < clicks; await new Promise((r) => setTimeout(r, 20))) {
  visits = 0;
  for await (const _ of kv.list({ prefix: ["visits"] })) visits++;
}
kv.close();
await listening;
console.error(`seeded ${n} links, ${clicks} clicks`);
