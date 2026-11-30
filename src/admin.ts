import { compareBytes, decodeKey, encodeKey, MAX_WRITE_KEY_BYTES } from "./codec/key.ts";
import { decodeValue, MAX_VALUE_BYTES, valueSize } from "./codec/value.ts";
import type { KvPortDO } from "./do.ts";

export interface AdminEnv {
  KVPORT: DurableObjectNamespace;
  KVPORT_ADMIN_TOKEN?: string;
}

const MAX_BODY = 1024 * 1024;
const MAX_LINES = 500;
const MIN_TOKEN = 32;
const DB_RE = /^[A-Za-z0-9_-]{1,64}$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const sha = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));

async function authorized(req: Request, token: string): Promise<boolean> {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return false;
  const [a, b] = await Promise.all([sha(m[1]), sha(token)]);
  return (crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }).timingSafeEqual(a, b);
}

async function readCapped(req: Request): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

type Parsed = { entries: { k: ArrayBuffer; v: string }[] } | { error: string; line: number };

function parseLines(text: string): Parsed | "too-many" {
  const entries: { k: ArrayBuffer; v: string }[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (raw === "") continue;
    const line = i + 1;
    let o: { k?: unknown; v?: unknown; kvport?: unknown };
    try {
      o = JSON.parse(raw);
    } catch {
      return { error: "invalid JSON", line };
    }
    if (o === null || typeof o !== "object" || Array.isArray(o)) return { error: "invalid line", line };
    if (o.kvport !== undefined) continue;
    if (entries.length >= MAX_LINES) return "too-many";
    if (typeof o.k !== "string" || !B64_RE.test(o.k) || o.k.length % 4 !== 0) return { error: "invalid base64 key", line };
    if (typeof o.v !== "string") return { error: "invalid value", line };
    try {
      const bin = atob(o.k);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      if (bytes.length === 0 || bytes.length > MAX_WRITE_KEY_BYTES) return { error: "invalid key size", line };
      if (compareBytes(encodeKey(decodeKey(bytes)), bytes) !== 0) return { error: "invalid key or value encoding", line }; // non-canonical
      if (valueSize(decodeValue(o.v)) > MAX_VALUE_BYTES) return { error: "value too large", line };
      entries.push({ k: bytes.buffer as ArrayBuffer, v: o.v });
    } catch {
      return { error: "invalid key or value encoding", line };
    }
  }
  return { entries };
}

/** Returns null when the path is not an admin path. */
export async function handleAdmin(req: Request, env: AdminEnv): Promise<Response | null> {
  const url = new URL(req.url);
  const isImport = url.pathname === "/__kvport/import";
  if (!isImport && url.pathname !== "/__kvport/digest") return null;

  const token = env.KVPORT_ADMIN_TOKEN;
  if (!token || token.length < MIN_TOKEN) return new Response("Not found", { status: 404 });
  if (!(await authorized(req, token))) return json({ error: "unauthorized" }, 401);

  const db = url.searchParams.get("db") ?? "default";
  if (!DB_RE.test(db)) return json({ error: "invalid db name" }, 400);
  const stub = env.KVPORT.get(env.KVPORT.idFromName(db)) as unknown as DurableObjectStub<KvPortDO>;

  if (!isImport) {
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    try {
      return json(await stub.digest());
    } catch {
      return json({ error: "internal error" }, 500);
    }
  }

  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) return json({ error: "payload too large" }, 413);
  const text = await readCapped(req);
  if (text === null) return json({ error: "payload too large" }, 413);
  const parsed = parseLines(text);
  if (parsed === "too-many") return json({ error: "too many lines" }, 413);
  if ("error" in parsed) return json(parsed, 400);
  try {
    return json({ imported: await stub.importBatch(parsed.entries) });
  } catch (e) {
    // validation errors from the DO are the client's fault: 400 so the CLI does not retry them
    const name = (e as Error)?.name;
    if (name === "TypeError" || name === "RangeError") return json({ error: (e as Error).message }, 400);
    return json({ error: "internal error" }, 500);
  }
}
