// Case IDs and severity on steps, and a kind on areas: carried into results, SUMMARY.md, the
// catalog and findings, so a host can read a run against its test plan and apply thresholds.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { catalog } from "../src/catalog.js";
import { makeContext } from "../src/context.js";
import { fileFinding, readFindings } from "../src/findings.js";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run } from "../src/run.js";
import { call, masterYaml, project, scripted, serve } from "./helpers.js";

const quiet = { log: () => {} };
const one = (id: string, extra = "") => `id: ${id}\ntitle: ${id}\n${extra}journeys:\n  - id: j\n    steps: [{ script: { run: "true" } }]\n`;

test("an area's kind and phase default from each other; existing areas are e2e", () => {
  const { project: p, problems } = load(
    project(masterYaml("http://127.0.0.1:9"), {
      plain: one("plain"),
      probes: one("probes", "phase: security\n"),
      unit: one("unit", "kind: tests\n"),
      access: one("access", "kind: security\n"),
      mixed: one("mixed", "kind: security\nphase: e2e\n"),
    }),
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(
    p!.areas.map((a) => `${a.id}: ${a.kind} in ${a.phase}`),
    ["access: security in security", "mixed: security in e2e", "plain: e2e in e2e", "probes: security in security", "unit: tests in automated"],
  );
  const bad = load(project(masterYaml("http://127.0.0.1:9"), { x: one("x", "kind: unit\n") }));
  assert.ok(bad.problems.some((x) => x.where === "kind"), JSON.stringify(bad.problems));
  const phases = load(project(masterYaml("http://127.0.0.1:9", "phases: [automated]\n"), { unit: one("unit", "kind: tests\n") }));
  assert.deepEqual(phases.problems, [], "a tests area is something for the automated phase");
});

const failing = [
  "id: web",
  "title: Web",
  "journeys:",
  "  - id: signup",
  "    title: Sign up",
  "    steps:",
  '      - script: { run: "echo no account made; exit 1" }',
  "        cases: [D-01, D-02]",
  "        severity: minor",
  "        description: An account is made.",
  "  - id: plain",
  "    steps:",
  '      - script: { run: "exit 1" }',
].join("\n");

test("a failed step that filed nothing is filed as a finding at its severity (default major), with its cases", async () => {
  const { project: p } = load(project(masterYaml("http://127.0.0.1:9"), { web: failing }));
  const r = await run(p!, quiet);
  const [signup, plain] = r.records;
  assert.deepEqual([signup.cases, signup.severity, signup.findings], [["D-01", "D-02"], "minor", 1]);
  assert.equal(plain.findings, 1);
  const f = readFindings(r.ctx.outDir);
  assert.equal(f.length, 2);
  assert.deepEqual([f[0].title, f[0].severity, f[0].cases, f[0].what, f[0].step, f[0].by], ["Step 1 (script) failed", "minor", ["D-01", "D-02"], "no account made", 0, "runner"]);
  assert.deepEqual([f[1].journey, f[1].severity, "cases" in f[1]], ["plain", "major", false]);
  const results = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
  assert.deepEqual(results.steps[0].cases, ["D-01", "D-02"]);
  assert.equal(results.steps[0].areaKind, "e2e");
  const summary = fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8");
  assert.match(summary, /\| Area \| Journey \| Step \| Result \| Cases \| Tokens \| Summary \|/);
  assert.match(summary, /\| web \| signup \| 1 script \| ✗ failed \| D-01, D-02 \|/);
  assert.match(summary, /\*\*minor\*\* \[D-01, D-02\] Step 1 \(script\) failed/);
  // A second run files the same problem under the same fingerprint.
  const again = await run(p!, quiet);
  assert.equal(readFindings(again.ctx.outDir)[0].fingerprint, f[0].fingerprint);
});

test("the catalog lists each step's cases and severity", async () => {
  const { project: p } = load(project(masterYaml("http://127.0.0.1:9"), { web: failing }));
  const c = await catalog(p!, null as never);
  assert.deepEqual(c.units[0].steps![0], { n: 1, kind: "script", description: "An account is made.", cases: ["D-01", "D-02"], severity: "minor", what: "echo no account made; exit 1" });
  assert.equal(c.units[0].area!.kind, "e2e");
});

test("fileFinding: cases are kept beside the title, and an empty list is dropped", async () => {
  const { project: p } = load(project(masterYaml("http://127.0.0.1:9"), { web: one("web") }));
  const ctx = makeContext(p!, { run: `cases-${Date.now()}` });
  const a = await fileFinding(ctx, { title: "a problem", severity: "note", what: "x", cases: ["A-1"] });
  const b = await fileFinding(ctx, { title: "no cases", severity: "note", what: "x", cases: [] });
  assert.deepEqual([a.title, a.cases], ["a problem", ["A-1"]]);
  assert.equal(b.title, "no cases");
  assert.equal("cases" in b, false);
});

let srv: Awaited<ReturnType<typeof serve>>;
before(async () => {
  srv = await serve({ "/": "<!doctype html><title>Home</title><h1>Welcome</h1>" });
});
after(async () => {
  useModel(null);
  await srv.close();
});

test("an explore agent's findings are never lower than its step's severity, and carry its cases", async () => {
  const m = scripted([
    () => [call("report_finding", { title: "Heading is small", severity: "note", what: "The heading is 10px" })],
    () => [call("report_finding", { title: "Page crashed", severity: "blocker", what: "A 500" })],
    () => [call("finish", { outcome: "failed", summary: "done.", expectations: [{ n: 1, result: "unmet", evidence: "no" }] })],
  ]);
  useModel(m.factory);
  const area = `id: home\ntitle: Home\njourneys:\n  - id: look\n    steps:\n      - explore: { goal: Look at the home page, expect: [The page says Goodbye] }\n        cases: [H-07]\n        severity: major\n`;
  const { project: p } = load(project(masterYaml(srv.base), { home: area }));
  const r = await run(p!, { ...quiet, preflight: false });
  assert.equal(r.records[0].status, "failed");
  assert.equal(r.records[0].findings, 2, "its own findings: no extra one for the failed step");
  const f = readFindings(r.ctx.outDir).map((x) => `${x.severity} ${x.title} ${x.cases}`);
  assert.deepEqual(f, ["major Heading is small H-07", "blocker Page crashed H-07"]);
});
