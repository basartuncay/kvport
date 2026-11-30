// kvport cron extract <entry>: prints wrangler `triggers.crons` for the Deno.cron calls reachable from <entry>
// (a file, following relative imports, or a directory). Read-only, like scan: nothing is imported or run.
import { dirname, join, resolve } from "node:path";
import { type CronCall, extractCrons, FREE_PLAN_CRONS, stripControl, triggerCrons } from "./cron_extract.ts";
import { collect, MAX_BYTES } from "./scan.ts";

const IMPORT =
  /(?:import|export)\s[^"';]*?["'](\.{1,2}\/[^"']+)["']|import\s*["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;

/** File text, or null for a file over the size cap scan uses (a huge file is skipped, not read into memory). */
async function readCapped(abs: string): Promise<string | null> {
  return (await Deno.stat(abs)).size > MAX_BYTES ? null : await Deno.readTextFile(abs);
}

/**
 * The entry file and every file it reaches through relative imports, in visit order. Only files whose real path lies
 * inside the entry's directory are read: an import or symlink pointing out of the project is not followed.
 */
async function reachable(entry: string): Promise<string[]> {
  const first = await Deno.realPath(entry).catch(() => {
    throw new Error(`cannot read ${entry}`);
  });
  const root = dirname(first) + "/";
  const seen = new Set<string>();
  const todo = [first];
  while (todo.length) {
    let f: string;
    let text: string | null;
    try {
      f = await Deno.realPath(todo.shift()!);
      if (seen.has(f) || !f.startsWith(root)) continue;
      text = await readCapped(f);
      if (text === null) continue;
    } catch {
      continue; // e.g. a bare ".js" import of a ".ts" file that does not exist
    }
    seen.add(f);
    for (const m of text.matchAll(IMPORT)) todo.push(join(dirname(f), m[1] ?? m[2] ?? m[3]));
  }
  if (!seen.has(first)) throw new Error(`cannot read ${entry}`);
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
    const found = await reachable(root);
    const dir = dirname(found[0]) + "/";
    files = found.map((abs) => ({ abs, rel: abs.slice(dir.length) }));
  }
  const calls: CronCall[] = [];
  for (const f of files) {
    const text = await readCapped(f.abs);
    if (text !== null) calls.push(...extractCrons(f.rel, text));
  }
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
    const where = `${stripControl(c.file)}:${c.line}`;
    console.error(c.cron ? `${where} "${c.name}" -> ${c.cron}` : `error: ${where}${c.name ? ` "${c.name}"` : ""}: ${c.error}`);
    for (const w of c.warnings) console.error(`warning: ${where} ${w}`);
  }
  if (crons.length > FREE_PLAN_CRONS) {
    console.error(`warning: ${crons.length} triggers; Workers Free allows ${FREE_PLAN_CRONS} Cron Triggers per account`);
  }
  if (calls.length === 0) console.error("no Deno.cron calls found");
  return calls.some((c) => c.error) ? 1 : 0;
}
