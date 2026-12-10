import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import type { ToolResult, Turn } from "../src/models/types.js";
import { run } from "../src/run.js";
import { call, masterYaml, project, refOf, serve, turn } from "./helpers.js";

let srv: Awaited<ReturnType<typeof serve>>;
before(async () => {
  srv = await serve({
    "/": `<!doctype html><title>Home</title><label>Name <input id=n></label>
          <button onclick="document.querySelector('p').textContent='Saved: '+document.getElementById('n').value">Save</button><p></p>`,
  });
});
after(async () => {
  await srv.close();
  useModel(null);
});

test("two-tier orchestrator delegates browser work to navigator and tracks both models", async () => {
  const dir = project(
    `version: 1
name: Local
targets:
  local: { url: "${srv.base}" }
app:
  signIn: { kind: none }
models:
  explorer: { provider: anthropic, model: claude-sonnet-5-5, pricePerMTok: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }
  navigator: { provider: anthropic, model: claude-haiku-5-5, pricePerMTok: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } }
navigator: navigator
judge: { model: explorer, screenshots: 1 }
`,
    {
      core: `id: core
title: Core
journeys:
  - id: save
    steps:
      - cases: [C-01, C-02]
        explore:
          goal: Save hello via navigator
          expect: ["Saved: hello is shown"]
`,
    },
  );

  let orchTurns = 0;
  let navTurns = 0;
  let navToolsCount = 0;
  let orchToolsCount = 0;

  useModel((cfg) => ({
    start: ({ system, tools }) => {
      if (/independent judge/.test(system)) {
        return {
          label: "fake-judge",
          send: async () => ({
            text: "",
            calls: [{ id: "jv1", name: "verdict", input: { expectations: [{ n: 1, verdict: "met", reason: "Saved: hello" }] } }],
            stop: "tools",
            usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500 },
          }),
        };
      }
      if (cfg.model === "claude-haiku-5-5") {
        navToolsCount = tools.length;
        return {
          label: "fake-haiku",
          async send({ results }): Promise<Turn> {
            switch (navTurns++) {
              case 0: return { ...turn([call("read_page", {})]), usage: { inputTokens: 50, outputTokens: 10, cacheWriteTokens: 200 } };
              case 1:
                return {
                  ...turn([
                    call("type", { ref: refOf(results, /"Name"/), text: "hello" }),
                    call("click", { ref: refOf(results, /"Save"/) }),
                  ]),
                  usage: { inputTokens: 20, outputTokens: 15, cacheReadTokens: 200 },
                };
              case 2: return { ...turn([call("read_page", {})]), usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 200 } };
              default:
                assert.match(results![0].text, /Saved: hello/);
                return {
                  ...turn([call("done", { summary: "Filled Name and clicked Save", observation: "Saved: hello" })]),
                  usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 200 },
                };
            }
          },
        };
      }
      orchToolsCount = tools.length;
      return {
        label: "fake-sonnet",
        async send({ results }): Promise<Turn> {
          switch (orchTurns++) {
            case 0:
              return {
                ...turn([call("run_browser_task", { task: "Type hello into Name and click Save", expect: "Paragraph shows Saved: hello" })]),
                usage: { inputTokens: 100, outputTokens: 25 },
              };
            default: {
              const payload = JSON.parse(results![0].text);
              assert.equal(payload.status, "done");
              assert.match(payload.observation, /Saved: hello/);
              return {
                ...turn([call("finish", { outcome: "passed", summary: "Delegated save passed", expectations: [{ n: 1, result: "met", evidence: "Saved: hello" }] })]),
                usage: { inputTokens: 100, outputTokens: 25 },
              };
            }
          }
        },
      };
    },
  }));

  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  const r = await run(p!, { run: "two-tier-ok", log: () => {} });
  assert.equal(r.records[0].status, "passed");
  assert.ok(orchToolsCount > navToolsCount, "navigator receives fewer high-level tools than orchestrator");

  const results = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
  assert.ok(results.spend.byModel["anthropic/claude-sonnet-5-5"], "explorer spend recorded");
  assert.ok(results.spend.byModel["anthropic/claude-haiku-5-5"], "navigator spend recorded");
  assert.ok(results.steps[0].tokens.byModel["anthropic/claude-haiku-5-5"].cacheRead > 0);
  const transcript = fs.readFileSync(path.join(r.ctx.outDir, "core/save/step-1-explore/transcript.jsonl"), "utf8");
  assert.match(transcript, /"actor":"navigator"/);
});

test("navigator escalates on stuck=true and orchestrator recovers directly", async () => {
  const dir = project(
    `version: 1
name: Local
targets:
  local: { url: "${srv.base}" }
app:
  signIn: { kind: none }
models:
  explorer: { provider: anthropic, model: claude-sonnet-5-5 }
  navigator: { provider: anthropic, model: claude-haiku-5-5 }
navigator: navigator
judge: false
`,
    {
      core: `id: core
title: Core
journeys:
  - id: escalate
    steps:
      - explore:
          goal: Recover if navigator gets stuck
          expect: ["Saved: recovered"]
`,
    },
  );

  let orchTurns = 0;
  let sawEscalation = false;
  useModel((cfg) => ({
    start: () => {
      if (cfg.model === "claude-haiku-5-5") {
        return {
          label: "fake-haiku",
          async send(): Promise<Turn> {
            return turn([call("done", { stuck: true, summary: "Unsure which field to fill" })]);
          },
        };
      }
      return {
        label: "fake-sonnet",
        async send({ results }): Promise<Turn> {
          switch (orchTurns++) {
            case 0: return turn([call("run_browser_task", { task: "Fill Name and Save" })]);
            case 1: {
              const payload = JSON.parse(results![0].text);
              assert.equal(payload.status, "escalated");
              sawEscalation = true;
              return turn([call("read_page", {})]);
            }
            case 2:
              return turn([
                call("type", { ref: refOf(results, /"Name"/), text: "recovered" }),
                call("click", { ref: refOf(results, /"Save"/) }),
              ]);
            case 3: return turn([call("read_page", {})]);
            default:
              assert.match(results![0].text, /Saved: recovered/);
              return turn([call("finish", { outcome: "passed", summary: "Recovered directly", expectations: [{ n: 1, result: "met", evidence: "Saved: recovered" }] })]);
          }
        },
      };
    },
  }));

  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  const r = await run(p!, { run: "two-tier-esc", log: () => {} });
  assert.equal(r.records[0].status, "passed");
  assert.ok(sawEscalation);
});
