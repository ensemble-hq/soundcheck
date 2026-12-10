// Reading what a test suite said: JUnit XML, TAP and jest's JSON as real frameworks write them
// (test/fixtures/suites: vitest 5, jest 30 with jest-junit, node:test, pytest 8, go test with
// go-junit-report), the log's own summary when there is no report, and a running suite's progress.
// Every fixture is the same three tests: one passes, one fails, one is skipped.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseJestJson, parseJunit, parseLog, parseProgress, parseResults, parseTap, reportKindOf, runnerOf, stripAnsi, totalOf } from "../src/results.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "suites");
const fixture = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
const counts = (r: { passed: number | null; failed: number | null; skipped: number | null } | null) => (r ? [r.passed, r.failed, r.skipped] : null);

const JUNIT: Array<[string, string, RegExp, RegExp]> = [
  ["vitest", "vitest-junit.xml", /^math\.vitest\.test\.mjs > math > subtracts & <compares>$/, /expected 4 to be 5/],
  ["jest-junit", "jest-junit.xml", /^math subtracts & <compares>$/, /expect\(received\)\.toBe\(expected\)/],
  ["node:test", "node-junit.xml", /^test > subtracts & <compares>$/, /Expected values to be strictly equal/],
  ["pytest", "pytest-junit.xml", /^test_math > test_subtracts$/, /AssertionError: subtracts & <compares>/],
  ["go-junit-report", "go-junit.xml", /^example\.com\/mathx > TestSubtracts$/, /^Failed$/],
];
for (const [name, file, failed, message] of JUNIT) {
  test(`JUnit from ${name}: counts, and the failure's name, message and trace`, () => {
    const r = parseJunit(fixture(file))!;
    assert.deepEqual(counts(r), [1, 1, 1]);
    assert.equal(r.failures.length, 1);
    assert.match(r.failures[0].name, failed);
    assert.match(r.failures[0].message, message);
    assert.ok(r.failures[0].trace.length > 0, "a trace");
    assert.equal(reportKindOf(fixture(file)), "junit");
  });
}

test("JUnit: entities and CDATA decoded, errors count as failures, not JUnit is null", () => {
  const xml = `<?xml version="1.0"?><testsuites><testsuite name="a" tests="4">
    <testcase classname="src/a.test.ts" name="adds"/>
    <testcase classname="src/a.test.ts" name="subtracts"><failure message="expected 1 to be 2 &amp; more">AssertionError: expected 1
 at &lt;anonymous&gt;</failure></testcase>
    <testcase classname="src/a.test.ts" name="skips"><skipped/></testcase>
    <testcase name="errors"><error message="boom"><![CDATA[stack <here>]]></error></testcase>
  </testsuite></testsuites>`;
  const r = parseJunit(xml)!;
  assert.deepEqual(counts(r), [1, 2, 1]);
  assert.equal(r.failures[0].name, "src/a.test.ts > subtracts");
  assert.equal(r.failures[0].message, "expected 1 to be 2 & more");
  assert.match(r.failures[0].trace, /at <anonymous>/);
  assert.deepEqual(r.failures[1], { name: "errors", message: "boom", trace: "stack <here>" });
  assert.equal(parseJunit("not xml"), null);
});

test("TAP from node:test: leaf tests counted, the suite around them isn't; the YAML block gives message and trace", () => {
  const r = parseTap(fixture("node.tap"))!;
  assert.deepEqual(counts(r), [1, 1, 1]);
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].name, "subtracts & <compares>");
  assert.equal(r.failures[0].message, "Expected values to be strictly equal:");
  assert.match(r.failures[0].trace, /node\.test\.mjs:5:49/);
  assert.equal(reportKindOf(fixture("node.tap")), "tap");
});

test("TAP: flat, with SKIP and TODO, a Bail out!, and not TAP", () => {
  const r = parseTap("TAP version 14\n1..4\nok 1 - a\nnot ok 2 - b\n  ---\n  message: 'it''s wrong'\n  ...\nok 3 - c # SKIP no db\nnot ok 4 - d # TODO later\n")!;
  assert.deepEqual(counts(r), [1, 1, 2]);
  assert.deepEqual(r.failures, [{ name: "b", message: "it's wrong", trace: "message: 'it''s wrong'" }]);
  const bail = parseTap("1..3\nok 1 - a\nBail out! database down\n")!;
  assert.deepEqual(counts(bail), [1, 1, 0]);
  assert.equal(bail.failures[0].message, "database down");
  assert.equal(parseTap("hello\nworld\n"), null);
});

test("jest's JSON report, as jest --json writes it", () => {
  const r = parseJestJson(fixture("jest.json"))!;
  assert.deepEqual(counts(r), [1, 1, 1]);
  assert.equal(r.failures[0].name, "math subtracts & <compares>");
  assert.match(r.failures[0].message, /expect\(received\)\.toBe\(expected\)/);
  assert.equal(parseJestJson("{"), null);
  assert.equal(parseJestJson('{"other":1}'), null);
  assert.equal(reportKindOf(fixture("jest.json")), "jest-json");
});

