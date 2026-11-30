// Deno.cron schedules, names and backoff checks, ported from Deno 2.9.8 ext/cron (01_cron.ts, lib.rs, local.rs, cron.rs).
// No Workers or Deno APIs here: the CLI (Deno) and the runtime (workerd) both import it. See docs/cron.md.

export type CronScheduleExpression = number | { exact: number | number[] } | {
  start?: number;
  end?: number;
  every?: number;
};

export interface CronSchedule {
  minute?: CronScheduleExpression;
  hour?: CronScheduleExpression;
  dayOfMonth?: CronScheduleExpression;
  month?: CronScheduleExpression;
  dayOfWeek?: CronScheduleExpression;
}

export const MAX_CRON_NAME = 64;
export const MAX_CRON_BACKOFF_INTERVALS = 5;
export const MAX_CRON_BACKOFF_INTERVAL = 3_600_000;

/** Deno's formatToCronSchedule, same output and errors. */
function formatExpr(value?: CronScheduleExpression): string {
  if (value === undefined) return "*";
  if (typeof value === "number") return String(value);
  if ("exact" in value && value.exact !== undefined) {
    return typeof value.exact === "number" ? String(value.exact) : value.exact.join(",");
  }
  const { start, end, every } = value as { start?: number; end?: number; every?: number };
  if (start !== undefined && end !== undefined && every !== undefined) return `${start}-${end}/${every}`;
  if (start !== undefined && end !== undefined) return `${start}-${end}`;
  if (start !== undefined && every !== undefined) return `${start}/${every}`;
  if (start !== undefined) return `${start}/1`;
  if (end === undefined && every !== undefined) return `*/${every}`;
  throw new TypeError(`Invalid cron schedule: start=${start}, end=${end}, every=${every}`);
}

