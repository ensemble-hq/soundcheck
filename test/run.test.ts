// A whole run against a local page, with a scripted model in place of a real one: the explore
// runner's tools, the host guard, findings, a script step and a manual step.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import type { ToolResult, Turn } from "../src/models/types.js";
import { run } from "../src/run.js";
import { refOf } from "./helpers.js";

const PAGE = `<!doctype html><title>Notes</title>
<label>Name <input id=name></label><button id=save onclick="document.getElementById('out').textContent='Saved: '+document.getElementById('name').value">Save</button>
<p id=out></p><a href="https://evil.example/">elsewhere</a>`;

let server: http.Server;
let base = "";
let dir = "";

before(async () => {
  server = http.createServer((_q, r) => r.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  fs.mkdirSync(path.join(dir, "areas"));
  fs.writeFileSync(
    path.join(dir, "soundcheck.yaml"),
    `version: 1\nname: Local\ntargets:\n  local: { url: "${base}" }\napp:\n  signIn: { kind: none }\nmodels:\n  explorer: { provider: anthropic, model: fake, pricePerMTok: { input: 1, output: 1 } }\n`,
  );
  fs.writeFileSync(
    path.join(dir, "areas", "notes.yaml"),
    `id: notes\ntitle: Notes\njourneys:\n  - id: save\n    steps:\n      - explore: { goal: Save a note named hello, expect: [The page says Saved hello] }\n      - script: { run: "test -n \\"$SOUNDCHECK_RUN\\" && echo ran $SOUNDCHECK_AREA" }\n      - manual: { checklist: [Looks right on a phone] }\n`,
  );
  process.env.SOUNDCHECK_STATE_DIR = path.join(dir, "state");
});

after(() => {
  server.close();
  useModel(null);
});

test("a run", async () => {
  const seen: string[] = [];
  useModel(() => ({
    start: ({ system }) => {
      if (/independent judge/.test(system))
        return { label: "fake-judge", send: async () => ({ text: "", calls: [{ id: "j", name: "verdict", input: { expectations: [{ n: 1, verdict: "met", reason: "The page says Saved: hello" }] } }], stop: "tools", usage: { inputTokens: 100, outputTokens: 10 } }) };
      let n = 0;
      const ref = (results: ToolResult[] | undefined, name: string) => refOf(results, new RegExp(`"${name}"`));
      const t = (calls: Turn["calls"], text = ""): Turn => ({ text, calls, stop: calls.length ? "tools" : "done", usage: { inputTokens: 100, outputTokens: 10 } });
      return {
        label: "fake",
        async send({ results }) {
          for (const r of results ?? []) seen.push(r.text.split("\n")[0]);
          switch (n++) {
            case 0: return t([{ id: "1", name: "read_page", input: {} }]);
            case 1: return t([
              { id: "2", name: "type", input: { ref: ref(results, "Name"), text: "hello" } },
              { id: "3", name: "click", input: { ref: ref(results, "Save") } },
            ]);
            case 2: return t([{ id: "4", name: "read_page", input: {} }]);
            case 3:
              assert.match(results![0].text, /Saved: hello/);
              return t([{ id: "5", name: "navigate", input: { url: "https://evil.example/" } }, { id: "6", name: "type_secret", input: { ref: "e1", secret: "password" } }]);
            case 4: return t([{ id: "7", name: "report_finding", input: { title: "Nothing confirms the save", severity: "minor", what: "No toast after Save." } }]);
            default: return t([{ id: "8", name: "finish", input: { outcome: "passed", summary: "Saved hello.", expectations: [{ n: 1, result: "met", evidence: "Saved: hello" }] } }]);
          }
        },
      };
    },
  }));
  const { project, problems } = load(dir);
  assert.deepEqual(problems, []);
  const r = await run(project!, { log: () => {} });
  const status = r.records.map((x) => `${x.kind}:${x.status}`);
  assert.deepEqual(status, ["explore:passed", "script:passed", "manual:waiting"]);
  assert.ok(seen.some((s) => /evil\.example is not an allowed host/.test(s)), seen.join("\n"));
  assert.ok(seen.some((s) => /no secret "password"/.test(s)));
  const findings = fs.readFileSync(path.join(r.ctx.outDir, "findings.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].journey, "save");
  assert.ok(fs.existsSync(findings[0].evidence[0]));
  const results = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
  assert.equal(results.spend.tokens, 7 * 110); // six agent turns and the judge's one
  // Per step: the explore step's agent and judge; the script and manual steps used none.
  const one = { total: 770, input: 700, output: 70, cacheRead: 0, cacheWrite: 0, usd: 0.00077 };
  assert.deepEqual(results.steps[0].tokens, { ...one, byModel: { "anthropic/fake": one } });
  assert.equal(results.steps[1].tokens, undefined);
  assert.equal(results.phases[0].tokens, 770);
  assert.deepEqual(results.spend.byModel, { "anthropic/fake": one });
  assert.match(fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8"), /\| 1 explore \| ✓ passed \|  \| 770 · \$0\.0008 \|/);
  assert.equal(results.steps[0].expectations[0].judge.verdict, "met");
  assert.match(fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8"), /1 passed|2 passed/);
  assert.match(fs.readFileSync(path.join(r.ctx.outDir, "MANUAL.md"), "utf8"), /Looks right on a phone/);
});
