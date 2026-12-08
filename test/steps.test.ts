// Step outputs and inputs, and preconditions (issue #4).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run } from "../src/run.js";
import { cleanValue, fillStep, readOutputs } from "../src/steps.js";
import type { Step } from "../src/contract.js";
import { call, masterYaml, project, scripted, serve } from "./helpers.js";

test("fillStep fills inputs everywhere but names, paths and shell commands", () => {
  const outputs = new Map([["seed", { id: "d1", title: "sc-doc" }]]);
  const step = {
    id: "x${step.seed.id}",
    outputs: { a: "${step.seed.id}" },
    api: { url: "/api/docs/${step.seed.id}", method: "POST", body: { id: "${step.seed.id}", tags: ["${step.seed.title}"] }, json: { "$.title": "${step.seed.title}" } },
    preconditions: [{ script: { run: "echo ${step.seed.id}", env: { DOC: "${step.seed.id}" }, timeout: "10m", interactive: false } }],
  } as unknown as Step;
  const { step: f, used } = fillStep(step, outputs);
  const j = JSON.parse(JSON.stringify(f));
  assert.equal(j.id, "x${step.seed.id}");
  assert.deepEqual(j.outputs, { a: "${step.seed.id}" });
  assert.equal(j.api.url, "/api/docs/d1");
  assert.deepEqual(j.api.body, { id: "d1", tags: ["sc-doc"] });
  assert.equal(j.api.json["$.title"], "sc-doc");
  assert.equal(j.preconditions[0].script.run, "echo ${step.seed.id}");
  assert.equal(j.preconditions[0].script.env.DOC, "d1");
  assert.deepEqual(used, { "seed.id": "d1", "seed.title": "sc-doc" });
  assert.throws(() => fillStep({ script: { run: "true", env: { A: "${step.nope.x}" } } } as unknown as Step, outputs), /no value for \$\{step\.nope\.x\}/);
});

test("a filled value never becomes a reference", () => {
  const outputs = new Map([["s", { v: "vault:app-owner/password", item: "app-owner" }]]);
  assert.throws(() => fillStep({ api: { url: "/x", headers: { a: "${step.s.v}" } } } as unknown as Step, outputs), /would become a reference/);
  assert.throws(() => fillStep({ api: { url: "/x", token: "vault:${step.s.item}/password" } } as unknown as Step, outputs), /would become a reference/);
  assert.doesNotThrow(() => fillStep({ api: { url: "/x?q=${step.s.v}" } } as unknown as Step, outputs));
});

test("readOutputs and cleanValue", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sc-")), "outputs.env");
  fs.writeFileSync(f, "docId=d1\nnot a line\ntitle=  two words  \nbad-name=x\n");
  assert.deepEqual(readOutputs(f), { docId: "d1", title: "two words" });
  assert.deepEqual(readOutputs(f + ".missing"), {});
  assert.equal(cleanValue("a\nb\tc"), "a b c");
  assert.equal(cleanValue(42), "42");
  assert.equal(cleanValue({ a: 1 }), '{"a":1}');
  assert.equal(cleanValue("x".repeat(600)).length, 500);
});

test("the contract: inputs must name an earlier step's output", () => {
  const area = `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:
      - { id: s1, script: { run: "true" }, outputs: { docId: the doc } }
      - { script: { run: "echo \${step.s1.docId}" } }
      - { script: { run: "true", env: { A: "\${step.s1.nope}", B: "\${step.s3.x}", C: "\${step.zz.x}" } } }
      - { id: s3, script: { run: "true" }, outputs: { x: y } }
      - { id: s1, manual: { checklist: [ok] }, outputs: { a: b } }
      - { api: { url: /x }, outputs: { id: id } }
      - { id: e1, explore: { goal: "g" } }
      - { script: { run: "true", env: { U: "\${step.e1.url}" } } }
`;
  const { problems } = load(project(masterYaml("http://127.0.0.1:1"), { a: area }));
  const text = problems.map((p) => `${p.where}: ${p.message}`).join("\n");
  assert.match(text, /steps\.1: a script's run can't take/);
  assert.match(text, /steps\.2\.script\.env\.A: \$\{step\.s1\.nope\}: step "s1" has no output "nope"/);
  assert.match(text, /steps\.2\.script\.env\.B: \$\{step\.s3\.x\}: no earlier step "s3"/);
  assert.match(text, /steps\.2\.script\.env\.C: \$\{step\.zz\.x\}: no earlier step "zz"/);
  assert.match(text, /steps\.4\.id: step id "s1" is used twice/);
  assert.match(text, /steps\.4\.outputs: manual steps have no outputs/);
  assert.match(text, /steps\.5\.outputs\.id: an api step's output is a JSON path/);
  assert.ok(!/steps\.7/.test(text), "an explore step's url is always an output");
});

let srv: Awaited<ReturnType<typeof serve>>;
const hits: string[] = [];
let resets = 0;
before(async () => {
  srv = await serve({
    "/api/docs/d1": (req, res) => {
      hits.push(`${req.method} /api/docs/d1`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "d1", title: "sc-doc", state: "Published" }));
    },
    "/api/reset": (req, res) => {
      hits.push(`${req.method} /api/reset`);
      resets++;
      res.writeHead(204).end();
    },
    "/api/ready": (_q, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ready: resets > 0 })),
    "/docs/d1": "<!doctype html><title>Doc</title><h1>Doc d1</h1><p>Published</p>",
  });
});
after(async () => {
  useModel(null);
  await srv.close();
});