/** Deno's parseScheduleToString: a string passes through; the object form fills unset smaller units with 0 (or day 1). */
export function scheduleToString(schedule: string | CronSchedule): string {
  if (typeof schedule === "string") return schedule;
  let { minute, hour, dayOfMonth, month, dayOfWeek } = schedule;
  if (minute !== undefined) {
    // nothing to fill
  } else if (hour !== undefined) {
    minute = 0;
  } else if (dayOfMonth !== undefined || dayOfWeek !== undefined) {
    minute = 0;
    hour = 0;
  } else if (month !== undefined) {
    minute = 0;
    hour = 0;
    dayOfMonth = 1;
  }
  return [minute, hour, dayOfMonth, month, dayOfWeek].map(formatExpr).join(" ");
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

type Field = { min: number; max: number; maxStep: number; value?: (s: string) => number };
const num = (s: string, min: number, max: number): number => {
  if (!/^\d{1,2}$/.test(s) || +s < min || +s > max) throw new TypeError("Invalid cron schedule");
  return +s;
};
const MONTH: Field["value"] = (s) => MONTHS.includes(s.toUpperCase()) ? MONTHS.indexOf(s.toUpperCase()) + 1 : num(s, 1, 12);
// Deno 2.9.8 (saffron compat): numeric weekdays are 1 = Sunday .. 7 = Saturday, names SUN..SAT. Returns 0..6.
const WEEKDAY: Field["value"] = (s) => DAYS.includes(s.toUpperCase()) ? DAYS.indexOf(s.toUpperCase()) : num(s, 1, 7) - 1;
const FIELDS: Field[] = [
  { min: 0, max: 59, maxStep: 59 },
  { min: 0, max: 23, maxStep: 23 },
  { min: 1, max: 31, maxStep: 30 },
  { min: 1, max: 12, maxStep: 11, value: MONTH },
  { min: 0, max: 6, maxStep: 6, value: WEEKDAY },
];

/** Returns the wraparound ranges (start > end) found; throws on anything Deno's parser rejects. */
function parseField(input: string, f: Field): string[] {
  if (input === "*") return [];
  const value = f.value ?? ((s: string) => num(s, f.min, f.max));
  const wraps: string[] = [];
  for (const part of input.split(",")) {
    if (part === "") throw new TypeError("Invalid cron schedule");
    const slash = part.indexOf("/");
    const base = slash < 0 ? part : part.slice(0, slash);
    if (slash >= 0) num(part.slice(slash + 1), 1, f.maxStep);
    if (base === "*") continue;
    const dash = base.indexOf("-");
    if (dash < 0) value(base);
    else if (value(base.slice(0, dash)) > value(base.slice(dash + 1))) wraps.push(part);
  }
  return wraps;
}

function parseDayOfMonth(input: string): string[] {
  if (input === "L" || input === "LW") return [];
  if (input.startsWith("L-")) return num(input.slice(2).replace(/W$/, ""), 1, 30), [];
  if (input.endsWith("W")) return num(input.slice(0, -1), 1, 31), [];
  return parseField(input, FIELDS[2]);
}

function parseDayOfWeek(input: string): string[] {
  if (input === "L") return [];
  if (input.endsWith("L")) return WEEKDAY!(input.slice(0, -1)), [];
  const hash = input.indexOf("#");
  if (hash >= 0) return WEEKDAY!(input.slice(0, hash)), num(input.slice(hash + 1), 1, 5), [];
  return parseField(input, FIELDS[4]);
}

/**
 * Validates a 5-field cron string as Deno does (`TypeError: Invalid cron schedule`) and returns it normalised to single
 * spaces, plus notes where Cloudflare Cron Triggers may read it differently.
 */
export function parseCron(input: string): { cron: string; warnings: string[] } {
  if (typeof input !== "string" || input.trim() !== input || /[^\S \t]/.test(input)) {
    throw new TypeError("Invalid cron schedule");
  }
  const f = input.split(/[ \t]/).filter((s) => s !== "");
  if (f.length !== 5) throw new TypeError("Invalid cron schedule");
  const wraps = [
    ...parseField(f[0], FIELDS[0]),
    ...parseField(f[1], FIELDS[1]),
    ...parseDayOfMonth(f[2]),
    ...parseField(f[3], FIELDS[3]),
    ...parseDayOfWeek(f[4]),
  ];
  const cron = f.join(" ");
  const warnings: string[] = [];
  for (const w of wraps) {
    // Deno's unstepped wraparound adds the value before the start; a stepped one starts at the literal start (cron.rs stepped_bits)
    const deno = w.includes("/") ? "" : "Deno also matches the value just before its start; ";
    warnings.push(`${cron}: wraparound range '${w}' (${deno}Cloudflare's handling is not documented)`);
  }
  if (f[2] !== "*" && f[4] !== "*") {
    warnings.push(
      `${cron}: day-of-month and day-of-week are both set (Deno runs when either matches; Cloudflare does not document this case)`,
    );
  }
  if (f[4] === "L") warnings.push(`${cron}: 'L' alone in day-of-week means Saturday in Deno; write SAT instead`);
  else if (/[LW#]/.test(f[2].replace(/^\*$/, "")) || /[L#]/.test(f[4])) {
    warnings.push(`${cron}: L/W/# forms were not compared with Cloudflare; check the next run times after deploying`);
  }
  return { cron, warnings };
}

/** Comparable form of a cron string: single spaces, upper case. Used to match `event.cron` to registrations. */
export const normalizeCron = (s: string) => s.trim().split(/\s+/).join(" ").toUpperCase();

/** Deno's validate_cron_name. */
export function checkCronName(name: unknown): asserts name is string {
  if (name === undefined) {
    throw new TypeError("Cannot create cron job, a unique name is required: received 'undefined'");
  }
  const s = String(name);
  if (s.length > MAX_CRON_NAME) throw new TypeError(`Cron name cannot exceed 64 characters: current length ${s.length}`);
  if (!/^[A-Za-z0-9_\-\t\n\f\r ]*$/.test(s)) {
    throw new TypeError(
      "Invalid cron name: only alphanumeric characters, whitespace, hyphens, and underscores are allowed",
    );
  }
}

/** Deno's validate_backoff_schedule: at most 5 intervals of 0 to 3 600 000 ms. */
export function checkCronBackoff(b: unknown): number[] {
  if (b === undefined) return [];
  if (
    !Array.isArray(b) || b.length > MAX_CRON_BACKOFF_INTERVALS ||
    !b.every((x) => Number.isInteger(x) && x >= 0 && x <= MAX_CRON_BACKOFF_INTERVAL)
  ) {
    throw new TypeError("Invalid backoff schedule");
  }
  return b;
}
