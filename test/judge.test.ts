// The independent judge (issue #2): a separate model call that sees only the evidence decides
// each prose expectation, and the step passes only if it finds every one met.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run } from "../src/run.js";
import { applyJudge, type ExpectationResult } from "../src/runners/explore.js";
import { call, judgedCount, masterYaml, project, refOf, scripted, serve } from "./helpers.js";

const prose = (expect: string, result: ExpectationResult["result"] = "met"): ExpectationResult => ({ expect, kind: "prose", result, evidence: "agent saw it", by: "fake/model" });

test("applyJudge: a prose expectation the judge finds unmet fails the step", () => {
  const d = { status: "passed" as const, summary: "Done.", expectations: [prose("A"), { expect: "the page shows \"x\"", kind: "text" as const, result: "met" as const, evidence: "shown", by: "runner" }, prose("B")] };
  const verdicts = new Map([
    [1, { verdict: "met" as const, reason: "heading A", by: "j" }],
    [2, { verdict: "unmet" as const, reason: "no B on the page", by: "j" }],
  ]);
  const r = applyJudge(d, verdicts);
  assert.equal(r.status, "failed");
  assert.match(r.summary, /The judge found not met: "B" \(no B on the page\)/);
  assert.deepEqual(r.expectations.map((x) => `${x.kind}:${x.result}:${x.judge?.verdict ?? "-"}`), ["prose:met:met", "text:met:-", "prose:unmet:unmet"]);
  const ok = applyJudge(d, new Map([[1, verdicts.get(1)!], [2, { verdict: "met", reason: "B shown", by: "j" }]]));
  assert.equal(ok.status, "passed");
  assert.equal(ok.expectations[2].judge?.reason, "B shown");
});

let srv: Awaited<ReturnType<typeof serve>>;
before(async () => {
  srv = await serve({ "/": `<!doctype html><title>Home</title><h1>Welcome back</h1><label>Token <input id=t></label><button onclick="document.body.insertAdjacentHTML('beforeend','<p>Saved</p>')">Save</button>` });
  process.env.SCJ_APP_OWNER_PASSWORD = "very-secret-value-42";
});
after(async () => {
  useModel(null);
  await srv.close();
});

const masterWith = (extra = "") =>
  masterYaml(srv.base, `vault: { kind: env, prefix: SCJ }\naccounts:\n  owner: { email: owner@example.test }\n${extra}`).replace(
    "models:\n",
    "models:\n  strict: { provider: anthropic, model: strict-judge }\n",
  );
const area = (expect: string, extraStep = "") =>
  `id: a\ntitle: A\njourneys:\n  - id: j\n    as: owner\n    steps:\n      - explore:\n          goal: Save the token\n${extraStep}          expect:\n${expect}`;
const agent = (outcome = "passed", n = 2) =>
  [
    () => [call("read_page")],
    (r: Parameters<typeof refOf>[0]) => [call("type_secret", { ref: refOf(r, /textbox "Token"/), secret: "password" }), call("click", { ref: refOf(r, /button "Save"/) })],
    () => [call("finish", { outcome, summary: "Saved it. All good.", expectations: Array.from({ length: n }, (_, i) => ({ n: i + 1, result: "met", evidence: "saw it" })) })],
  ] as const;

test("the judge sees the evidence, never a secret, and its unmet verdict fails the step", async () => {
  const m = scripted([...agent()], {
    judge: [
      (_r, text) => {
        assert.equal(judgedCount(text ?? ""), 2);
        return [call("verdict", { expectations: [{ n: 1, verdict: "met", reason: "the page shows Saved" }, { n: 2, verdict: "unmet", reason: "no confirmation email in the evidence" }] })];
      },
    ],
  });
  useModel(m.factory);
  const { project: p, problems } = load(project(masterWith(), { a: area(`            - The page confirms the save\n            - A confirmation email arrives\n            - { text: Saved }\n`) }));
  assert.deepEqual(problems, []);
  const r = await run(p!, { log: () => {} });
  const rec = r.records[0];
  assert.equal(rec.status, "failed");
  assert.match(rec.summary, /The judge found not met: "A confirmation email arrives" \(no confirmation email in the evidence\)/);
  assert.deepEqual(rec.expectations?.map((x) => `${x.kind}:${x.result}:${x.by}:${x.judge?.verdict ?? "-"}:${x.judge?.by ?? "-"}`), [
    "prose:met:fake/model:met:fake/judge",
    "prose:unmet:fake/model:unmet:fake/judge",
    "text:met:runner:-:-",
  ]);
  // What the judge was sent.
  assert.equal(m.seen.judge.length, 1);
  const j = m.seen.judge[0];
  assert.match(j.text, /Goal: Save the token/);
  assert.match(j.text, /<page>[^]*heading "Welcome back"[^]*paragraph[^]*Saved[^]*<\/page>/);
  assert.match(j.text, /The runner's own checks\n- the page shows "Saved": met/);
  assert.match(j.text, /<transcript>[^]*"name":"type_secret"[^]*<\/transcript>/);
  assert.ok(!/"name":"finish"/.test(j.text), "the agent's finish call is left out");
  assert.ok(!j.text.includes("All good"), "and so is its summary");
  assert.ok(!j.text.includes("very-secret-value-42"), "no secret");
  assert.match(j.text, /textbox "Token"[^\n]*: \[secret\]/);
  assert.equal(j.images, 3);
  const file = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "a", "j", "step-1-explore", "judge.json"), "utf8"));
  assert.equal(file.model, "fake/judge");
  assert.equal(file.verdicts["2"].verdict, "unmet");
  assert.ok(!JSON.stringify(file).includes("very-secret-value-42"));
  const results = fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8");
  assert.match(results, /"reason": "no confirmation email in the evidence"/);
});

