// The suite step: the project's own test command, its counts and failures (from a report, the
// log's summary, or the exit code), its progress as it runs, and, with --changed, only the tests
// a change reaches. The suites here are real node:test suites, or shell stand-ins for a framework.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { load } from "../src/load.js";
import { run, type RunEvent } from "../src/run.js";
import { suiteCommand } from "../src/runners/suite.js";
import type { SuiteTests } from "../src/runners/types.js";
import { masterYaml, project } from "./helpers.js";

const quiet = { log: () => {} };

const PASSING = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("adds", () => assert.equal(1 + 2, 3));\ntest("divides", { skip: "later" }, () => {});\n`;
const FAILING = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("subtracts", () => assert.equal(2 + 2, 5));\n`;

/** A repository with math/a.test.mjs (passes, one skipped), math/b.test.mjs (fails) and src/x.mjs, and a tests area of `steps`. */
function repo(steps: string, extra = "", more: Record<string, string> = {}) {
  const dir = project(masterYaml("http://127.0.0.1:9", extra), {
    unit: `id: unit\ntitle: Unit tests\nkind: tests\njourneys:\n  - id: math\n    steps:\n${steps}`,
    ...more,
  });
  fs.mkdirSync(path.join(dir, "math"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "math", "a.test.mjs"), PASSING);
  fs.writeFileSync(path.join(dir, "math", "b.test.mjs"), FAILING);
  fs.writeFileSync(path.join(dir, "src", "x.mjs"), "export const x = 1;\n");
  return dir;
}
function loaded(dir: string) {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}
const testsOf = (r: { tests?: unknown }) => r.tests as SuiteTests;

test("a suite with node:test's JUnit report: counts, the failure, and a failed step that stops what comes after", async () => {
  const e2e = `id: web\ntitle: Web\njourneys:\n  - id: j\n    steps:\n      - script: { run: "true" }\n`;
  const dir = repo(
    `      - suite:\n          run: mkdir -p reports && node --test --test-reporter=junit --test-reporter-destination=reports/unit.xml math/a.test.mjs math/b.test.mjs\n          report: { junit: reports/unit.xml }\n`,
    "",
    { web: e2e },
  );
  const r = await run(loaded(dir), quiet);
  const s = r.records[0];
  assert.equal(s.phase, "automated", "a tests area runs in the automated phase");
  assert.equal(s.areaKind, "tests");
  assert.equal(s.kind, "suite");
  assert.equal(s.status, "failed");
  assert.deepEqual({ ...testsOf(s), failures: undefined }, { total: 3, passed: 1, failed: 1, skipped: 1, failures: undefined, from: "junit", mode: "all" });
  assert.equal(testsOf(s).failures[0].name, "test > subtracts");
  assert.match(testsOf(s).failures[0].message, /Expected values to be strictly equal/);
  assert.match(s.summary, /^1 passed, 1 failed, 1 skipped; first: test > subtracts/);
  assert.deepEqual(r.phases.map((p) => `${p.id}:${p.status}`), ["automated:failed", "e2e:skipped"]);
  assert.equal(r.records.length, 1, "e2e didn't run");
});

test("no report: the log's own words (node:test's TAP on stdout), and the exit code when they say nothing", async () => {
  const dir = repo(
    `      - suite: { run: "node --test --test-reporter=tap math/a.test.mjs" }\n` +
      `      - suite: { run: "echo all good" }\n` +
      `      - suite: { run: "echo broke; exit 1" }\n`,
  );
  const r = await run(loaded(dir), quiet);
  assert.equal(r.records[0].status, "passed");
  assert.deepEqual([testsOf(r.records[0]).passed, testsOf(r.records[0]).skipped, testsOf(r.records[0]).from], [1, 1, "log"]);
  assert.equal(r.records[1].status, "passed");
  assert.equal(testsOf(r.records[1]).from, "exit-code");
  assert.equal(testsOf(r.records[1]).total, null);
  assert.equal(r.records[1].summary, "all good");
  assert.equal(r.records[2].status, "failed");
  assert.equal(r.records[2].summary, "exit 1: broke");
});

