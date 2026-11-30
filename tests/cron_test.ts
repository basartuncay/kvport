// Deno.cron schedule conversion and validation, checked against real Deno.cron (the oracle), plus `kvport cron extract`.
import assert from "node:assert/strict";
import { checkCronBackoff, checkCronName, type CronSchedule, parseCron, scheduleToString } from "../src/cron_schedule.ts";
import { extractCrons, stripControl, triggerCrons } from "../cli/cron_extract.ts";
import { extractEntry } from "../cli/cron.ts";

const FIX = `${import.meta.dirname}/fixtures/cron`;
const CLI = `${import.meta.dirname}/../cli/main.ts`;

// Deno object form -> cron string (rules from Deno 2.9.8 ext/cron/01_cron.ts parseScheduleToString).
const TABLE: [CronSchedule, string][] = [
  [{}, "* * * * *"],
  [{ minute: 5 }, "5 * * * *"],
  [{ minute: { every: 15 } }, "*/15 * * * *"],
  [{ hour: { every: 6 } }, "0 */6 * * *"],
  [{ hour: 3 }, "0 3 * * *"],
  [{ hour: { exact: [1, 13] } }, "0 1,13 * * *"],
  [{ minute: { exact: 30 }, hour: 2 }, "30 2 * * *"],
  [{ dayOfMonth: 1 }, "0 0 1 * *"],
  [{ dayOfWeek: 2 }, "0 0 * * 2"],
  [{ dayOfWeek: { start: 2, end: 6 } }, "0 0 * * 2-6"],
  [{ month: 6 }, "0 0 1 6 *"],
  [{ month: { start: 1, end: 12, every: 3 } }, "0 0 1 1-12/3 *"],
  [{ minute: { start: 10 } }, "10/1 * * * *"],
  [{ minute: { start: 10, every: 20 } }, "10/20 * * * *"],
  [{ minute: { start: 0, end: 30 } }, "0-30 * * * *"],
  [{ hour: 12, dayOfWeek: 2 }, "0 12 * * 2"],
  [{ minute: 0, month: 2 }, "0 * * 2 *"],
];

Deno.test("object form converts to the cron string Deno builds", () => {
  for (const [obj, str] of TABLE) assert.equal(scheduleToString(obj), str, JSON.stringify(obj));
});

Deno.test("object form errors match Deno's message", () => {
  assert.throws(() => scheduleToString({ minute: { end: 5 } }), {
    name: "TypeError",
    message: "Invalid cron schedule: start=undefined, end=5, every=undefined",
  });
});

/** True if real Deno.cron accepts the arguments (registered with an aborted-later signal, never run). */
function denoAccepts(name: string, schedule: string | CronSchedule, backoffSchedule?: number[]): string {
  const ac = new AbortController();
  try {
    Deno.cron(name, schedule, { backoffSchedule, signal: ac.signal }, () => {});
    return "ok";
  } catch (e) {
    return (e as Error).message;
  } finally {
    ac.abort();
  }
}
function oursAccepts(name: string, schedule: string | CronSchedule, backoff?: number[]): string {
  try {
    checkCronName(name);
    parseCron(scheduleToString(schedule));
    checkCronBackoff(backoff);
    return "ok";
  } catch (e) {
    return (e as Error).message;
  }
}

