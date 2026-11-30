import { deepStrictEqual, strictEqual } from "node:assert";
import { exportKv } from "../cli/export.ts";
import { importFile } from "../cli/import.ts";
import { verify } from "../cli/verify.ts";
import { digestFile } from "../cli/digest.ts";
import { decodeKey, encodeKey, type KvKey } from "../src/codec/key.ts";
import { decodeValue, encodeValue } from "../src/codec/value.ts";

const TOKEN = "s3cret-token-xyz";
const noop = () => {};
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const OK = JSON.stringify({ k: b64(encodeKey(["a"])), v: encodeValue("ok") });

async function makeSource(dir: string, n = 0): Promise<string> {
  const path = `${dir}/src.kv`;
  const kv = await Deno.openKv(path);
  await kv.set(["str", "a"], "hello");
  await kv.set(["num", 1.5], { n: 1, nested: [1, "x", null] });
  await kv.set(["big", 10n], new Uint8Array([1, 2, 3]));
  await kv.set([new Uint8Array([9, 8])], new Map([["a", 1]]));
  await kv.set(["bool", true], new Date(1700000000000));
  await kv.set(["u64"], new Deno.KvU64(42n));
  for (let i = 0; i < n; i++) await kv.set(["n", i], i);
  kv.close();
  return path;
}