test("bare TAP on stdout, with progress as the tests go: every count, then the final one", async () => {
  const tap = `printf 'TAP version 13\\n1..3\\n'; sleep 0.4; echo 'ok 1 - a'; sleep 0.4; echo 'not ok 2 - b'; echo '  ---'; echo '  message: nope'; echo '  ...'; sleep 0.4; echo 'ok 3 - c # SKIP later'; exit 1`;
  const dir = repo(`      - suite: { run: ${JSON.stringify(tap)} }\n`);
  const events: RunEvent[] = [];
  const r = await run(loaded(dir), { ...quiet, onEvent: (e) => events.push(e) });
  const s = r.records[0];
  assert.equal(s.status, "failed");
  assert.deepEqual([testsOf(s).passed, testsOf(s).failed, testsOf(s).skipped, testsOf(s).from], [1, 1, 1, "tap"]);
  assert.deepEqual(testsOf(s).failures, [{ name: "b", message: "nope", trace: "message: nope" }]);
  const progress = events.filter((e) => e.type === "progress").map((e) => (e.type === "progress" ? [e.passed, e.failed, e.skipped, e.total] : []));
  assert.deepEqual(progress, [
    [0, 0, 0, 3],
    [1, 0, 0, 3],
    [1, 1, 0, 3],
    [1, 1, 1, 3],
  ]);
  const p = events.find((e) => e.type === "progress")!;
  assert.deepEqual([p.type === "progress" && p.unit, p.type === "progress" && p.step], ["automated:unit/math", 0]);
});

test("pytest's progress dots, and a jest JSON report", async () => {
  const pytest = `echo 'collected 4 items'; sleep 0.4; echo 'tests/test_a.py ..'; sleep 0.4; echo 'tests/test_b.py F.  [100%]'; echo '=== 1 failed, 3 passed in 0.10s ==='; exit 1`;
  const jest = `mkdir -p reports; printf '%s' '{"numPassedTests":2,"numFailedTests":0,"numPendingTests":1,"numTodoTests":0,"testResults":[]}' > reports/jest.json`;
  const dir = repo(`      - suite: { run: ${JSON.stringify(pytest)} }\n      - suite: { run: ${JSON.stringify(jest)}, report: { jest: reports/jest.json } }\n`, "onFail: continue\n");
  const events: RunEvent[] = [];
  const r = await run(loaded(dir), { ...quiet, onEvent: (e) => events.push(e), keepGoing: true });
  assert.equal(r.records[0].status, "failed");
  assert.deepEqual([testsOf(r.records[0]).passed, testsOf(r.records[0]).failed, testsOf(r.records[0]).from], [3, 1, "log"]);
  const progress = events.filter((e) => e.type === "progress" && e.step === 0).map((e) => (e.type === "progress" ? [e.passed, e.failed, e.total] : []));
  assert.deepEqual(progress[0], [0, 0, 4]);
  assert.deepEqual(progress.at(-1), [3, 1, 4]);
});

