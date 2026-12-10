// The automated phase and phases in general: the project's own commands, the ledger that skips
// unchanged tasks, needs, smoke tests against a served app, JUnit reports, and a failed phase
// stopping the next. Everything runs locally; no model is called.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { readJunit } from "../src/junit.js";
import { load } from "../src/load.js";
import { run, selectPhases } from "../src/run.js";
import { masterYaml, project, serve } from "./helpers.js";

const quiet = { log: () => {} };

function loaded(dir: string) {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}

/** A project with a src/ folder and the given automated block (and optional areas). */
function repo(automated: string, areas: Record<string, string> = {}, extra = "") {
  const dir = project(masterYaml("http://127.0.0.1:9", `${extra}automated:\n${automated}`), areas);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  return dir;
}

const scriptArea = `id: web\ntitle: Web\njourneys:\n  - id: j\n    steps:\n      - script: { run: "echo e2e ran" }\n`;

test("an unchanged task is cached; a change to its inputs runs it again", async () => {
  const dir = repo(`  tasks:\n    - { id: lint, run: "echo linted >> runs.log", inputs: ["src/**"] }\n    - { id: always, run: "echo always >> runs.log" }\n`);
  const p = loaded(dir);
  const statuses = async (o = {}) => (await run(p, { ...quiet, ...o })).records.map((r) => `${r.journey}:${r.status}`);

  assert.deepEqual(await statuses(), ["lint:passed", "always:passed"]);
  const second = await run(p, quiet);
  assert.deepEqual(second.records.map((r) => `${r.journey}:${r.status}`), ["lint:cached", "always:passed"]);
  assert.match(second.records[0].cachedFrom ?? "", /^sc-/);

  // Touching a file without changing it changes nothing; changing it does.
  fs.utimesSync(path.join(dir, "src", "a.ts"), new Date(), new Date());
  assert.deepEqual(await statuses(), ["lint:cached", "always:passed"]);
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");
  assert.deepEqual(await statuses(), ["lint:passed", "always:passed"]);
  assert.deepEqual(await statuses({ fresh: true }), ["lint:passed", "always:passed"]);
  assert.equal(fs.readFileSync(path.join(dir, "runs.log"), "utf8").match(/linted/g)?.length, 3);
});

test("a failed task is never cached, and changes.always invalidates every task", async () => {
  const dir = repo(`  tasks:\n    - { id: unit, run: "test -f pass", inputs: ["src/**"] }\n`, {}, "changes: { always: [lock.json] }\n");
  fs.writeFileSync(path.join(dir, "lock.json"), "1");
  const p = loaded(dir);
  const st = async () => (await run(p, quiet)).records[0].status;
  assert.equal(await st(), "failed");
  assert.equal(await st(), "failed");
  fs.writeFileSync(path.join(dir, "pass"), "");
  assert.equal(await st(), "passed");
  assert.equal(await st(), "cached");
  fs.writeFileSync(path.join(dir, "lock.json"), "2");
  assert.equal(await st(), "passed");
});

test("needs: a task waits for the ones it needs, and their changes reach it", async () => {
  const dir = repo(`  tasks:\n    - { id: build, run: "test ! -f broken", inputs: ["src/**"] }\n    - { id: unit, run: "true", needs: [build], inputs: ["test/**"] }\n`);
  const p = loaded(dir);
  const statuses = async (o = {}) => (await run(p, { ...quiet, ...o })).records.map((r) => `${r.journey}:${r.status}`);
  assert.deepEqual(await statuses(), ["build:passed", "unit:passed"]);
  assert.deepEqual(await statuses(), ["build:cached", "unit:cached"]);
  // A change only build depends on runs build, and unit with it.
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 3;\n");
  assert.deepEqual(await statuses(), ["build:passed", "unit:passed"]);
  fs.writeFileSync(path.join(dir, "broken"), "");
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 4;\n");
  const r = await run(p, quiet);
  assert.deepEqual(r.records.map((x) => `${x.journey}:${x.status}`), ["build:failed", "unit:blocked"]);
  assert.match(r.records[1].summary, /needs build, which failed/);
  // --task brings what it needs along.
  assert.deepEqual(await statuses({ tasks: ["unit"] }), ["build:failed", "unit:blocked"]);
});

