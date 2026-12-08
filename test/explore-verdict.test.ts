// An explore step passes only when the agent says so, every expectation is met, and the step
// ended within its budget (issue #13).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run } from "../src/run.js";
import { decide } from "../src/runners/explore.js";
import { call, masterYaml, project, scripted, serve } from "./helpers.js";

const fin = (outcome: "passed" | "failed" | "blocked", results: Array<"met" | "unmet" | "unchecked">) => ({
  outcome,
  summary: "done.",
  expectations: results.map((result, i) => ({ n: i + 1, result, evidence: "seen" })),
});
const by = "fake/model";

test("decide: passes only when every expectation is met", () => {
  assert.equal(decide(["a", "b"], fin("passed", ["met", "met"]), { by }).status, "passed");
  assert.equal(decide([], fin("passed", []), { by }).status, "passed");
  const unmet = decide(["a", "b"], fin("passed", ["met", "unmet"]), { by });
  assert.equal(unmet.status, "failed");
  assert.match(unmet.summary, /Not met: "b"/);
  assert.deepEqual(unmet.expectations.map((x) => x.result), ["met", "unmet"]);
});

test("decide: an expectation the agent didn't report is unchecked, and a pass with one is a failure", () => {
  const d = decide(["a", "b"], fin("passed", ["met"]), { by });
  assert.equal(d.status, "failed");
  assert.equal(d.expectations[1].result, "unchecked");
  assert.match(d.summary, /Not checked: "b"/);
  assert.equal(decide(["a"], fin("passed", ["unchecked"]), { by }).status, "failed");
});

test("decide: blocked stays blocked, unless something was unmet", () => {
  assert.equal(decide(["a"], fin("blocked", ["unchecked"]), { by }).status, "blocked");
  assert.equal(decide(["a"], fin("blocked", ["unmet"]), { by }).status, "failed");
  assert.equal(decide(["a"], fin("failed", ["met"]), { by }).status, "failed");
});

test("decide: running out of budget is never a pass", () => {
  const d = decide(["a"], fin("passed", ["met"]), { by, stopped: "the step reached 3 actions" });
  assert.equal(d.status, "blocked");
  assert.match(d.summary, /stopped: the step reached 3 actions/);
  assert.equal(decide(["a"], fin("passed", ["unmet"]), { by, stopped: "x" }).status, "failed");
  assert.equal(decide(["a"], null, { by, stopped: "x" }).status, "blocked");
  assert.equal(decide(["a"], null, { by, stopped: "x" }).expectations[0].result, "unchecked");
});

let srv: Awaited<ReturnType<typeof serve>>;
before(async () => {
  srv = await serve({ "/": "<!doctype html><title>Home</title><h1>Welcome</h1>" });
});
after(async () => {
  useModel(null);
  await srv.close();
});

const area = `id: home\ntitle: Home\njourneys:\n  - id: look\n    steps:\n      - explore: { goal: Look at the home page, expect: [The page says Welcome, The page says Goodbye] }\n      - script: { run: "true" }\n`;

test("a step whose agent says passed with an unmet expectation fails, and stops its journey", async () => {
  const m = scripted([() => [call("read_page")], () => [call("finish", fin("passed", ["met", "unmet"]))]]);
  useModel(m.factory);
  const { project: p } = load(project(masterYaml(srv.base), { home: area }));
  const r = await run(p!, { log: () => {} });
  assert.deepEqual(r.records.map((x) => `${x.kind}:${x.status}`), ["explore:failed", "script:skipped"]);
  assert.match(r.records[0].summary, /Not met: "The page says Goodbye"/);
  const results = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
  assert.deepEqual(
    results.steps[0].expectations.map((x: { result: string; by: string }) => `${x.result} by ${x.by}`),
    ["met by fake/model", "unmet by fake/model"],
  );
  assert.ok(fs.existsSync(path.join(r.ctx.outDir, "home", "look", "step-1-explore", "finish.json")));
});

test("a step that runs out of actions is blocked, even when the agent then says passed", async () => {
  const m = scripted([
    () => [call("read_page")],
    () => [call("read_page")],
    (_r, text) => {
      assert.match(text ?? "", /Budget: the step reached 2 actions/);
      return [call("finish", fin("passed", ["met", "met"]))];
    },
  ]);
  useModel(m.factory);
  const { project: p } = load(project(masterYaml(srv.base, "budgets: { exploreActions: 2 }\n"), { home: area }));
  const r = await run(p!, { log: () => {} });
  assert.equal(r.records[0].status, "blocked");
  assert.match(r.records[0].summary, /stopped: the step reached 2 actions/);
});

test("a step that runs out of actions without finishing is blocked with every expectation unchecked", async () => {
  const m = scripted([() => [call("read_page")]]);
  useModel(m.factory);
  const { project: p } = load(project(masterYaml(srv.base, "budgets: { exploreActions: 2 }\n"), { home: area }));
  const r = await run(p!, { log: () => {} });
  assert.equal(r.records[0].status, "blocked");
  assert.match(r.records[0].summary, /stopped: the step reached 2 actions/);
  assert.deepEqual(r.records[0].expectations?.map((x) => x.result), ["unchecked", "unchecked"]);
});