// Valid and invalid strings, including Deno's own parser test lists (ext/cron/cron.rs).
const STRINGS = [
  "* * * * *",
  "0-30/5 1,2,3 1/3 jan-mar mon-fri",
  "5/10 8-18 * * *",
  "59-0 23-0 31-1 12-1 *",
  "0 0 L * *",
  "0 0 LW * *",
  "0 0 L-30W * *",
  "0 0 1W * *",
  "0 0 * * 7L",
  "0 0 * * MON#2",
  "0 9 * * SAT-SUN",
  "*/45 * * * *",
  "0\t0 * * *",
  "0  0 * * *",
  "0 0 * * 1-7",
  "0 0 * * sun",
  "0 0 1,15 * *",
  "0 0 * DEC *",
  "",
  " * * * * *",
  "* * * * * ",
  "*\n* * * *",
  "* * * *",
  "* * * * * *",
  "m * * * *",
  "*/0 * * * *",
  "*/60 * * * *",
  "* 24 * * *",
  "* * 0 * *",
  "* * 32 * *",
  "* * ? * *",
  "* * * 0 *",
  "* * * 13 *",
  "* * * * 0",
  "* * * * 8",
  "0 0 L-0 * *",
  "0 0 L-31W * *",
  "0 0 * * MON#0",
  "0 0 * * MON#6",
  "0 0 * * MON,TUE#2",
  "1,,2 * * * *",
  "001 * * * *",
  "0 0 * * L",
  "0 0 * * 0-6",
  "1-60 * * * *",
  "0 0 * * MON-",
];

Deno.test("cron strings: accepted or rejected exactly as Deno.cron does", () => {
  for (const s of STRINGS) {
    const d = denoAccepts("probe", s);
    const o = oursAccepts("probe", s);
    assert.equal(o === "ok", d === "ok", `${JSON.stringify(s)}: deno=${d} ours=${o}`);
  }
});

Deno.test("object forms, names and backoff: same verdict and message as Deno.cron", () => {
  const cases: [string, string | CronSchedule, number[]?][] = [
    ...TABLE.map(([o]) => ["probe", o] as [string, CronSchedule]),
    ["probe", { dayOfWeek: 0 }],
    ["probe", { minute: 60 }],
    ["probe", { minute: { exact: [] } }],
    ["probe", { minute: { end: 5 } }],
    ["a".repeat(64), "* * * * *"],
    ["a".repeat(65), "* * * * *"],
    ["has space_and-dash", "* * * * *"],
    ["dot.name", "* * * * *"],
    ["ü", "* * * * *"],
    ["", "* * * * *"],
    ["probe", "* * * * *", []],
    ["probe", "* * * * *", [0, 3_600_000]],
    ["probe", "* * * * *", [3_600_001]],
    ["probe", "* * * * *", [1, 2, 3, 4, 5]],
    ["probe", "* * * * *", [1, 2, 3, 4, 5, 6]],
  ];
  for (const [n, s, b] of cases) {
    assert.equal(oursAccepts(n, s, b), denoAccepts(n, s, b), `${n.slice(0, 10)} ${JSON.stringify(s)} ${b}`);
  }
});

