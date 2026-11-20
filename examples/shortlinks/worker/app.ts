// Copied from ../deno/app.ts; the only changes are this import and Deno.Kv/Deno.KvU64 -> KvPort/KvU64.
import type { KvPort, KvU64 } from "../../../src/index.ts";

// Link shortener on Deno KV.
//   POST /api/links {url, slug?, ttlMs?}  201 {slug} | 400 bad input | 409 slug taken
//   GET  /:slug                           302 to the url; counts the click and enqueues a visit | 404
//   GET  /api/links/:slug                 200 {url, clicks, visits, referers, expiresAt} | 404
//   GET  /api/links/:slug/live            text/event-stream, `data: <clicks>` now and after every click
export type Link = { url: string; createdAt: number; expiresAt: number | null };
export type Visit = { id: string; slug: string; at: number; referer: string | null };

const SLUG = /^[A-Za-z0-9_-]{3,32}$/;
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"; // 64 chars: b % 64 is unbiased
const MAX_TTL = 365 * 24 * 3600 * 1000;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: "not found" }, 404);
const expired = (l: Link, now = Date.now()) => l.expiresAt !== null && l.expiresAt <= now;
const randomSlug = () => Array.from(crypto.getRandomValues(new Uint8Array(7)), (b) => ALPHABET[b % 64]).join("");

async function create(kv: KvPort, req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { url?: string; slug?: string; ttlMs?: number } | null;
  let url: URL;
  try {
    url = new URL(body?.url ?? "");
  } catch {
    return json({ error: "invalid url" }, 400);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return json({ error: "invalid url" }, 400);
  const { slug, ttlMs } = body!; // url parsed above, so body is an object
  if (slug !== undefined && (typeof slug !== "string" || !SLUG.test(slug) || slug === "api")) {
    return json({ error: "invalid slug" }, 400);
  }
  if (ttlMs !== undefined && !(Number.isInteger(ttlMs) && ttlMs > 0 && ttlMs <= MAX_TTL)) return json({ error: "invalid ttlMs" }, 400);
  const now = Date.now();
  const link: Link = { url: url.href, createdAt: now, expiresAt: ttlMs ? now + ttlMs : null };
  for (let i = 0; i < 5; i++) {
    const s = slug ?? randomSlug();
    // versionstamp null = "key must not exist". An expired link keeps its slug until the nightly cleanup deletes it.
    const res = await kv.atomic()
      .check({ key: ["links", s], versionstamp: null })
      .set(["links", s], link, ttlMs ? { expireIn: ttlMs } : undefined)
      .commit();
    if (res.ok) return json({ slug: s }, 201);
    if (slug) return json({ error: "slug taken" }, 409);
  }
  return json({ error: "no free slug" }, 503);
}

async function redirect(kv: KvPort, slug: string, req: Request): Promise<Response> {
  const link = (await kv.get<Link>(["links", slug])).value;
  if (!link || expired(link)) return notFound(); // expireIn is lazy: an expired entry can still be read for a while
  const visit: Visit = { id: crypto.randomUUID(), slug, at: Date.now(), referer: req.headers.get("referer") };
  await kv.atomic().sum(["clicks", slug], 1n).enqueue(visit).commit();
  return Response.redirect(link.url, 302);
}

async function stats(kv: KvPort, slug: string): Promise<Response> {
  const [link, clicks] = await kv.getMany<[Link, KvU64]>([["links", slug], ["clicks", slug]]);
  if (!link.value || expired(link.value)) return notFound();
  let visits = 0;
  const referers: Record<string, number> = {};
  // shortcut: counts visits by listing them, O(visits) per request; keep a per-referer sum if links get busy.
  for await (const v of kv.list<Visit>({ prefix: ["visits", slug] })) {
    visits++;
    const r = v.value.referer ?? "(direct)";
    referers[r] = (referers[r] ?? 0) + 1;
  }
  return json({ url: link.value.url, clicks: Number(clicks.value?.value ?? 0n), visits, referers, expiresAt: link.value.expiresAt });
}

async function live(kv: KvPort, slug: string): Promise<Response> {
  const link = (await kv.get<Link>(["links", slug])).value;
  if (!link || expired(link)) return notFound();
  const enc = new TextEncoder();
  const body = kv.watch<[KvU64]>([["clicks", slug]]).pipeThrough(
    new TransformStream({ transform: ([c], ctl) => ctl.enqueue(enc.encode(`data: ${c.value?.value ?? 0n}\n\n`)) }),
  );
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

export function handler(kv: KvPort): (req: Request) => Promise<Response> {
  // deno-lint-ignore require-await -- some routes answer synchronously; Deno.serve and fetch want a Promise either way
  return async (req) => {
    const p = new URL(req.url).pathname.split("/").filter(Boolean);
    if (p[0] === "api" && p[1] === "links") {
      if (p.length === 2 && req.method === "POST") return create(kv, req);
      if (req.method !== "GET" || !SLUG.test(p[2] ?? "")) return notFound();
      if (p.length === 3) return stats(kv, p[2]);
      if (p.length === 4 && p[3] === "live") return live(kv, p[2]);
      return notFound();
    }
    if (p.length === 1 && req.method === "GET" && SLUG.test(p[0])) return redirect(kv, p[0], req);
    return notFound();
  };
}

/** Queue handler: one visit record per click. Keyed by the visit id, so a redelivered message writes the same entry. */
export async function onVisit(kv: KvPort, msg: unknown): Promise<void> {
  const v = msg as Visit;
  if (typeof v?.id !== "string" || typeof v.slug !== "string") return; // malformed: drop, do not retry
  await kv.set(["visits", v.slug, v.id], v);
}

/** Nightly job: deletes expired links and the clicks and visits of links that are gone. Returns the slugs removed. */
export async function cleanup(kv: KvPort, now = Date.now()): Promise<string[]> {
  const dead = new Set<string>();
  for await (const e of kv.list<Link>({ prefix: ["links"] })) if (expired(e.value, now)) dead.add(e.key[1] as string);
  // links already removed by expireIn leave their counters behind
  for await (const e of kv.list({ prefix: ["clicks"] })) {
    if (!(await kv.get(["links", e.key[1]])).versionstamp) dead.add(e.key[1] as string);
  }
  const removed: string[] = [];
  for (const slug of dead) {
    const cur = await kv.get<Link>(["links", slug]);
    if (cur.value && !expired(cur.value, now)) continue;
    // check(cur): skip if the link changed since it was read
    const res = await kv.atomic().check(cur).delete(["links", slug]).delete(["clicks", slug]).commit();
    if (!res.ok) continue;
    for await (const v of kv.list({ prefix: ["visits", slug] })) await kv.delete(v.key);
    removed.push(slug);
  }
  return removed;
}
