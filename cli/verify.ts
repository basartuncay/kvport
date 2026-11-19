import { Digest, digestFile, digestKv } from "./digest.ts";
import { checkUrl } from "./import.ts";

export interface VerifyOpts {
  url?: string;
  db?: string;
  source?: string;
  token?: string;
  log?: (msg: string) => void;
}

// Returns exit code: 0 equal, 1 mismatch.
export async function verify(file: string, opts: VerifyOpts): Promise<number> {
  const log = opts.log ?? ((m) => console.log(m));
  if (!opts.url === !opts.source) {
    throw new Error("give exactly one of --url or --source");
  }
  const local = await digestFile(file);
  let other: Digest;
  if (opts.source) {
    other = await digestKv(opts.source);
  } else {
    if (!opts.token) throw new Error("KVPORT_ADMIN_TOKEN is not set");
    const u = new URL("/__kvport/digest", checkUrl(opts.url!));
    u.searchParams.set("db", opts.db ?? "default");
    const res = await fetch(u, {
      headers: { Authorization: `Bearer ${opts.token}` },
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`digest request failed: HTTP ${res.status}`);
    }
    other = await res.json();
  }
  const equal = local.count === other.count && local.sha256 === other.sha256;
  if (!equal) {
    log(
      `MISMATCH\n file:  ${JSON.stringify(local)}\n other: ${
        JSON.stringify(other)
      }`,
    );
    return 1;
  }
  log(`OK ${JSON.stringify(local)}`);
  return 0;
}
