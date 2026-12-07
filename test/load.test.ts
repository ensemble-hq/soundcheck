import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { load } from "../src/load.js";

const ex = (n: string) => path.join(import.meta.dirname, "..", "examples", n);

test("the examples load without problems", () => {
  for (const n of ["ensemble", "minimal"]) {
    const { project, problems } = load(ex(n));
    assert.deepEqual(problems, [], n);
    assert.ok(project && project.areas.length > 0);
  }
});

test("defaults fill in", () => {
  const { project } = load(ex("ensemble"));
  const m = project!.master;
  assert.equal(m.rules.retries, 0);
  assert.equal(m.budgets.stopAt, 0.8);
  assert.equal(m.integrations.github.kind === "github" && m.integrations.github.account, "github-{account}");
});

test("a broken contract lists every problem", () => {
  const { problems } = load(path.join(import.meta.dirname, "fixtures", "broken"));
  const text = problems.map((p) => `${p.where}: ${p.message}`).join("\n");
  for (const want of [/defaultTarget/, /no account "b"|account "b"/, /missing\.spec\.ts/, /gpt/, /nope/, /used twice/, /inbox/, /vault/, /checklist/]) assert.match(text, want);
});

test("explore text takes values from the environment", async () => {
  const { expand } = await import("../src/runners/explore.js");
  process.env.SC_PATH = "acme/web";
  const e = expand({ goal: "Open /${env:SC_PATH}", try: ["x ${env:SC_PATH}"], expect: [], model: "explorer" });
  assert.equal(e.goal, "Open /acme/web");
  assert.equal(e.try[0], "x acme/web");
  assert.throws(() => expand({ goal: "${env:SC_NOPE}", try: [], expect: [], model: "explorer" }), /SC_NOPE/);
});
