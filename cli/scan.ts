// Read-only scanner for Deno KV usage. Regex over source text only: scanned code is never imported or run.
import { type CronCall, extractCrons, stripControl, triggerCrons } from "./cron_extract.ts";

export type Status =
  | "supported"
  | "supported (always strong)"
  | "gap"
  | "needs-change"
  | "info";

export interface Finding {
  file: string;
  line: number;
  feature: string;
  status: Status;
  snippet: string;
}

export interface Report {
  root: string;
  files_scanned: number;
  findings: Finding[];
  /** Deno.cron calls with their wrangler trigger strings (see `kvport cron extract`). */
  crons: CronCall[];
  summary: {
    supported: number;
    gap: number;
    needs_change: number;
    info: number;
  };
}

interface Rule {
  feature: string;
  status: Status;
  pattern: RegExp;
  // "kv": line must mention kv (any case). "atomic": line has "atomic" or sits within 5 lines after an .atomic(.
  gate?: "kv" | "atomic";
}

// `(<[^()]*>)?` also matches calls with type arguments, e.g. kv.watch<[Deno.KvU64]>(...).
const RULES: Rule[] = [
  { feature: "Deno.openKv", status: "needs-change", pattern: /Deno\.openKv\(/ },
  { feature: "atomic", status: "supported", pattern: /\.atomic\(/ },
  { feature: "check", status: "supported", pattern: /\.check\(/ },
  {
    feature: "sum/min/max",
    status: "supported",
    pattern: /\.(sum|min|max)\(/,
    gate: "atomic",
  },
  { feature: "expireIn", status: "supported", pattern: /expireIn/ },
  { feature: "KvU64", status: "supported", pattern: /Deno\.KvU64|new KvU64/ },
  {
    feature: "consistency",
    status: "supported (always strong)",
    pattern: /consistency:/,
  },
  { feature: "enqueue", status: "supported", pattern: /\.enqueue\(/ },
  { feature: "listenQueue", status: "needs-change", pattern: /\.listenQueue\(/ },
  { feature: "watch", status: "supported", pattern: /\.watch(<[^()]*>)?\(/, gate: "kv" },
  { feature: "Deno.cron", status: "needs-change", pattern: /Deno\.cron\(/ },
  { feature: "unstable-kv", status: "info", pattern: /--unstable-kv/ },
  { feature: "getMany", status: "supported", pattern: /getMany(<[^()]*>)?\(/, gate: "kv" },
  { feature: "list", status: "supported", pattern: /\.list(<[^()]*>)?\(/, gate: "kv" },
];

// Multi-line on purpose: deno.json arrays often span lines. Applied to config files only.
const UNSTABLE_KV_ARRAY = /"unstable"\s*:\s*\[[^\]]*"kv"[^\]]*\]/g;

const HINTS: Record<string, string> = {
  "Deno.openKv": "replace with the kvport client",
  listenQueue: "move the handler into onQueue(value, kv) of a KvPortDO subclass",
  "Deno.cron": "cron.register(...) plus cron.dispatch in scheduled(); triggers below (docs/cron.md)",
};

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".wrangler",
  "vendor",
]);
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mts|mjs|cts|cjs)$/;
const CONFIG_FILES = new Set(["deno.json", "deno.jsonc"]);
export const MAX_BYTES = 2 * 1024 * 1024;
const ATOMIC_WINDOW = 5;

interface FileRef {
  abs: string;
  rel: string;
}

export async function collect(
  dir: string,
  rel: string,
  out: FileRef[],
): Promise<void> {
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isSymlink) continue;
    const abs = dir.endsWith("/") ? dir + entry.name : `${dir}/${entry.name}`;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      if (!SKIP_DIRS.has(entry.name)) await collect(abs, relPath, out);
    } else if (
      entry.isFile &&
      (SOURCE_FILE.test(entry.name) || CONFIG_FILES.has(entry.name))
    ) {
      out.push({ abs, rel: relPath });
    }
  }
}

function scanText(file: string, text: string): Finding[] {
  const lines = text.split("\n");
  const found: Finding[] = [];
  let lastAtomic = -Infinity;

  lines.forEach((line, i) => {
    if (/\.atomic\(/.test(line)) lastAtomic = i;
    const snippet = stripControl(line.trim().slice(0, 120));
    for (const rule of RULES) {
      if (!rule.pattern.test(line)) continue;
      if (rule.gate === "kv" && !/kv/i.test(line)) continue;
      if (
        rule.gate === "atomic" &&
        !(line.includes("atomic") || i - lastAtomic <= ATOMIC_WINDOW)
      ) continue;
      found.push({
        file,
        line: i + 1,
        feature: rule.feature,
        status: rule.status,
        snippet,
      });
    }
  });

  if (CONFIG_FILES.has(file.split("/").pop() ?? "")) {
    for (const m of text.matchAll(UNSTABLE_KV_ARRAY)) {
      const line = text.slice(0, m.index).split("\n").length;
      found.push({
        file,
        line,
        feature: "unstable-kv",
        status: "info",
        snippet: stripControl(lines[line - 1].trim().slice(0, 120)),
      });
    }
  }
  return found;
}

function summarize(findings: Finding[]): Report["summary"] {
  const s = { supported: 0, gap: 0, needs_change: 0, info: 0 };
  for (const f of findings) {
    if (f.status.startsWith("supported")) s.supported++;
    else if (f.status === "gap") s.gap++;
    else if (f.status === "needs-change") s.needs_change++;
    else s.info++;
  }
  return s;
}

export async function scan(root: string): Promise<Report> {
  const refs: FileRef[] = [];
  await collect(root, "", refs);
  refs.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const findings: Finding[] = [];
  const crons: CronCall[] = [];
  let filesScanned = 0;
  for (const ref of refs) {
    const { size } = await Deno.stat(ref.abs);
    if (size > MAX_BYTES) continue;
    const text = await Deno.readTextFile(ref.abs);
    filesScanned++;
    findings.push(...scanText(ref.rel, text));
    if (text.includes("Deno.cron(")) crons.push(...extractCrons(ref.rel, text));
  }
  findings.sort((
    a,
    b,
  ) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));

  return {
    root,
    files_scanned: filesScanned,
    findings,
    crons,
    summary: summarize(findings),
  };
}

const STATUS_ORDER: Status[] = [
  "gap",
  "needs-change",
  "info",
  "supported",
  "supported (always strong)",
];

export function toMarkdown(report: Report): string {
  if (report.findings.length === 0) {
    return `no Deno KV usage found (${report.files_scanned} files scanned in ${report.root})\n`;
  }
  const s = report.summary;
  const out: string[] = [
    `# Deno KV scan: ${report.root}`,
    "",
    `Files scanned: ${report.files_scanned}`,
    "",
    "| Status | Count |",
    "| --- | ---: |",
    `| needs-change | ${s.needs_change} |`,
    `| supported | ${s.supported} |`,
    `| info | ${s.info} |`,
  ];

  for (const status of STATUS_ORDER) {
    const group = report.findings.filter((f) => f.status === status);
    if (group.length === 0) continue;
    out.push("", `## ${status}`, "");
    for (const f of group) {
      const hint = HINTS[f.feature] ? ` (suggest: ${HINTS[f.feature]})` : "";
      const snippet = f.snippet.replaceAll("`", "'");
      out.push(`- \`${stripControl(f.file)}:${f.line}\` ${f.feature}${hint}: \`${snippet}\``);
    }
  }
  if (report.crons.length) {
    out.push("", "## Deno.cron triggers", "", "For wrangler.jsonc (same as `kvport cron extract`):", "", "```json");
    out.push(JSON.stringify({ triggers: { crons: triggerCrons(report.crons) } }, null, 2), "```", "");
    for (const c of report.crons) {
      const where = `\`${stripControl(c.file)}:${c.line}\``;
      out.push(c.cron ? `- ${where} "${c.name}" → \`${c.cron}\`` : `- ${where} not converted: ${c.error}`);
      for (const w of c.warnings) out.push(`  - warning: ${w.replaceAll("`", "'")}`);
    }
  }
  return out.join("\n") + "\n";
}

function parseArgs(args: string[]): { root: string; json: boolean } | null {
  const json = args.includes("--json");
  const positional = args.filter((a) => a !== "--json");
  if (positional.length !== 1 || positional[0].startsWith("-")) return null;
  if (args.some((a) => a.startsWith("-") && a !== "--json")) return null;
  return { root: positional[0], json };
}

/** CLI entry, shared by `cli/scan.ts <dir>` and `cli/main.ts scan <dir>`. Returns the exit code. */
export async function scanMain(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  if (!parsed) {
    console.error("usage: deno run --allow-read cli/scan.ts <dir> [--json]");
    return 2;
  }
  let report: Report;
  try {
    report = await scan(parsed.root);
  } catch (err) {
    console.error(
      `scan failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 2;
  }
  console.log(
    parsed.json ? JSON.stringify(report, null, 2) : toMarkdown(report),
  );
  return 0;
}

if (import.meta.main) Deno.exit(await scanMain(Deno.args));
