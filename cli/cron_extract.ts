// Static extraction of Deno.cron(name, schedule, ...) calls from source text. Scanned code is never imported or run:
// only string, number, array and object literals are read; anything else is reported as not static.
import { checkCronName, parseCron, scheduleToString } from "../src/cron_schedule.ts";

export interface CronCall {
  file: string;
  line: number;
  name?: string;
  /** Trigger string for wrangler `triggers.crons`, when name and schedule are literals and valid. */
  cron?: string;
  error?: string;
  warnings: string[];
}

class NotStatic extends Error {}

/** Scanned code is untrusted: drop control characters (ANSI escapes) before text from it reaches a terminal. Keeps tab and newline. */
// deno-lint-ignore no-control-regex -- matching control characters is the point
export const stripControl = (s: string) => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");

/** Reads one JS literal at `s[i]`; returns [value, index after it]. */
function literal(s: string, i: number): [unknown, number] {
  i = skip(s, i);
  const c = s[i];
  if (c === '"' || c === "'" || c === "`") {
    let out = "";
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === "\\") {
        const e = s[++j];
        out += e === "n" ? "\n" : e === "t" ? "\t" : e;
      } else if (c === "`" && s.startsWith("${", j)) {
        throw new NotStatic();
      } else if (s[j] === c) {
        return [out, j + 1];
      } else out += s[j];
    }
    throw new NotStatic();
  }
  const n = /^-?\d+(\.\d+)?/.exec(s.slice(i, i + 32));
  if (n) return [Number(n[0]), i + n[0].length];
  if (c === "[" || c === "{") {
    const arr = c === "[";
    const out: Record<string, unknown> | unknown[] = arr ? [] : Object.create(null); // a "__proto__" key stays plain data
    i = skip(s, i + 1);
    while (s[i] !== (arr ? "]" : "}")) {
      if (arr) {
        const [v, j] = literal(s, i);
        (out as unknown[]).push(v);
        i = j;
      } else {
        const id = /^[A-Za-z_$][\w$]*/.exec(s.slice(i, i + 64));
        let key: string;
        if (id) [key, i] = [id[0], i + id[0].length];
        else [key, i] = literal(s, i) as [string, number];
        i = skip(s, i);
        if (s[i] !== ":") throw new NotStatic(); // shorthand or spread
        const [v, j] = literal(s, i + 1);
        (out as Record<string, unknown>)[key] = v;
        i = j;
      }
      i = skip(s, i);
      if (s[i] === ",") i = skip(s, i + 1);
      else if (s[i] !== (arr ? "]" : "}")) throw new NotStatic();
    }
    return [out, i + 1];
  }
  throw new NotStatic();
}

/** Skips whitespace and comments. */
function skip(s: string, i: number): number {
  for (;;) {
    while (/\s/.test(s[i] ?? "")) i++;
    if (s.startsWith("//", i)) i = s.indexOf("\n", i) < 0 ? s.length : s.indexOf("\n", i);
    else if (s.startsWith("/*", i)) i = s.indexOf("*/", i) < 0 ? s.length : s.indexOf("*/", i) + 2;
    else return i;
  }
}

/**
 * Blanks out comments (keeping newlines and offsets) so commented-out calls are not reported. `code` also blanks
 * string contents, so only real calls match; literals are then read from `text`.
 */
// shortcut: no regex literals or nested template literals inside `${}`; a quote in one can shift the string state.
// Upgrade to a real tokenizer if apps hit it (the call is then reported as not converted or missed, never run).
function blank(s: string): { text: string; code: string } {
  let text = "", code = "", q = "";
  const add = (t: string, c: string) => {
    text += t;
    code += c;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && i + 1 < s.length) add(c + s[++i], "  ");
      else add(c, c === q ? c : c === "\n" ? c : " ");
      if (c === q) q = "";
    } else if (c === '"' || c === "'" || c === "`") {
      q = c;
      add(c, c);
    } else if (s.startsWith("//", i) || s.startsWith("/*", i)) {
      const line = s[i + 1] === "/";
      const end = line ? s.indexOf("\n", i) : s.indexOf("*/", i);
      const stop = end < 0 ? s.length : line ? end : end + 2;
      const sp = s.slice(i, stop).replace(/[^\n]/g, " ");
      add(sp, sp);
      i = stop - 1;
    } else add(c, c);
  }
  return { text, code };
}

/** Deno.cron(...) calls, and cron.register(...) calls of code already moved to kvport. */
export function extractCrons(file: string, text: string): CronCall[] {
  const out: CronCall[] = [];
  const { text: src, code } = blank(text);
  text = src;
  let line = 1, last = 0; // line of the previous match: count only the newlines since then (not from the start each time)
  for (const m of code.matchAll(/(?:Deno\.cron|\bcron\.register)\(/g)) {
    for (let p = text.indexOf("\n", last); p >= 0 && p < m.index!; p = text.indexOf("\n", p + 1)) line++;
    last = m.index!;
    const call: CronCall = { file, line, warnings: [] };
    out.push(call);
    let i = m.index! + m[0].length;
    try {
      const [name, j] = literal(text, i);
      i = skip(text, j);
      if (typeof name !== "string" || text[i] !== ",") throw new NotStatic();
      call.name = stripControl(name);
      checkCronName(name);
      const [schedule] = literal(text, i + 1);
      if (typeof schedule !== "string" && (typeof schedule !== "object" || Array.isArray(schedule))) {
        throw new TypeError("Invalid cron schedule");
      }
      const r = parseCron(scheduleToString(schedule as string));
      call.cron = r.cron;
      call.warnings = r.warnings;
    } catch (e) {
      call.error = e instanceof NotStatic
        ? "name or schedule is not a literal; write the trigger by hand"
        : stripControl((e as Error).message);
    }
  }
  return out;
}

/** Unique trigger strings in first-seen order (Cloudflare calls one scheduled() per trigger; dispatch runs every job on it). */
export function triggerCrons(calls: CronCall[]): string[] {
  return [...new Set(calls.flatMap((c) => (c.cron ? [c.cron] : [])))];
}

/** Workers Free allows 5 Cron Triggers per account (developers.cloudflare.com/workers/platform/limits). */
export const FREE_PLAN_CRONS = 5;
