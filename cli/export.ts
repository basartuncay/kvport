import { Digest, Digester, redactSource, toBase64 } from "./digest.ts";
import { encodeKey, type KvKey } from "../src/codec/key.ts";
import { encodeValue } from "../src/codec/value.ts";

export interface ExportOpts {
  out?: string; // file path; stdout when omitted
  prefix?: Deno.KvKey;
  consistency?: Deno.KvConsistencyLevel;
  log?: (msg: string) => void;
}

export async function exportKv(
  source: string,
  opts: ExportOpts = {},
): Promise<Digest> {
  const log = opts.log ?? ((m) => console.error(m));
  const tmp = opts.out ? opts.out + ".tmp" : undefined;
  const kv = await Deno.openKv(source); // before the temp file: a bad source must not leave `<out>.tmp` behind
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  try {
    // createNew (O_EXCL): never reuse a pre-existing file (keeps its mode) or follow a planted symlink
    const file = tmp
      ? await Deno.open(tmp, { write: true, createNew: true, mode: 0o600 }).catch((e) => {
        throw e instanceof Deno.errors.AlreadyExists ? new Error(`${tmp} already exists; remove it and retry`) : e;
      })
      : undefined;
    writer = (file ?? Deno.stdout).writable.getWriter();
    const enc = new TextEncoder();
    const d = new Digester();
    await writer.write(enc.encode(
      JSON.stringify({
        kvport: 1,
        exportedAt: new Date().toISOString(),
        source: redactSource(source),
      }) + "\n",
    ));
    const it = kv.list({ prefix: opts.prefix ?? [] }, {
      batchSize: 500,
      consistency: opts.consistency,
    });
    for await (const e of it) {
      const k = toBase64(encodeKey(e.key as unknown as KvKey));
      const v = encodeValue(e.value);
      d.add(k, v);
      await writer.write(enc.encode(JSON.stringify({ k, v }) + "\n"));
      if (d.count % 1000 === 0) log(`exported ${d.count} entries`);
    }
    await writer.close();
    if (tmp) await Deno.rename(tmp, opts.out!);
    return d.result();
  } catch (err) {
    if (tmp && writer) { // only a temp file this run created: an "already exists" failure leaves the other file alone
      try {
        await writer.abort();
      } catch { /* already closed */ }
      await Deno.remove(tmp).catch(() => {});
    }
    throw err;
  } finally {
    kv.close();
  }
}
