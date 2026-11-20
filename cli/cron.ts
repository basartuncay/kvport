// kvport cron extract <entry>: prints wrangler `triggers.crons` for the Deno.cron calls reachable from <entry>
// (a file, following relative imports, or a directory). Read-only, like scan: nothing is imported or run.
import { dirname, join, resolve } from "node:path";
import { type CronCall, extractCrons, FREE_PLAN_CRONS, triggerCrons } from "./cron_extract.ts";
import { collect } from "./scan.ts";

const IMPORT = /(?:import|export)\s[^"';]*?["'](\.{1,2}\/[^"']+)["']|import\s*["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;

/** The entry file and every file it reaches through relative imports, in visit order. */
async function reachable(entry: string): Promise<string[]> {
  const seen = new Set<string>();
  const todo = [resolve(entry)];
  while (todo.length) {
    const f = todo.shift()!;
    if (seen.has(f)) continue;
    let text: string;
    try {
      text = await Deno.readTextFile(f);
    } catch {
      if (f === resolve(entry)) throw new Error(`cannot read ${entry}`);
      continue; // e.g. a bare ".js" import of a ".ts" file that does not exist
    }
    seen.add(f);
    for (const m of text.matchAll(IMPORT)) todo.push(join(dirname(f), m[1] ?? m[2] ?? m[3]));
  }
  return [...seen];
}

export async function extractEntry(entry: string): Promise<CronCall[]> {
  const root = resolve(entry);
  let files: { abs: string; rel: string }[];
  if ((await Deno.stat(root)).isDirectory) {
    files = [];
    await collect(root, "", files);
    files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  } else {
    files = (await reachable(root)).map((abs) => ({ abs, rel: abs.startsWith(dirname(root) + "/") ? abs.slice(dirname(root).length + 1) : abs }));
  }
  const calls: CronCall[] = [];
  for (const f of files) calls.push(...extractCrons(f.rel, await Deno.readTextFile(f.abs)));
  return calls;
}

/** Returns the exit code: 1 when a call could not be converted. */
export async function cronMain(args: string[]): Promise<number> {
  if (args[0] !== "extract" || args.length !== 2 || args[1].startsWith("-")) {
    console.error("usage: kvport cron extract <entry file or directory>");
    return 2;
  }
  const calls = await extractEntry(args[1]);
  const crons = triggerCrons(calls);
  console.log(JSON.stringify({ triggers: { crons } }, null, 2));
  for (const c of calls) {
    const where = `${c.file}:${c.line}`;
    console.error(c.cron ? `${where} "${c.name}" -> ${c.cron}` : `error: ${where}${c.name ? ` "${c.name}"` : ""}: ${c.error}`);
    for (const w of c.warnings) console.error(`warning: ${where} ${w}`);
  }
  if (crons.length > FREE_PLAN_CRONS) {
    console.error(`warning: ${crons.length} triggers; Workers Free allows ${FREE_PLAN_CRONS} Cron Triggers per account`);
  }
  if (calls.length === 0) console.error("no Deno.cron calls found");
  return calls.some((c) => c.error) ? 1 : 0;
}
