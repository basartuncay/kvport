// Usage: deno run -A --unstable-kv cli/main.ts export|import|verify|scan|cron ...
import { parseArgs } from "node:util";
import { exportKv } from "./export.ts";
import { importFile } from "./import.ts";
import { verify } from "./verify.ts";

const USAGE = `usage: kvport <command>
  export <source> [-o out.ndjson] [--prefix '<json array>'] [--consistency eventual]
  import <file> --url https://<worker>/ [--db default] [--batch 500] [--dry-run]
  verify <file> (--url https://<worker>/ [--db default] | --source <kv path>)
  scan <dir> [--json]
  cron extract <entry file or dir>   prints wrangler triggers.crons for Deno.cron calls
Token: env KVPORT_ADMIN_TOKEN (import, verify --url).`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "scan") {
    Deno.args.splice(0, Deno.args.length, ...rest); // scan.ts reads Deno.args
    await import("./scan.ts");
    return 0;
  }
  if (cmd === "cron") {
    const { cronMain } = await import("./cron.ts");
    return cronMain(rest);
  }
  if (!["export", "import", "verify"].includes(cmd)) {
    console.error(USAGE);
    return 2;
  }
  if (rest.some((a) => a === "--token" || a.startsWith("--token="))) {
    console.error("--token is not accepted; set KVPORT_ADMIN_TOKEN");
    return 2;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      o: { type: "string", short: "o" },
      prefix: { type: "string" },
      consistency: { type: "string" },
      url: { type: "string" },
      db: { type: "string" },
      batch: { type: "string" },
      source: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if (positionals.length !== 1) {
    console.error(USAGE);
    return 2;
  }
  const [arg] = positionals;
  const token = Deno.env.get("KVPORT_ADMIN_TOKEN");
  if (cmd === "export") {
    const prefix = values.prefix ? JSON.parse(values.prefix) : undefined;
    if (prefix !== undefined && !Array.isArray(prefix)) {
      throw new Error("--prefix must be a JSON array");
    }
    const r = await exportKv(arg, {
      out: values.o,
      prefix,
      consistency: values.consistency as Deno.KvConsistencyLevel | undefined,
    });
    console.error(JSON.stringify(r));
    return 0;
  }
  if (cmd === "import") {
    if (!values.url) throw new Error("--url is required");
    const n = await importFile(arg, {
      url: values.url,
      db: values.db,
      batch: values.batch === undefined ? undefined : Number(values.batch),
      dryRun: values["dry-run"],
      token,
    });
    console.error(`done: ${n} entries`);
    return 0;
  }
  return verify(arg, {
    url: values.url,
    db: values.db,
    source: values.source,
    token,
  });
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(2);
  }
}