test("exit codes: a command that isn't there is blocked, no tests is skipped, a timeout fails", async () => {
  const empty = `mkdir -p reports; echo '<testsuites><testsuite name="none" tests="0"></testsuite></testsuites>' > reports/none.xml`;
  const dir = repo(
    `      - suite: { run: "no-such-test-runner --run" }\n`,
    "",
    {
      empty: `id: empty\ntitle: Empty\nkind: tests\njourneys:\n  - id: none\n    steps:\n      - suite: { run: ${JSON.stringify(empty)}, report: { junit: reports/none.xml } }\n`,
      slow: `id: slow\ntitle: Slow\nkind: tests\njourneys:\n  - id: sleeps\n    steps:\n      - suite: { run: "echo started; sleep 10", timeout: 1s }\n`,
    },
  );
  const r = await run(loaded(dir), { ...quiet, keepGoing: true });
  const by = Object.fromEntries(r.records.map((x) => [x.area, x]));
  assert.equal(by.unit.status, "blocked");
  assert.match(by.unit.summary, /couldn't run \(exit 127\)/);
  assert.equal(by.empty.status, "skipped");
  assert.equal(by.empty.summary, "no tests ran");
  assert.equal(by.slow.status, "failed");
  assert.equal(by.slow.summary, "timed out after 1s");
});

test("a stale report isn't read: the log and the exit code say instead", async () => {
  const dir = repo(`      - suite: { run: "true", report: { junit: reports/old.xml } }\n`);
  fs.mkdirSync(path.join(dir, "reports"));
  const old = path.join(dir, "reports", "old.xml");
  fs.writeFileSync(old, '<testsuites><testsuite><testcase name="a"><failure message="old"/></testcase></testsuite></testsuites>');
  fs.utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const r = await run(loaded(dir), quiet);
  assert.equal(r.records[0].status, "passed");
  assert.equal(testsOf(r.records[0]).from, "exit-code");
});

test("--changed: the related command gets the changed files, quoted, from the suite's folder", async () => {
  const related = `printf '%s\\n' {files} > "$SOUNDCHECK_STEP_DIR/args"; echo '# pass 1'`;
  const dir = repo(`      - suite: { run: "exit 1", cwd: math, related: ${JSON.stringify(related)} }\n`);
  const odd = "src/it's $(touch pwned).mjs";
  fs.writeFileSync(path.join(dir, odd), "");
  const r = await run(loaded(dir), { ...quiet, changed: ["src/x.mjs", odd, "src/deleted.mjs"] });
  const s = r.records[0];
  assert.equal(s.status, "passed", s.summary);
  assert.equal(testsOf(s).mode, "related");
  assert.deepEqual(testsOf(s).files, ["src/x.mjs", odd], "files that are gone aren't given");
  assert.match(s.summary, /related to 2 changed files/);
  const args = fs.readFileSync(path.join(r.ctx.outDir, "unit", "math", "step-1-suite", "args"), "utf8").trim().split("\n");
  assert.deepEqual(args, ["../src/x.mjs", "../src/it's $(touch pwned).mjs"]);
  assert.equal(fs.existsSync(path.join(dir, "math", "pwned")), false, "a file name is never shell code");
});

test("--changed without related: the changed test files that match the patterns run; none, and the step is skipped", async () => {
  const steps = `      - suite: { run: "node --test {files}", patterns: ["math/**/*.test.mjs"] }\n`;
  const dir = repo(steps);
  const r = await run(loaded(dir), { ...quiet, changed: ["math/a.test.mjs", "src/x.mjs"] });
  assert.equal(r.records[0].status, "passed", r.records[0].summary);
  assert.deepEqual([testsOf(r.records[0]).mode, testsOf(r.records[0]).files, testsOf(r.records[0]).passed], ["patterns", ["math/a.test.mjs"], 1]);
  const none = await run(loaded(dir), { ...quiet, changed: ["src/x.mjs"] });
  assert.equal(none.records[0].status, "skipped");
  assert.equal(none.records[0].summary, "the change touches none of this suite's test files");
  // Without --changed, {files} is nothing: the whole suite (both files, so one failure).
  const all = await run(loaded(dir), quiet);
  assert.equal(testsOf(all.records[0]).mode, "all");
  assert.equal(testsOf(all.records[0]).failed, 1);
});

test("--changed: a change to a changes.always file runs the whole suite", async () => {
  const dir = repo(`      - suite: { run: "echo whole {files}", related: "echo related {files}" }\n`, "changes: { always: [package.json] }\n");
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const r = await run(loaded(dir), { ...quiet, changed: ["package.json", "src/x.mjs"] });
  assert.equal(testsOf(r.records[0]).mode, "all");
  assert.equal(r.records[0].summary, "whole");
});

test("suiteCommand: what runs, for each case", () => {
  const root = "/repo";
  const s = { run: "vitest run {files}", timeout: "15m", related: "vitest related --run {files}", patterns: ["**/*.test.ts"] };
  assert.deepEqual(suiteCommand(s, { root, cwd: root }), { command: "vitest run", mode: "all" });
  assert.deepEqual(suiteCommand(s, { root, cwd: root, changed: [] }), { skip: "the change touches no files that are still there" });
  assert.deepEqual(suiteCommand({ run: "pytest" , timeout: "15m" }, { root, cwd: root, changed: ["a.py"] }), { command: "pytest", mode: "all" }, "nothing to narrow by: the whole suite");
});

test("check knows the suite's fields", () => {
  const dir = repo(
    `      - suite: { run: "true", cwd: nowhere, related: "vitest related", patterns: ["!**/x"], timeout: 5x, nope: 1 }\n` +
      `      - suite: { run: "true", related: "vitest related {files}" }\n        id: s\n        outputs: { a: b }\n        cases: [T-1, T-1]\n`,
  );
  const { problems } = load(dir);
  const msgs = problems.map((p) => `${p.where}: ${p.message}`);
  assert.ok(msgs.some((m) => /steps\.0/.test(m)), msgs.join("\n"));
  const fixed = repo(
    `      - suite: { run: "true", cwd: nowhere, related: "vitest related", patterns: ["!**/x"] }\n` +
      `      - suite: { run: "true", related: "vitest related {files}", cwd: ../.., report: { tap: /etc/passwd } }\n        id: s\n        outputs: { a: b }\n        cases: [T-1, T-1]\n`,
  );
  const got = load(fixed).problems.map((p) => `${p.where}: ${p.message}`);
  assert.deepEqual(got, [
    "journeys.0(math).steps.0.suite.cwd: no folder nowhere in the repository",
    "journeys.0(math).steps.0.suite.related: related needs {files}, where the changed files go",
    "journeys.0(math).steps.0.suite.patterns: patterns only exclude: add a glob that matches test files",
    "journeys.0(math).steps.1.suite.cwd: no folder ../.. in the repository",
    "journeys.0(math).steps.1.suite.report: /etc/passwd is outside the repository",
    "journeys.0(math).steps.1.outputs: suite steps have no outputs",
    "journeys.0(math).steps.1.cases: a case is listed twice",
  ]);
});