async function withTmp(f: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await f(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function stubFetch(handler: (req: Request) => Response | Promise<Response>) {
  const orig = globalThis.fetch;
  const calls: Request[] = [];
  globalThis.fetch = ((input: Request | URL | string, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(req);
    return Promise.resolve(handler(req));
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

Deno.test("export roundtrip, digest stable, header redacted", async () => {
  await withTmp(async (dir) => {
    const src = await makeSource(dir);
    const a = await exportKv(src, { out: `${dir}/a.ndjson`, log: noop });
    const b = await exportKv(src, { out: `${dir}/b.ndjson`, log: noop });
    deepStrictEqual(a, b);
    strictEqual(a.count, 6);
    deepStrictEqual(await digestFile(`${dir}/a.ndjson`), a);
    strictEqual(await Deno.stat(`${dir}/a.ndjson.tmp`).catch(() => null), null);

    const lines = (await Deno.readTextFile(`${dir}/a.ndjson`)).trim().split(
      "\n",
    );
    strictEqual(JSON.parse(lines[0]).kvport, 1);
    const kv = await Deno.openKv(src);
    const got: unknown[] = [];
    for (const l of lines.slice(1)) {
      const { k, v } = JSON.parse(l);
      const key = decodeKey(Uint8Array.from(atob(k), (c) => c.charCodeAt(0)));
      const e = await kv.get(key);
      deepStrictEqual(encodeKey(key), encodeKey(e.key as unknown as KvKey));
      const val = decodeValue(v);
      if (e.value instanceof Deno.KvU64) {
        strictEqual((val as Deno.KvU64).value, e.value.value);
      } else deepStrictEqual(val, e.value);
      got.push(e);
    }
    strictEqual(got.length, 6);
    kv.close();
  });
});

Deno.test("export from a source that cannot be opened leaves no .tmp, and a second export works", async () => {
  await withTmp(async (dir) => {
    const out = `${dir}/o.ndjson`;
    let failed = false;
    await exportKv(`${dir}/missing-dir/src.kv`, { out, log: noop }).catch(() => (failed = true));
    strictEqual(failed, true);
    strictEqual(await Deno.stat(`${out}.tmp`).catch(() => null), null);
    const r = await exportKv(await makeSource(dir), { out, log: noop });
    strictEqual(r.count, 6);
  });
});

Deno.test("export prefix and header without token", async () => {
  await withTmp(async (dir) => {
    const src = await makeSource(dir);
    const r = await exportKv(src, {
      out: `${dir}/p.ndjson`,
      prefix: ["str"],
      log: noop,
    });
    strictEqual(r.count, 1);
    // URL redaction is exercised through the header builder (openKv is not called for remote here).
    const { redactSource } = await import("../cli/digest.ts");
    const red = redactSource(
      `https://u:${TOKEN}@api.deno.com/v2/databases/x/connect?t=${TOKEN}`,
    );
    strictEqual(red.includes(TOKEN), false);
    strictEqual(red, "https://api.deno.com"); // origin only: the path carries the database id
    strictEqual(redactSource("/home/me/secret/dir/src.kv"), "src.kv");
    strictEqual(redactSource("C:\\Users\\me\\src.kv"), "src.kv");
    strictEqual(redactSource("/home/me/secret/dir/"), "dir"); // trailing slash: not the full path
    strictEqual(redactSource(":memory:"), ":memory:");
    strictEqual(JSON.parse((await Deno.readTextFile(`${dir}/p.ndjson`)).split("\n")[0]).source, "src.kv");
  });
});

Deno.test("import batches 1200 entries into 3 POSTs with auth, no token in output", async () => {
  await withTmp(async (dir) => {
    const src = await makeSource(dir, 1194);
    await exportKv(src, { out: `${dir}/e.ndjson`, log: noop });
    const out: string[] = [];
    const f = stubFetch(() => Response.json({ imported: 500 }));
    try {
      const n = await importFile(`${dir}/e.ndjson`, {
        url: "https://w.example.com/",
        db: "d1",
        token: TOKEN,
        log: (m) => out.push(m),
      });
      strictEqual(n, 1200);
    } finally {
      f.restore();
    }
    strictEqual(f.calls.length, 3);
    for (const c of f.calls) {
      strictEqual(c.headers.get("authorization"), `Bearer ${TOKEN}`);
      strictEqual(c.headers.get("content-type"), "application/x-ndjson");
      strictEqual(new URL(c.url).pathname, "/__kvport/import");
      strictEqual(new URL(c.url).searchParams.get("db"), "d1");
    }
    strictEqual(out.join("\n").includes(TOKEN), false);
  });
});

Deno.test("import: 4xx fails fast, 5xx retries, errors hide token", async () => {
  await withTmp(async (dir) => {
    const src = await makeSource(dir);
    await exportKv(src, { out: `${dir}/e.ndjson`, log: noop });
    const o = {
      url: "https://w.example.com/",
      token: TOKEN,
      log: noop,
      backoffMs: 1,
    };

    let f = stubFetch(() => new Response("no", { status: 401 }));
    let err = await importFile(`${dir}/e.ndjson`, o).catch((e) => e);
    f.restore();
    strictEqual(f.calls.length, 1);
    strictEqual(String(err.message).includes("401"), true);
    strictEqual(String(err.message).includes(TOKEN), false);

    let n = 0;
    f = stubFetch(() => (++n < 3 ? new Response("x", { status: 503 }) : Response.json({ imported: 6 })));
    await importFile(`${dir}/e.ndjson`, o);
    f.restore();
    strictEqual(f.calls.length, 3);

    f = stubFetch(() => new Response("x", { status: 500 }));
    err = await importFile(`${dir}/e.ndjson`, o).catch((e) => e);
    f.restore();
    strictEqual(f.calls.length, 4);
    strictEqual(err instanceof Error, true);
  });
});

Deno.test("import: invalid line reports line number, nothing sent; dry-run and url checks", async () => {
  await withTmp(async (dir) => {
    const bad = `${dir}/bad.ndjson`;
    await Deno.writeTextFile(
      bad,
      [
        '{"kvport":1,"exportedAt":"x","source":"s"}',
        OK,
        '{"k":"!!!","v":"x"}',
        JSON.stringify({ k: b64(encodeKey(["a"])), v: 5 }),
        JSON.stringify({ k: b64(encodeKey(["a"])), v: "garbage" }), // decodeValue fails
        JSON.stringify({ k: "AAAA", v: encodeValue(1) }), // not a valid key encoding
        JSON.stringify({ k: b64(new Uint8Array([0x1d, 0x01, 0x05])), v: encodeValue(1) }), // non-canonical 5
        JSON.stringify({ k: b64(new Uint8Array([0x16, 0x00, 0x05])), v: encodeValue(1) }), // non-canonical 5
        JSON.stringify({ k: b64(encodeKey(["k".repeat(2100)])), v: encodeValue(1) }),
        JSON.stringify({ k: b64(encodeKey(["a"])), v: JSON.stringify(["a", ...Array(9000).fill(0.5)]) }),
      ].join("\n") + "\n",
    );
    const f = stubFetch(() => Response.json({}));
    try {
      const err = await importFile(bad, {
        url: "https://w.example.com/",
        token: TOKEN,
        log: noop,
      })
        .catch((e) => e);
      for (const n of [3, 4, 5, 6, 7, 8, 9, 10]) strictEqual(new RegExp(`line ${n}:`).test(err.message), true, `line ${n}`);
      strictEqual(/line 2:/.test(err.message), false);
      strictEqual(/line 9: key size/.test(err.message) && /line 10: value too large/.test(err.message), true);
      strictEqual(f.calls.length, 0);
      const http = await importFile(bad, {
        url: "http://evil.example.com/",
        token: TOKEN,
        log: noop,
      })
        .catch((e) => e);
      strictEqual(/https/.test(http.message), true);
      const noTok = await importFile(`${dir}/ok.ndjson`, {
        url: "https://w.example.com/",
      }).catch((e) => e);
      strictEqual(noTok instanceof Error, true);
    } finally {
      f.restore();
    }
    const good = `${dir}/good.ndjson`;
    await Deno.writeTextFile(good, OK + "\n");
    for (const batch of [0, 501, 1.5, NaN]) {
      const e = await importFile(good, { url: "https://w.example.com/", dryRun: true, batch, log: noop }).catch((e) => e);
      strictEqual(/--batch must be an integer 1..500/.test(e.message), true, String(batch));
    }
    strictEqual(
      await importFile(good, {
        url: "https://w.example.com/",
        dryRun: true,
        log: noop,
      }),
      1,
    );
    strictEqual(f.calls.length, 0);
  });
});

Deno.test("verify: equal vs mismatch (remote digest and --source)", async () => {
  await withTmp(async (dir) => {
    const src = await makeSource(dir);
    const file = `${dir}/e.ndjson`;
    const d = await exportKv(src, { out: file, log: noop });
    const out: string[] = [];
    const opts = {
      url: "https://w.example.com/",
      token: TOKEN,
      log: (m: string) => out.push(m),
    };

    let f = stubFetch(() => Response.json(d));
    strictEqual(await verify(file, opts), 0);
    f.restore();
    strictEqual(f.calls[0].headers.get("authorization"), `Bearer ${TOKEN}`);
    strictEqual(new URL(f.calls[0].url).pathname, "/__kvport/digest");
    strictEqual(await verify(file, { source: src, log: noop }), 0);

    const lines = (await Deno.readTextFile(file)).split("\n");
    lines[1] = lines[1].replace(/"v":"/, '"v":"X');
    await Deno.writeTextFile(file, lines.join("\n"));
    f = stubFetch(() => Response.json(d));
    strictEqual(await verify(file, opts), 1);
    f.restore();
    strictEqual(await verify(file, { source: src, log: noop }), 1);
    strictEqual(out.join("\n").includes(TOKEN), false);
  });
});

Deno.test("export file is private (0600)", async () => {
  const dir = await Deno.makeTempDir();
  const src = `${dir}/src.kv`;
  const kv = await Deno.openKv(src);
  await kv.set(["a"], 1);
  kv.close();
  await exportKv(src, { out: `${dir}/o.ndjson`, log: () => {} });
  strictEqual((await Deno.stat(`${dir}/o.ndjson`)).mode! & 0o777, 0o600);
  await Deno.remove(dir, { recursive: true });
});

Deno.test("export refuses a pre-existing temp file or symlink and writes nothing", async () => {
  await withTmp(async (dir) => {
    const src = await makeSource(dir);
    const out = `${dir}/o.ndjson`;
    await Deno.writeTextFile(`${out}.tmp`, "planted");
    const err = await exportKv(src, { out, log: noop }).catch((e) => e);
    strictEqual(/already exists/.test(err.message), true);
    strictEqual(await Deno.readTextFile(`${out}.tmp`), "planted");
    strictEqual(await Deno.stat(out).catch(() => null), null);
    await Deno.remove(`${out}.tmp`);
    await Deno.writeTextFile(`${dir}/target`, "keep");
    await Deno.symlink(`${dir}/target`, `${out}.tmp`);
    await exportKv(src, { out, log: noop }).then(() => strictEqual(true, false), () => {});
    strictEqual(await Deno.readTextFile(`${dir}/target`), "keep");
  });
});

Deno.test("import refuses redirects (data must not follow to another origin)", async () => {
  const dir = await Deno.makeTempDir();
  const f = `${dir}/in.ndjson`;
  await Deno.writeTextFile(f, `{"kvport":1}\n${OK}\n`);
  const orig = globalThis.fetch;
  let redirectOpt: unknown;
  globalThis.fetch = ((_u: unknown, init?: RequestInit) => {
    redirectOpt = init?.redirect;
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as typeof fetch;
  try {
    await importFile(f, { url: "http://localhost:1/", token: "t".repeat(40), log: () => {} });
  } finally {
    globalThis.fetch = orig;
  }
  strictEqual(redirectOpt, "error");
  await Deno.remove(dir, { recursive: true });
});
