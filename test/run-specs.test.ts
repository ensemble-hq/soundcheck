import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { load, loadRunSpec } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run, selectStepsForCases } from "../src/run.js";
import { call, masterYaml, project, serve, turn } from "./helpers.js";

let srv: Awaited<ReturnType<typeof serve>>;
before(async () => {
  srv = await serve({
    "/": `<!doctype html><title>App</title><p>Ready</p>`,
    "/api/ping": (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "rec-42" })),
  });
});
after(async () => {
  await srv.close();
  useModel(null);
});

test("selectStepsForCases pulls in transitive step output dependencies", () => {
  const journey = {
    id: "j1",
    onDemand: false,
    steps: [
      { id: "seed", outputs: { token: "tok" }, script: { run: "true", timeout: "10m", interactive: false } },
      { id: "mid", cases: ["A-01"], outputs: { id: "id" }, script: { run: "true", timeout: "10m", env: { TOK: "${step.seed.token}" }, interactive: false } },
      { cases: ["A-02"], api: { url: "/api/${step.mid.id}", method: "GET" as const, headers: {} } },
      { cases: ["A-03"], script: { run: "true", timeout: "10m", interactive: false } },
    ],
  };
  assert.deepEqual([...selectStepsForCases(journey as any, new Set(["A-02"]))].sort(), [0, 1, 2]);
});

test("--run, --case (including onDemand journeys), --spec, run.json, and failed step findings work end-to-end", async () => {
  const dir = project(
    `${masterYaml(srv.base, `
judge: false
`)}`,
    {
      alpha: `id: alpha
title: Alpha
journeys:
  - id: flow
    steps:
      - id: fetch
        outputs: { val: "$.id" }
        api: { url: /api/ping, status: 200 }
      - cases: [A-01]
        script: { run: "test \\"$VAL\\" = rec-42", env: { VAL: "\${step.fetch.val}" } }
      - cases: [A-09]
        script: { run: "true" }
  - id: destructive
    onDemand: true
    steps:
      - cases: [D-01]
        severity: blocker
        script: { run: "echo broken && exit 1" }
`,
    },
  );

  const specPath = path.join(dir, "smoke.yaml");
  fs.writeFileSync(
    specPath,
    `version: 1
name: named-smoke
cases: [A-01, D-01]
`,
  );

  const spec = loadRunSpec(specPath);
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);

  const r = await run(p!, {
    run: "smoke-run-001",
    cases: spec.cases,
    spec: { ...spec, file: "smoke.yaml" },
    log: () => {},
  });

  // step 0 pulled in as dependency of step 1 (A-01); step 2 (A-09) skipped; onDemand D-01 ran and failed
  assert.deepEqual(
    r.records.map((x) => `${x.journey}:${x.step}:${x.status}`),
    ["flow:0:passed", "flow:1:passed", "flow:2:skipped", "destructive:0:failed"],
  );

  // run.json manifest + results.json spec + SUMMARY.md
  const manifest = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "run.json"), "utf8"));
  assert.equal(manifest.run, "smoke-run-001");
  assert.deepEqual(manifest.spec.cases, ["A-01", "D-01"]);

  const results = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
  assert.equal(results.run, "smoke-run-001");
  assert.deepEqual(results.spec.cases, ["A-01", "D-01"]);
  assert.deepEqual(results.steps[3].cases, ["D-01"]);

  // Auto-filed finding carries step severity and cases
  const findings = fs.readFileSync(path.join(r.ctx.outDir, "findings.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "blocker");
  assert.deepEqual(findings[0].cases, ["D-01"]);

  const summary = fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8");
  assert.match(summary, /\[D-01\]/);
  assert.match(summary, /blocker/);

  // Without --run, spec.name produces a unique prefixed run ID so repeated runs don't collide
  const r2 = await run(p!, { cases: ["A-01"], spec, log: () => {} });
  assert.match(r2.ctx.run, /^named-smoke-\d{8}-\d{4}-[a-z0-9]+$/);
  const r3 = await run(p!, { cases: ["A-01"], spec, log: () => {} });
  assert.notEqual(r2.ctx.run, r3.ctx.run);

  // Unknown case fails fast
  await assert.rejects(() => run(p!, { cases: ["NOPE-99"], log: () => {} }), /no case "NOPE-99"/);
});