const LOGS: Array<[string, string, ReturnType<typeof runnerOf>, Array<number | null>, RegExp | null]> = [
  ["vitest", "vitest.log", "vitest", [1, 1, 1], /subtracts & <compares>/],
  ["jest", "jest.log", "jest", [1, 1, 1], /^math › subtracts & <compares>$/],
  ["node:test (TAP on stdout)", "node.tap", "node", [1, 1, 1], /^subtracts & <compares>$/],
  ["pytest", "pytest.log", "pytest", [1, 1, 1], /^test_math\.py::test_subtracts$/],
  ["go test", "go.log", "go", [null, 1, null], /^TestSubtracts$/],
  ["go test -v", "go-v.log", "go", [null, 1, null], /^TestSubtracts$/],
];
for (const [name, file, runner, want, first] of LOGS) {
  test(`${name}'s own summary, with no report`, () => {
    const r = parseLog(fixture(file), runner);
    assert.deepEqual(counts(r), want);
    if (first) assert.match(r!.failures[0].name, first);
  });
}

test("the log's words for frameworks without a fixture here: cargo and mocha", () => {
  const cargo = parseLog("---- adds stdout ----\nthread panicked\n\nfailures:\n    adds\n\ntest result: FAILED. 2 passed; 1 failed; 3 ignored; 0 measured\n\ntest result: ok. 5 passed; 0 failed; 0 ignored\n", "cargo")!;
  assert.deepEqual(counts(cargo), [7, 1, 3]);
  assert.equal(cargo.failures[0].name, "adds");
  const mocha = parseLog("  3 passing (20ms)\n  1 pending\n  2 failing\n\n  1) math adds:\n     AssertionError\n\n  2) math subs:\n     AssertionError\n", "mocha")!;
  assert.deepEqual(counts(mocha), [3, 2, 1]);
});

test("a report wins; one that doesn't read falls back to the log; a log with no summary says nothing", () => {
  const junit = '<testsuite><testcase name="a"/></testsuite>';
  assert.equal(parseResults({ log: "# pass 9", report: junit, reportKind: "junit" }).passed, 1);
  assert.equal(parseResults({ log: "# pass 9\n", report: "garbage", reportKind: "junit" }).passed, 9);
  assert.equal(parseResults({ log: "", report: fixture("node.tap"), reportKind: "tap" }).failed, 1);
  assert.deepEqual(parseResults({ log: "hello\nworld\n" }), { passed: null, failed: null, skipped: null, failures: [] });
  assert.equal(totalOf({ passed: 2, failed: 1, skipped: null }), 3);
  assert.equal(totalOf({ passed: null, failed: null, skipped: null }), null);
});

test("progress: TAP's plan and points, pytest's collected count and dots; nothing else is guessed", () => {
  assert.deepEqual(parseProgress("TAP version 13\n1..5\nok 1 - a\nnot ok 2 - b\nok 3 - c # SKIP later\n  ok 1 - sub\n"), { passed: 1, failed: 1, skipped: 1, total: 5 });
  assert.deepEqual(parseProgress("ok 1 - a\nok 2 - b\n"), { passed: 2, failed: 0, skipped: 0, total: null }, "no plan yet: no total");
  assert.deepEqual(parseProgress("collected 7 items\n\ntests/test_a.py ..F.  [ 57%]\ntests/test_b.py s\n"), { passed: 3, failed: 1, skipped: 1, total: 7 });
  assert.deepEqual(parseProgress(fixture("pytest.log")), { passed: 1, failed: 1, skipped: 1, total: 3 });
  assert.deepEqual(parseProgress(" PASS  src/a.test.ts\n RUNS  src/b.test.ts\n"), { passed: null, failed: null, skipped: null, total: null });
});

test("which framework a command runs", () => {
  assert.equal(runnerOf("npx vitest run"), "vitest");
  assert.equal(runnerOf("python -m pytest -q"), "pytest");
  assert.equal(runnerOf("go test ./..."), "go");
  assert.equal(runnerOf("node --test src/"), "node");
  assert.equal(runnerOf("./run-tests.sh"), "unknown");
});

test("hostile output is capped and costs little: a long line, many failures, no catastrophic pattern", () => {
  const long = "x".repeat(2_000_000);
  const t0 = Date.now();
  parseLog(`${long}\n${"  ● a\n".repeat(5000)}Tests:       5000 failed, 5000 total\n`, "jest");
  parseTap(`${long}\n${"not ok 1 - a\n".repeat(5000)}`);
  const many = parseJunit(`<testsuite>${Array.from({ length: 200 }, (_, i) => `<testcase name="t${i}"><failure>${"y".repeat(50_000)}</failure></testcase>`).join("")}</testsuite>`)!;
  assert.equal(many.failed, 200, "every failure is counted");
  assert.equal(many.failures.length, 50, "and a capped list kept");
  assert.ok(many.failures[0].trace.length <= 8_001);
  assert.ok(Date.now() - t0 < 5_000, `took ${Date.now() - t0} ms`);
  assert.equal(stripAnsi("\u001b[1;31mred\u001b[0m \u001b]0;title\u0007x"), "red x");
});
