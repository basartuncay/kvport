import assert from "node:assert/strict";
import { type Report, scan, toMarkdown } from "../cli/scan.ts";

const FIXTURES = `${import.meta.dirname}/fixtures/scan`;
const CLI = `${import.meta.dirname}/../cli/scan.ts`;

// Hand-checked against tests/fixtures/scan. Format: file:line feature status.
const EXPECTED = [
  "app/atomic.ts:2 atomic supported",
  "app/atomic.ts:3 check supported",
  "app/atomic.ts:4 sum/min/max supported",
  "app/atomic.ts:6 sum/min/max supported",
  "app/atomic.ts:7 sum/min/max supported",
  "app/cron.ts:1 Deno.cron needs-change",
  "app/main.ts:1 Deno.openKv needs-change",
  "app/main.ts:2 expireIn supported",
  "app/main.ts:3 KvU64 supported",
  "app/main.ts:4 list supported",
  "app/main.ts:5 getMany supported",
  "app/options.ts:1 consistency supported (always strong)",
  "app/queue.ts:1 enqueue supported",
  "app/queue.ts:2 listenQueue needs-change",
  "app/run.ts:1 unstable-kv info",
  "app/watch.ts:1 watch supported",
  "config/deno.json:2 unstable-kv info",
  "config/deno.jsonc:2 unstable-kv info",
];

function keys(report: Report): string[] {
  return report.findings.map((f) => `${f.file}:${f.line} ${f.feature} ${f.status}`);
}

async function runCli(args: string[]) {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-read", CLI, ...args],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "kvport-scan-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("reports every fixture feature with its expected status", async () => {
  const report = await scan(FIXTURES);
  assert.deepEqual(keys(report), EXPECTED);
});

Deno.test("counts files and findings per status", async () => {
  const report = await scan(FIXTURES);
  // 10 scanned: 8 under app/ plus 2 config files. node_modules, dist and docs/*.md are not counted.
  assert.equal(report.files_scanned, 10);
  assert.deepEqual(report.summary, {
    supported: 12,
    gap: 0,
    needs_change: 3,
    info: 3,
  });
});

Deno.test("skips node_modules, dist and non-source files", async () => {
  const report = await scan(FIXTURES);
  const skipped = report.findings.filter((f) => /^(node_modules|dist|docs)\//.test(f.file));
  assert.deepEqual(skipped, []);
});

Deno.test("a file without KV usage is scanned and yields no findings", async () => {
  const report = await scan(FIXTURES);
  assert.equal(report.findings.some((f) => f.file === "app/none.ts"), false);

  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/plain.ts`,
      "export const x = Math.min(1, 2);\n",
    );
    const clean = await scan(dir);
    assert.equal(clean.files_scanned, 1);
    assert.deepEqual(clean.findings, []);
    assert.deepEqual(clean.summary, {
      supported: 0,
      gap: 0,
      needs_change: 0,
      info: 0,
    });
  });
});

Deno.test("skips files over 2 MB and symlinks", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/ok.ts`,
      "const kv = await Deno.openKv();\n",
    );
    await Deno.writeTextFile(
      `${dir}/big.ts`,
      "Deno.openKv();\n" + " ".repeat(2 * 1024 * 1024),
    );
    await Deno.symlink(`${dir}/ok.ts`, `${dir}/link.ts`);
    const report = await scan(dir);
    assert.equal(report.files_scanned, 1);
    assert.deepEqual(keys(report), ["ok.ts:1 Deno.openKv needs-change"]);
  });
});

Deno.test("missing root is rejected", async () => {
  await assert.rejects(
    scan(`${FIXTURES}/does-not-exist`),
    Deno.errors.NotFound,
  );
});

Deno.test("--json output parses and matches the report", async () => {
  const report = await scan(FIXTURES);
  const res = await runCli([FIXTURES, "--json"]);
  assert.equal(res.code, 0);
  const parsed = JSON.parse(res.stdout) as Report;
  assert.equal(parsed.files_scanned, report.files_scanned);
  assert.deepEqual(parsed.summary, report.summary);
  assert.deepEqual(keys(parsed), EXPECTED);
});