test("a failed phase stops the next, unless keepGoing; each record says how to re-check it", async () => {
  const dir = repo(`  tasks:\n    - { id: unit, run: "exit 1" }\n`, { web: scriptArea });
  const p = loaded(dir);
  assert.deepEqual(selectPhases(p, {}), ["automated", "e2e"]);
  const r = await run(p, quiet);
  assert.deepEqual(r.phases.map((ph) => `${ph.id}:${ph.status}`), ["automated:failed", "e2e:skipped"]);
  assert.equal(r.phases[1].summary, "automated failed");
  assert.equal(r.records.length, 1);
  assert.match(r.records[0].recheck, /^soundcheck run \S+ --unit automated:unit$/);
  const summary = fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8");
  assert.match(summary, /To re-check after a fix/);
  assert.match(summary, /--unit automated:unit/);

  const k = await run(p, { ...quiet, keepGoing: true });
  assert.deepEqual(k.phases.map((ph) => `${ph.id}:${ph.status}`), ["automated:failed", "e2e:passed"]);
  assert.match(k.records[1].recheck, /--unit e2e:web\/j/);
  assert.equal(k.records[1].unit, "e2e:web/j");
  const results = JSON.parse(fs.readFileSync(path.join(k.ctx.outDir, "results.json"), "utf8"));
  assert.deepEqual(results.phases.map((ph: { id: string }) => ph.id), ["automated", "e2e"]);
});

test("phases: any order, area options mean the area phases, security areas run last", async () => {
  const sec = `id: iso\ntitle: Isolation\nphase: security\njourneys:\n  - id: j\n    steps:\n      - script: { run: "true" }\n`;
  const dir = repo(`  tasks:\n    - { id: unit, run: "true" }\n`, { web: scriptArea, iso: sec });
  const p = loaded(dir);
  assert.deepEqual(selectPhases(p, {}), ["automated", "e2e", "security"]);
  assert.deepEqual(selectPhases(p, { areas: ["web"] }), ["e2e", "security"]);
  assert.deepEqual(selectPhases(p, { tasks: ["unit"] }), ["automated"]);
  assert.deepEqual(selectPhases(p, { phases: ["security", "automated"] }), ["security", "automated"]);
  const r = await run(p, { ...quiet, phases: ["security", "automated"] });
  assert.deepEqual(r.records.map((x) => `${x.phase}:${x.journey}`), ["security:j", "automated:unit"]);
  assert.match(r.records[0].recheck, /--unit security:iso\/j/);
  assert.throws(() => selectPhases(loaded(repo(`  tasks:\n    - { id: unit, run: "true" }\n`)), { phases: ["e2e"] }), /nothing for phase "e2e"/);
});

test("a contract without automated tasks runs as before", async () => {
  const dir = project(masterYaml("http://127.0.0.1:9"), { web: scriptArea });
  const p = loaded(dir);
  const r = await run(p, quiet);
  assert.deepEqual(r.phases.map((ph) => ph.id), ["e2e"]);
  assert.deepEqual(r.records.map((x) => `${x.kind}:${x.status}`), ["script:passed"]);
});

test("serve: start the app from the checkout, check it, run against it, stop it", async () => {
  const port = await freePort();
  const app = `require('http').createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({ok:true,path:q.url}))}).listen(${port})`;
  const dir = repo(
    [
      `  tasks:`,
      `    - id: smoke`,
      `      serve: { run: "node app.cjs", url: "http://127.0.0.1:${port}", ready: /health, within: 20s }`,
      `      checks:`,
      `        - api: { url: /health, json: { "$.ok": true } }`,
      `        - api: { url: /api/x, json: { "$.path": /api/x } }`,
      `      run: 'curl -sf "$SOUNDCHECK_BASE_URL/ping" >/dev/null && echo pinged'`,
      ``,
    ].join("\n"),
  );
  fs.writeFileSync(path.join(dir, "app.cjs"), app);
  const p = loaded(dir);
  const r = await run(p, quiet);
  assert.equal(r.records[0].status, "passed", r.records[0].summary);
  assert.match(r.records[0].summary, /2 checks passed; pinged/);
  // The app was stopped: the port is free again.
  await waitFor(async () => !(await answers(`http://127.0.0.1:${port}/health`)));

  // A failing check fails the task.
  const bad = repo(`  tasks:\n    - id: smoke\n      serve: { run: "node app.cjs", url: "http://127.0.0.1:${port}", ready: /health }\n      checks:\n        - api: { url: /health, json: { "$.ok": false } }\n`);
  fs.writeFileSync(path.join(bad, "app.cjs"), app);
  const b = await run(loaded(bad), quiet);
  assert.equal(b.records[0].status, "failed");
  assert.match(b.records[0].summary, /1 of 1 checks failed/);
});

