// Behavioural cases shared by both targets: deno/app_test.ts (Deno.openKv(":memory:")) and worker/app.test.ts (kvport in workerd).
// Each case talks HTTP to the app; `get` and `count` read the database directly and `runCleanup` fires the nightly cron job.
import { assert } from "../../tests/conformance/harness.ts";

export interface Harness {
  fetch(req: Request): Promise<Response>;
  get(key: (string | number)[]): Promise<{ value: unknown; versionstamp: string | null }>;
  count(prefix: (string | number)[]): Promise<number>;
  runCleanup(): Promise<void>;
}
type Case = { name: string; fn: (h: Harness) => Promise<void> };

const BASE = "http://short.test";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uid = () => "t" + crypto.randomUUID().slice(0, 8);
const post = (h: Harness, body: unknown) =>
  h.fetch(
    new Request(`${BASE}/api/links`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  );
const click = (h: Harness, slug: string, referer?: string) =>
  h.fetch(new Request(`${BASE}/${slug}`, { headers: referer ? { referer } : {}, redirect: "manual" }));
const stats = async (h: Harness, slug: string) => {
  const r = await h.fetch(new Request(`${BASE}/api/links/${slug}`));
  return { status: r.status, body: (await r.json()) as { clicks: number; visits: number; referers: Record<string, number> } };
};
async function until(f: () => Promise<boolean>, ms = 5000) {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(25)) if (await f()) return;
  throw new Error("condition not reached");
}
async function create(h: Harness, body: Record<string, unknown>): Promise<string> {
  const r = await post(h, body);
  assert.equal(r.status, 201, "create");
  return ((await r.json()) as { slug: string }).slug;
}

export const cases: Case[] = [
  {
    name: "create then redirect",
    async fn(h) {
      const slug = await create(h, { url: "https://example.com/a?b=1" });
      assert.ok(/^[A-Za-z0-9_-]{7}$/.test(slug), `generated slug ${slug}`);
      const r = await click(h, slug);
      assert.equal(r.status, 302);
      assert.equal(r.headers.get("location"), "https://example.com/a?b=1");
    },
  },
  {
    name: "custom slug is unique (atomic check)",
    async fn(h) {
      const slug = uid();
      await create(h, { url: "https://one.example", slug });
      const again = await post(h, { url: "https://two.example", slug });
      assert.equal(again.status, 409);
      assert.equal((await click(h, slug)).headers.get("location"), "https://one.example/");
    },
  },
  {
    name: "concurrent creates of one slug: exactly one wins",
    async fn(h) {
      const slug = uid();
      const res = await Promise.all([1, 2, 3, 4, 5].map((i) => post(h, { url: `https://e${i}.example`, slug })));
      assert.equal(res.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
    },
  },
  {
    name: "rejects bad input, unknown slugs and methods",
    async fn(h) {
      assert.equal((await post(h, { url: "javascript:alert(1)" })).status, 400);
      assert.equal((await post(h, { url: "not a url" })).status, 400);
      assert.equal((await post(h, { url: "https://x.example", slug: "a/b" })).status, 400);
      assert.equal((await post(h, { url: "https://x.example", slug: "api" })).status, 400);
      assert.equal((await post(h, { url: "https://x.example", ttlMs: -1 })).status, 400);
      assert.equal((await click(h, uid())).status, 404);
      assert.equal((await stats(h, uid())).status, 404);
      assert.equal((await h.fetch(new Request(`${BASE}/api/links`))).status, 404);
    },
  },
  {
    name: "concurrent clicks are all counted (sum)",
    async fn(h) {
      const slug = await create(h, { url: "https://count.example" });
      await Promise.all(Array.from({ length: 10 }, () => click(h, slug)));
      const s = await stats(h, slug);
      assert.equal(s.body.clicks, 10);
    },
  },
  {
    name: "queue job records one visit per click, with the referer",
    async fn(h) {
      const slug = await create(h, { url: "https://visits.example" });
      await click(h, slug, "https://news.example/");
      await click(h, slug, "https://news.example/");
      await click(h, slug);
      await until(async () => (await stats(h, slug)).body.visits === 3);
      assert.equal((await stats(h, slug)).body.referers, { "https://news.example/": 2, "(direct)": 1 });
    },
  },
  {
    name: "live counter streams the click count (watch)",
    async fn(h) {
      const slug = await create(h, { url: "https://live.example" });
      const r = await h.fetch(new Request(`${BASE}/api/links/${slug}/live`));
      assert.equal(r.headers.get("content-type"), "text/event-stream");
      const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
      assert.equal((await reader.read()).value, "data: 0\n\n");
      await click(h, slug);
      assert.equal((await reader.read()).value, "data: 1\n\n");
      await click(h, slug);
      assert.equal((await reader.read()).value, "data: 2\n\n");
      await reader.cancel();
      assert.equal((await h.fetch(new Request(`${BASE}/api/links/${uid()}/live`))).status, 404);
    },
  },
  {
    name: "expired links 404 at once; the cron job deletes them with their clicks and visits",
    async fn(h) {
      const keep = await create(h, { url: "https://keep.example" });
      const gone = await create(h, { url: "https://gone.example", ttlMs: 300 });
      await click(h, keep);
      await click(h, gone);
      await until(async () => (await h.count(["visits", gone])) === 1 && (await h.count(["visits", keep])) === 1);
      await sleep(350);
      assert.equal((await click(h, gone)).status, 404);
      assert.equal((await stats(h, gone)).status, 404);
      await h.runCleanup();
      assert.equal((await h.get(["links", gone])).versionstamp, null);
      assert.equal((await h.get(["clicks", gone])).versionstamp, null);
      assert.equal(await h.count(["visits", gone]), 0);
      assert.equal(await h.count(["visits", keep]), 1);
      const k = await stats(h, keep);
      assert.equal([k.status, k.body.clicks], [200, 1]);
      // the slug is free again
      await create(h, { url: "https://again.example", slug: gone });
    },
  },
];
