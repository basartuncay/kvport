import { isBase64 } from "./digest.ts";
import { compareBytes, decodeKey, encodeKey, MAX_WRITE_KEY_BYTES } from "../src/codec/key.ts";
import { decodeValue, MAX_VALUE_BYTES, valueSize } from "../src/codec/value.ts";

export const MAX_BODY = 1024 * 1024;
const MAX_LINE = MAX_BODY - 1024; // margin below the server's body cap
export const MAX_LINES = 500;
const enc = new TextEncoder();

export interface ImportOpts {
  url: string;
  db?: string;
  batch?: number;
  dryRun?: boolean;
  token?: string;
  log?: (msg: string) => void;
  backoffMs?: number;
}

// Validates every line; returns data lines (no header) or throws listing line numbers.
export function validateNdjson(text: string): string[] {
  const errors: string[] = [];
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    const n = i + 1;
    if (line === "") return;
    if (enc.encode(line).length + 1 > MAX_LINE) {
      return errors.push(`line ${n}: exceeds 1 MiB`);
    }
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line);
    } catch {
      return errors.push(`line ${n}: invalid JSON`);
    }
    if (o === null || typeof o !== "object") {
      return errors.push(`line ${n}: not an object`);
    }
    if (n === 1 && "kvport" in o) {
      if (o.kvport !== 1) errors.push(`line 1: unsupported kvport version`);
      return;
    }
    if (typeof o.k !== "string" || !isBase64(o.k)) {
      return errors.push(`line ${n}: k is not valid base64`);
    }
    if (typeof o.v !== "string") {
      return errors.push(`line ${n}: v is not a string`);
    }
    // same checks as the admin endpoint, so bad data fails before any POST
    try {
      const k = Uint8Array.from(atob(o.k), (c) => c.charCodeAt(0));
      if (k.length === 0 || k.length > MAX_WRITE_KEY_BYTES) {
        return errors.push(`line ${n}: key size must be 1..${MAX_WRITE_KEY_BYTES} bytes`);
      }
      if (compareBytes(encodeKey(decodeKey(k)), k) !== 0) {
        return errors.push(`line ${n}: key is not in canonical encoding`);
      }
      if (valueSize(decodeValue(o.v)) > MAX_VALUE_BYTES) {
        return errors.push(`line ${n}: value too large (max ${MAX_VALUE_BYTES} bytes)`);
      }
    } catch {
      return errors.push(`line ${n}: invalid key or value encoding`);
    }
    out.push(line);
  });
  if (errors.length) {
    throw new Error(`invalid input:\n${errors.slice(0, 20).join("\n")}`);
  }
  return out;
}

export function checkUrl(url: string): URL {
  const u = new URL(url);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) {
    throw new Error("--url must be https (http only for localhost)");
  }
  return u;
}

function batches(lines: string[], max: number): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const l of lines) {
    const s = enc.encode(l).length + 1;
    if (cur.length && (cur.length >= max || size + s > MAX_BODY)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(l);
    size += s;
  }
  if (cur.length) out.push(cur);
  return out;
}

export async function importFile(
  file: string,
  opts: ImportOpts,
): Promise<number> {
  const log = opts.log ?? ((m) => console.error(m));
  const base = checkUrl(opts.url);
  const max = opts.batch ?? MAX_LINES;
  if (!Number.isInteger(max) || max < 1 || max > MAX_LINES) {
    throw new Error(`--batch must be an integer 1..${MAX_LINES}`);
  }
  // shortcut: reads the whole export into memory (~3x file size); stream lines if exports > ~1 GB
  const lines = validateNdjson(await Deno.readTextFile(file));
  const parts = batches(lines, max);
  if (opts.dryRun) {
    log(`dry run: ${lines.length} entries valid, ${parts.length} batches`);
    return lines.length;
  }
  if (!opts.token) throw new Error("KVPORT_ADMIN_TOKEN is not set");
  const endpoint = new URL("/__kvport/import", base);
  endpoint.searchParams.set("db", opts.db ?? "default");

  let sent = 0;
  for (const part of parts) {
    const body = part.join("\n") + "\n";
    for (let attempt = 0;; attempt++) {
      let status = 0;
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-ndjson",
            Authorization: `Bearer ${opts.token}`,
          },
          body,
          redirect: "error", // a redirect would send the data to another origin
        });
        await res.body?.cancel();
        status = res.status;
        if (res.ok) break;
      } catch { /* network error: retry */ }
      if (status >= 400 && status < 500) {
        throw new Error(`import failed: HTTP ${status} after ${sent} entries`);
      }
      if (attempt >= 3) {
        throw new Error(
          `import failed after retries (${status || "network"}) after ${sent} entries`,
        );
      }
      await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 500) * 2 ** attempt));
    }
    sent += part.length;
    log(`imported ${sent}/${lines.length}`);
  }
  return sent;
}