test("a judge that finds everything met passes the step; one that gives no verdict leaves it blocked", async () => {
  useModel(scripted([...agent("passed", 1)]).factory);
  let p = load(project(masterWith(), { a: area(`            - The page confirms the save\n`) })).project!;
  let r = await run(p, { log: () => {} });
  assert.equal(r.records[0].status, "passed", r.records[0].summary);
  assert.equal(r.records[0].expectations?.[0].judge?.verdict, "met");

  useModel(scripted([...agent("passed", 1)], { judge: [() => [call("read_page")]] }).factory);
  p = load(project(masterWith(), { a: area(`            - The page confirms the save\n`) })).project!;
  r = await run(p, { log: () => {} });
  assert.equal(r.records[0].status, "blocked");
  assert.match(r.records[0].summary, /Not judged: the judge gave no verdict/);

  useModel(scripted([...agent("passed", 2)], { judge: [() => [call("verdict", { expectations: [{ n: 1, verdict: "met", reason: "x" }] })]] }).factory);
  p = load(project(masterWith(), { a: area(`            - One\n            - Two\n`) })).project!;
  r = await run(p, { log: () => {} });
  assert.equal(r.records[0].status, "blocked");
  assert.match(r.records[0].summary, /no verdict for expectation 2/);
});

test("the judge's model, and turning it off", async () => {
  // A step's own judge model.
  let m = scripted([...agent("passed", 1)]);
  useModel(m.factory);
  let p = load(project(masterWith(), { a: area(`            - The page confirms the save\n`, `          judge: { model: strict }\n`) })).project!;
  await run(p, { log: () => {} });
  assert.deepEqual(m.seen.judge.map((x) => x.model), ["strict-judge"]);
  // The master file's judge model, and its screenshot count.
  m = scripted([...agent("passed", 1)]);
  useModel(m.factory);
  p = load(project(masterWith("judge: { model: strict, screenshots: 1 }\n"), { a: area(`            - The page confirms the save\n`) })).project!;
  await run(p, { log: () => {} });
  assert.deepEqual(m.seen.judge.map((x) => `${x.model} ${x.images}`), ["strict-judge 1"]);
  // Off in the master file, or for one step: no judge call.
  for (const [master, step] of [[masterWith("judge: false\n"), ""], [masterWith(), "          judge: false\n"]]) {
    m = scripted([...agent("passed", 1)]);
    useModel(m.factory);
    p = load(project(master, { a: area(`            - The page confirms the save\n`, step) })).project!;
    const r = await run(p, { log: () => {} });
    assert.equal(r.records[0].status, "passed");
    assert.equal(m.seen.judge.length, 0);
  }
  // Only typed checks, or a step that fails anyway: no judge call.
  m = scripted([...agent("passed", 0)]);
  useModel(m.factory);
  p = load(project(masterWith(), { a: area(`            - { text: Saved }\n`) })).project!;
  assert.equal((await run(p, { log: () => {} })).records[0].status, "passed");
  m = scripted([...agent("failed", 1)]);
  useModel(m.factory);
  p = load(project(masterWith(), { a: area(`            - The page confirms the save\n`) })).project!;
  assert.equal((await run(p, { log: () => {} })).records[0].status, "failed");
  assert.equal(m.seen.judge.length, 0);
  // An unknown judge model is a contract problem.
  const bad = load(project(masterWith("judge: { model: nope }\n"), { a: area(`            - X\n`, `          judge: { model: nada }\n`) })).problems.map((x) => `${x.where}: ${x.message}`).join("\n");
  assert.match(bad, /judge\.model: no model "nope"/);
  assert.match(bad, /explore\.judge\.model: no model "nada"/);
});