Deno.test("parseCron normalises whitespace and warns where Cloudflare may differ", () => {
  assert.deepEqual(parseCron("0  9\t* * *"), { cron: "0 9 * * *", warnings: [] });
  assert.match(parseCron("0 9 * * SAT-SUN").warnings[0], /wraparound range 'SAT-SUN' \(Deno also matches the value just before/);
  // stepped wraparound: Deno starts at the literal start value, so no extra value is claimed
  assert.deepEqual(parseCron("50-10/5 * * * *").warnings, [
    "50-10/5 * * * *: wraparound range '50-10/5' (Cloudflare's handling is not documented)",
  ]);
  assert.match(parseCron("0 0 13 * FRI").warnings[0], /both set/);
  assert.match(parseCron("0 0 * * L").warnings[0], /Saturday/);
  assert.match(parseCron("0 0 LW * *").warnings[0], /L\/W\/#/);
  assert.match(parseCron("0 0 * * MON#2").warnings[0], /L\/W\/#/);
  // numeric weekdays: Deno 2.9.8 and Cloudflare both use 1 = Sunday .. 7 = Saturday, so no warning
  assert.deepEqual(parseCron("0 0 * * 1-7").warnings, []);
});

Deno.test("extractCrons reads literals only, across lines and comments", () => {
  const src = [
    'Deno.cron("a", "0 * * * *", () => {});',
    "Deno.cron(",
    "  'b', // name",
    "  { hour: { every: 6 }, }, /* object */",
    "  { backoffSchedule: [1000] },",
    "  () => {},",
    ");",
    "Deno.cron(name, '* * * * *', f);",
    "Deno.cron(`t${x}`, '* * * * *', f);",
    'Deno.cron("c", "* * * * 0", f);',
    'Deno.cron("d.e", "* * * * *", f);',
    'Deno.cron("f", { ...base }, f);',
    '// Deno.cron("commented", "* * * * *", f);',
    'const s = "Deno.cron(x"; /* Deno.cron("block", "* * * * *", f) */',
    'cron.register("moved", "1 * * * *", f);',
  ].join("\n");
  const calls = extractCrons("x.ts", src);
  assert.deepEqual(calls.map((c) => [c.line, c.name, c.cron ?? c.error]), [
    [1, "a", "0 * * * *"],
    [2, "b", "0 */6 * * *"],
    [8, undefined, "name or schedule is not a literal; write the trigger by hand"],
    [9, undefined, "name or schedule is not a literal; write the trigger by hand"],
    [10, "c", "Invalid cron schedule"],
    [11, "d.e", "Invalid cron name: only alphanumeric characters, whitespace, hyphens, and underscores are allowed"],
    [12, "f", "name or schedule is not a literal; write the trigger by hand"],
    [15, "moved", "1 * * * *"],
  ]);
  assert.deepEqual(triggerCrons(calls), ["0 * * * *", "0 */6 * * *", "1 * * * *"]);
});

Deno.test("extract from an entry file follows relative imports only", async () => {
  const calls = await extractEntry(`${FIX}/main.ts`);
  assert.deepEqual(calls.map((c) => `${c.file}:${c.line} ${c.name} ${c.cron ?? "-"}`), [
    "jobs/cleanup.ts:1 cleanup old data 0 * * * *",
    "jobs/cleanup.ts:2 every-6h 0 */6 * * *",
    "jobs/sync.ts:2 sync 0 * * * *",
    "jobs/sync.ts:3 weekend 0 9 * * SAT-SUN",
    "jobs/sync.ts:4 dynamic -",
  ]);
  const dir = await extractEntry(FIX);
  assert.equal(dir.some((c) => c.name === "not imported"), true);
});

Deno.test("extract does not follow imports or symlinks out of the entry's directory", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${tmp}/app`);
    await Deno.writeTextFile(`${tmp}/outside.ts`, 'Deno.cron("outside", "0 * * * *", () => {});');
    await Deno.symlink(`${tmp}/outside.ts`, `${tmp}/app/link.ts`);
    await Deno.writeTextFile(
      `${tmp}/app/main.ts`,
      'import "../outside.ts";\nimport "./link.ts";\nDeno.cron("inside", "1 * * * *", () => {});',
    );
    const calls = await extractEntry(`${tmp}/app/main.ts`);
    assert.deepEqual(calls.map((c) => `${c.file} ${c.name}`), ["main.ts inside"]);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("extract: a __proto__ key stays plain data even where Object.prototype.__proto__ exists", async () => {
  // Deno removes the __proto__ setter by default; --unstable-unsafe-proto restores it, as in other runtimes
  const code = `import { extractCrons } from ${JSON.stringify(new URL("../cli/cron_extract.ts", import.meta.url).href)};
    console.log(extractCrons("x.ts", 'Deno.cron("p", { __proto__: { minute: 5 } }, f);')[0].cron);`;
  const o = await new Deno.Command(Deno.execPath(), { args: ["eval", "--unstable-unsafe-proto", code], stdout: "piped", stderr: "piped" })
    .output();
  assert.equal(new TextDecoder().decode(o.stdout).trim(), "* * * * *");
});

Deno.test("extract skips files over 2 MiB, imported or in a directory", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    const big = 'Deno.cron("big", "0 * * * *", () => {});\n' + " ".repeat(2 * 1024 * 1024);
    await Deno.writeTextFile(`${tmp}/big.ts`, big);
    await Deno.writeTextFile(`${tmp}/main.ts`, 'import "./big.ts";\nDeno.cron("small", "1 * * * *", () => {});');
    assert.deepEqual((await extractEntry(`${tmp}/main.ts`)).map((c) => c.name), ["small"]);
    assert.deepEqual((await extractEntry(tmp)).map((c) => c.name), ["small"]);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("extract: control characters in a cron name are not printed", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${tmp}/a.ts`, 'Deno.cron("a\x1b[31mred\x07", "0 * * * *", () => {});');
    const calls = await extractEntry(`${tmp}/a.ts`);
    assert.equal(calls[0].name, "a[31mred");
    const o = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", CLI, "cron", "extract", `${tmp}/a.ts`],
      stdout: "piped",
      stderr: "piped",
    })
      .output();
    // deno-lint-ignore no-control-regex
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f]/.test(new TextDecoder().decode(o.stderr)), false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("CLI: cron extract prints triggers.crons JSON, notes on stderr, exit 1 on unconverted calls", async () => {
  const run = async (...args: string[]) => {
    const o = await new Deno.Command(Deno.execPath(), { args: ["run", "-A", CLI, ...args], stdout: "piped", stderr: "piped" })
      .output();
    return { code: o.code, out: new TextDecoder().decode(o.stdout), err: new TextDecoder().decode(o.stderr) };
  };
  const r = await run("cron", "extract", `${FIX}/main.ts`);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.out), { triggers: { crons: ["0 * * * *", "0 */6 * * *", "0 9 * * SAT-SUN"] } });
  assert.match(r.err, /jobs\/cleanup\.ts:2 "every-6h" -> 0 \*\/6 \* \* \*/);
  assert.match(r.err, /warning: jobs\/sync\.ts:3 .*wraparound/);
  assert.match(r.err, /error: jobs\/sync\.ts:4 "dynamic"/);
  const ok = await run("cron", "extract", `${FIX}/jobs/cleanup.ts`);
  assert.equal(ok.code, 0);
  assert.equal((await run("cron")).code, 2);
  assert.equal((await run("cron", "extract")).code, 2);
});