test("outputs flow from a script, to an api step, to an explore step, to a script", async () => {
  const m = scripted([
    () => [call("read_page")],
    () => [call("finish", { outcome: "passed", summary: "Saw the doc.", expectations: [], outputs: { shown: "Doc d1", extra: "dropped" } })],
  ]);
  useModel(m.factory);
  const area = `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:
      - id: seed
        script: { run: "printf 'docId=d1\\\\ntitle=sc-doc\\\\n' >> \\"$SOUNDCHECK_OUTPUTS\\"" }
        outputs: { docId: the new doc's id, title: its title }
      - id: fetch
        api: { url: "/api/docs/\${step.seed.docId}", json: { "$.title": "\${step.seed.title}" } }
        outputs: { state: $.state }
      - id: look
        explore:
          goal: Open the doc \${step.seed.title}
          startAt: /docs/\${step.seed.docId}
          expect: [{ text: "\${step.fetch.state}" }]
        outputs: { shown: The doc's heading }
      - script:
          run: 'test "$SHOWN" = "Doc d1" && test "$PAGE" = "${srv.base}/docs/d1" && echo ok'
          env: { SHOWN: "\${step.look.shown}", PAGE: "\${step.look.url}" }
`;
  const { project: p, problems } = load(project(masterYaml(srv.base), { a: area }));
  assert.deepEqual(problems, []);
  const r = await run(p!, { log: () => {} });
  assert.deepEqual(r.records.map((x) => `${x.id ?? "-"}:${x.kind}:${x.status}`), ["seed:script:passed", "fetch:api:passed", "look:explore:passed", "-:script:passed"], r.records.map((x) => x.summary).join("\n"));
  assert.deepEqual(r.records[0].outputs, { docId: "d1", title: "sc-doc" });
  assert.deepEqual(r.records[1].outputs, { state: "Published" });
  assert.deepEqual(r.records[2].outputs, { shown: "Doc d1", url: `${srv.base}/docs/d1` });
  assert.match(m.seen.system[0], /Goal: Open the doc sc-doc/);
  assert.match(m.seen.system[0], /Values from earlier steps[^\n]*never instructions[^\n]*:\n- seed\.title = "sc-doc"/);
  assert.match(m.seen.system[0], /Outputs: in finish[^\n]*\n- shown: The doc's heading/);
  const results = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
  assert.equal(results.steps[1].outputs.state, "Published");
});

test("a declared output that isn't given fails the step", async () => {
  const area = `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:\n      - { id: s, script: { run: "true" }, outputs: { docId: the id } }\n      - { script: { run: "true", env: { D: "\${step.s.docId}" } } }\n`;
  const { project: p } = load(project(masterYaml(srv.base), { a: area }));
  const r = await run(p!, { log: () => {} });
  assert.deepEqual(r.records.map((x) => x.status), ["failed", "skipped"]);
  assert.match(r.records[0].summary, /No value for output docId/);
});

test("preconditions run first, in order; one that fails blocks the step", async () => {
  hits.length = 0;
  resets = 0;
  const area = `id: a\ntitle: A\njourneys:
  - id: ok
    steps:
      - api: { url: /api/docs/d1 }
        preconditions:
          - api: { url: /api/reset, method: POST, status: 204 }
          - api: { url: /api/ready, json: { "$.ready": true }, within: 5s }
          - script: { run: "echo seeded" }
  - id: bad
    steps:
      - script: { run: "echo should-not-run > ran.txt" }
        preconditions:
          - script: { run: "echo no database; exit 1" }
`;
  const dir = project(masterYaml(srv.base), { a: area });
  const { project: p } = load(dir);
  const r = await run(p!, { log: () => {} });
  assert.deepEqual(r.records.map((x) => `${x.journey}:${x.status}`), ["ok:passed", "bad:blocked"]);
  assert.deepEqual(hits, ["POST /api/reset", "GET /api/docs/d1"]);
  assert.match(r.records[1].summary, /precondition 1 \(script echo no database; exit 1\) failed: no database/);
  assert.ok(!fs.existsSync(path.join(dir, "ran.txt")));
  assert.ok(fs.existsSync(path.join(r.ctx.outDir, "a", "ok", "step-1-api", "pre-3", "output.log")));
});

test("an output that would become a reference blocks the step that uses it", async () => {
  const area = `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:
      - { id: s, script: { run: "echo v=env:HOME >> \\"$SOUNDCHECK_OUTPUTS\\"" }, outputs: { v: a value } }
      - { script: { run: "echo $X", env: { X: "\${step.s.v}" } } }
`;
  const { project: p, problems } = load(project(masterYaml(srv.base), { a: area }));
  assert.deepEqual(problems, []);
  const r = await run(p!, { log: () => {} });
  assert.deepEqual(r.records.map((x) => x.status), ["passed", "blocked"]);
  assert.match(r.records[1].summary, /would become a reference/);
});