Deno.test("default output is Markdown with a summary table and needs-change first", async () => {
  const res = await runCli([FIXTURES]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /\| needs-change \| 3 \|/);
  assert.match(res.stdout, /## needs-change\n/);
  assert.ok(res.stdout.indexOf("## needs-change") < res.stdout.indexOf("## supported"));
  assert.match(res.stdout, /`app\/queue\.ts:1`/);
});

Deno.test("bad arguments exit 2", async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli([FIXTURES, "--bogus"])).code, 2);
  assert.equal((await runCli([FIXTURES, "extra"])).code, 2);
});

Deno.test("a missing directory exits 2 with a message", async () => {
  const res = await runCli([`${FIXTURES}/nope`]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /scan failed/);
});

Deno.test("Deno.cron needs a change: no STOP banner, the wrangler triggers are printed", async () => {
  const report = await scan(FIXTURES);
  assert.deepEqual(report.crons.map((c) => [c.file, c.line, c.name, c.cron]), [["app/cron.ts", 1, "cleanup", "0 * * * *"]]);
  const md = toMarkdown(report);
  assert.equal(md.includes("STOP"), false);
  assert.match(md, /Deno\.cron \(suggest: cron\.register/);
  assert.match(md, /## Deno\.cron triggers[\s\S]*"crons": \[\n\s+"0 \* \* \* \*"\n\s+\]/);
  assert.match(md, /listenQueue.*suggest: move the handler into onQueue/);
});

Deno.test("control characters from scanned lines are not printed", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "Deno.openKv(); // \x1b[2J\x1b]0;pwned\x07 end\n");
    // deno-lint-ignore no-control-regex
    const control = /[\x00-\x08\x0b-\x1f\x7f]/;
    const report = await scan(dir);
    assert.equal(report.findings[0].snippet, "Deno.openKv(); // [2J]0;pwned end");
    assert.equal(control.test(toMarkdown(report)), false);
    const r = await runCli([dir]);
    assert.equal(control.test(r.stdout.replace(/\n/g, "")), false);
  });
});

Deno.test("a cron call that is not a literal is listed as not converted", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "Deno.cron('x', SCHED, f);\n");
    const md = toMarkdown(await scan(dir));
    assert.match(md, /`a\.ts:1` not converted: name or schedule is not a literal/);
  });
});

Deno.test("CLI prints one line when no Deno KV usage is found", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "export const x = 1;\n");
    const r = await runCli([dir]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^no Deno KV usage found/);
    assert.equal(r.stdout.trim().split("\n").length, 1);
  });
});

Deno.test("cli/main.ts scan prints the same report as cli/scan.ts", async () => {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-read", `${import.meta.dirname}/../cli/main.ts`, "scan", FIXTURES, "--json"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert.equal(out.code, 0);
  assert.deepEqual(keys(JSON.parse(new TextDecoder().decode(out.stdout)) as Report), EXPECTED);
});

Deno.test("finds calls with type arguments", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/a.ts`,
      "kv.watch<[Deno.KvU64]>([k]);\nkv.getMany<[A, B]>([k]);\nkv.list<Link>({ prefix: [] });\n",
    );
    assert.deepEqual(keys(await scan(dir)), [
      "a.ts:1 KvU64 supported",
      "a.ts:1 watch supported",
      "a.ts:2 getMany supported",
      "a.ts:3 list supported",
    ]);
  });
});

Deno.test("control characters in file paths and deno.json snippets are not printed", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(`${dir}/a\x1b[31mred.ts`, "Deno.openKv();\n");
    await Deno.writeTextFile(`${dir}/deno.json`, '{ "unstable": ["kv"], "x": "\x1b[2J" }\n');
    const report = await scan(dir);
    // deno-lint-ignore no-control-regex
    const control = /[\x00-\x08\x0b-\x1f\x7f]/;
    const md = toMarkdown(report);
    assert.equal(control.test(md.replace(/\n/g, "")), false);
    assert.match(md, /a\[31mred\.ts/);
    assert.equal(report.findings.some((f) => f.feature === "unstable-kv"), true);
    assert.equal(report.findings.some((f) => control.test(f.snippet)), false);
    assert.equal(JSON.stringify(report).includes("\\u001b[31mred.ts"), true); // JSON keeps the real path, escaped
  });
});