test("serve: an app that exits, or a port already taken, doesn't pass", async () => {
  const dir = repo(`  tasks:\n    - id: smoke\n      serve: { run: "exit 4", url: "http://127.0.0.1:9", within: 10s }\n      checks: [{ api: { url: / } }]\n`);
  const r = await run(loaded(dir), quiet);
  assert.equal(r.records[0].status, "failed");
  assert.match(r.records[0].summary, /exited \(code 4\)/);

  const other = await serve({ "/": "<p>someone else</p>" });
  try {
    const d2 = repo(`  tasks:\n    - id: smoke\n      serve: { run: "sleep 30", url: "${other.base}" }\n      checks: [{ api: { url: / } }]\n`);
    const r2 = await run(loaded(d2), quiet);
    assert.equal(r2.records[0].status, "blocked");
    assert.match(r2.records[0].summary, /already answers/);
  } finally {
    await other.close();
  }
});

test("a timed-out task is stopped with everything it started", async () => {
  const dir = repo(`  tasks:\n    - { id: slow, run: "sleep 30 & sleep 30; echo never", timeout: 1s }\n`);
  const t0 = Date.now();
  const r = await run(loaded(dir), quiet);
  assert.equal(r.records[0].status, "failed");
  assert.match(r.records[0].summary, /timed out after 1s/);
  assert.ok(Date.now() - t0 < 10_000);
});

test("a JUnit report names the tests that failed", async () => {
  const xml = `<?xml version="1.0"?><testsuites><testsuite name="s">
  <testcase classname="math" name="adds" file="test/math.test.ts" time="0.01"/>
  <testcase classname="math" name="divides &amp; rounds"><failure message="expected 2 to equal 3">AssertionError
    at x</failure></testcase>
  <testcase name="later"><skipped/></testcase>
  <testcase name="errs"><error><![CDATA[TypeError: boom
  at y]]></error></testcase>
</testsuite></testsuites>`;
  const r = readJunit(xml);
  assert.equal(r.tests, 4);
  assert.equal(r.failed, 2);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.failures[0], { name: "divides & rounds", suite: "math", message: "expected 2 to equal 3" });
  assert.equal(r.failures[1].message, "TypeError: boom");

  const dir = repo(`  tasks:\n    - { id: unit, run: "cp fixture.xml junit.xml", report: { junit: junit.xml } }\n`);
  fs.writeFileSync(path.join(dir, "fixture.xml"), xml);
  const res = await run(loaded(dir), quiet);
  const rec = res.records[0];
  assert.equal(rec.status, "failed", "a report with failures fails the task even when the command exits 0");
  assert.equal(rec.tests?.failed, 2);
  assert.match(rec.summary, /1 passed, 2 failed, 1 skipped; first: divides & rounds/);
});

test("the loader checks automated tasks and phases", () => {
  const dir = project(
    masterYaml(
      "http://127.0.0.1:9",
      [
        "phases: [automated, security]",
        "automated:",
        "  tasks:",
        "    - { id: unit, run: x, needs: [build] }",
        "    - { id: build, run: x }",
        "    - { id: build, run: y }",
        "    - { id: smoke, checks: [{ api: { url: /, method: POST }, within: 5s }] }",
        "    - { id: empty, inputs: ['!src/**'] }",
        "",
      ].join("\n"),
    ),
    { web: scriptArea },
  );
  const text = load(dir).problems.map((p) => `${p.where}: ${p.message}`).join("\n");
  for (const want of [/no earlier task "build"/, /task id "build" is used twice/, /checks run against the served app/, /only for GET or HEAD/, /inputs only exclude/, /give the task a `run`/, /phases\.1: no `security` checks and no area has `phase: security`/]) assert.match(text, want);

  // A project with only automated tasks needs no areas.
  const only = project(masterYaml("http://127.0.0.1:9", "automated:\n  tasks:\n    - { id: unit, run: \"true\" }\n"), {});
  assert.deepEqual(load(only).problems, []);
});

function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

async function answers(url: string) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(f: () => Promise<boolean>, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await f()) return;
    await new Promise((ok) => setTimeout(ok, 200));
  }
  assert.fail("timed out waiting");
}