Deno.test("extract: control characters in an error message are removed", () => {
  const calls = extractCrons("a.ts", 'Deno.cron("a", { minute: { end: "\x1b[31m\u202e" } }, () => {});');
  assert.equal(calls[0].cron, undefined);
  assert.match(calls[0].error!, /^Invalid cron schedule: .*\[31m/); // the scanned value is in the message, without its controls
  // deno-lint-ignore no-control-regex
  assert.equal(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(calls[0].error!), false);
});

Deno.test("extract: C1 and bidirectional controls are stripped", () => {
  assert.equal(stripControl("a\x9bb\u202ec\u2066d\u2069e\tf"), "abcde\tf");
});

Deno.test("extract: control characters in file paths are not printed", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${tmp}/d`);
    await Deno.writeTextFile(`${tmp}/d/a\x1b[31mred.ts`, 'Deno.cron("x", "0 * * * *", () => {});');
    const o = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", CLI, "cron", "extract", tmp],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const err = new TextDecoder().decode(o.stderr);
    assert.match(err, /d\/a\[31mred\.ts:1/);
    // deno-lint-ignore no-control-regex
    assert.equal(/[\x00-\x08\x0b-\x1f\x7f]/.test(err), false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("extract: line numbers are tracked without quadratic work (20,000 calls)", () => {
  const n = 20000;
  const text = Array.from({ length: n }, (_, i) => `Deno.cron("j${i}", "0 * * * *", () => {});`).join("\n");
  const t0 = performance.now();
  const calls = extractCrons("big.ts", text);
  assert.ok(performance.now() - t0 < 2000);
  assert.equal(calls.length, n);
  for (const i of [0, n / 2, n - 1]) assert.equal(calls[i].line, i + 1);
});
