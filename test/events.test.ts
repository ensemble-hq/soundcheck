// The events a host follows (docs/EVENTS.md): every line valid against schema/events.schema.json's
// definitions, numbered, in a fixed order (run, phase, area, unit, step), with progress and
// findings where they happen, and --events written line by line as the run goes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RunEventSchema, type RunEvent } from "../src/events.js";
import { load } from "../src/load.js";
import { run } from "../src/run.js";
import { masterYaml, project, serve } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "..", "src", "cli.ts");
const quiet = { log: () => {} };

function loaded(dir: string) {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}

/**
 * Checks the order docs/EVENTS.md promises: run-started first and run-finished last; phases,
 * areas, units and steps nested and closed; progress and findings only inside a unit; seq 1, 2, 3.
 */
function checkOrder(events: RunEvent[]) {
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  assert.equal(events[0].type, "run-started");
  assert.equal(events.at(-1)!.type, "run-finished");
  let phase: string | null = null;
  let area: string | null = null;
  let unit: string | null = null;
  let step: number | null = null;
  for (const e of events.slice(1, -1)) {
    assert.equal(e.v, 1);
    assert.equal(e.run, events[0].run);
    switch (e.type) {
      case "phase-started":
        assert.equal(phase, null);
        phase = e.phase;
        break;
      case "phase-finished":
        assert.ok(phase === e.phase || (phase === null && e.status === "skipped"), `phase-finished ${e.phase} in ${phase}`);
        assert.equal(unit, null);
        assert.equal(area, null);
        phase = null;
        break;
      case "area-started":
        assert.equal(e.phase, phase);
        assert.equal(area, null);
        area = e.area;
        break;
      case "area-finished":
        assert.equal(e.area, area);
        assert.equal(unit, null);
        area = null;
        break;
      case "unit-started":
        assert.equal(e.phase, phase);
        assert.equal(unit, null);
        if (e.unitKind === "journey") assert.equal(e.area, area);
        unit = e.unit;
        break;
      case "unit-finished":
        assert.equal(e.unit, unit);
        assert.equal(step, null);
        unit = null;
        break;
      case "step-started":
        assert.equal(e.unit, unit);
        assert.equal(step, null);
        step = e.step;
        break;
      case "progress":
        assert.equal(e.unit, unit);
        assert.equal(e.step, step);
        break;
      case "step-finished":
        assert.equal(e.unit, unit);
        assert.ok(step === null || step === e.step, `step-finished ${e.step} after step-started ${step}`);
        assert.equal(e.record.unit, e.unit);
        step = null;
        break;
      case "finding":
        assert.equal(e.unit, unit);
        break;
      case "preflight":
        assert.equal(e.phase, phase);
        break;
    }
  }
}

test("a whole run's events: valid, numbered, nested, with progress, findings, kinds and cases", async () => {
  const srv = await serve({ "/api/items": (_q, res) => res.writeHead(500).end("{}") });
  try {
    const tap = `printf '1..2\\n'; sleep 0.3; echo 'ok 1 - a'; sleep 0.3; echo 'ok 2 - b'`;
    const dir = project(masterYaml(srv.base, "onFail: continue\nautomated:\n  tasks:\n    - { id: lint, run: \"true\" }\n"), {
      unit: `id: unit\ntitle: Unit tests\nkind: tests\njourneys:\n  - id: math\n    steps:\n      - suite: { run: ${JSON.stringify(tap)} }\n`,
      web: [
        "id: web",
        "title: Web",
        "journeys:",
        "  - id: ok",
        "    steps:",
        '      - script: { run: "true" }',
        "  - id: items",
        "    steps:",
        "      - api: { url: /api/items }",
        "        cases: [D-01, D-02]",
        "        severity: blocker",
        '      - script: { run: "true" }',
      ].join("\n"),
      access: `id: access\ntitle: Access\nkind: security\njourneys:\n  - id: outsider\n    steps:\n      - script: { run: "true" }\n`,
    });
    const events: RunEvent[] = [];
    const r = await run(loaded(dir), { ...quiet, onEvent: (e) => events.push(e), preflight: false });
    assert.equal(r.status, "failed");
    for (const e of events) RunEventSchema.parse(JSON.parse(JSON.stringify(e)));
    checkOrder(events);
    const line = (e: RunEvent) =>
      e.type === "area-started" ? `area ${e.area} (${e.kind})` : e.type === "unit-started" ? `unit ${e.unit}` : e.type === "step-finished" ? `  ${e.step}: ${e.status}` : e.type === "phase-started" ? `phase ${e.phase}` : e.type === "finding" ? `  finding ${e.finding.severity} ${e.finding.title}` : null;
    assert.deepEqual(events.map(line).filter(Boolean), [
      "phase automated",
      "unit automated:lint",
      "  0: passed",
      "area unit (tests)",
      "unit automated:unit/math",
      "  0: passed",
      "phase e2e",
      "area web (e2e)",
      "unit e2e:web/ok",
      "  0: passed",
      "unit e2e:web/items",
      "  finding blocker D-01, D-02: api step 1 of items failed",
      "  0: failed",
      "  1: skipped",
      "phase security",
      "area access (security)",
      "unit security:access/outsider",
      "  0: passed",
    ]);
    const progress = events.filter((e) => e.type === "progress").map((e) => (e.type === "progress" ? `${e.passed}/${e.total}` : ""));
    assert.deepEqual(progress, ["0/2", "1/2", "2/2"]);
    const started = events.find((e) => e.type === "step-started" && e.unit === "e2e:web/items");
    assert.deepEqual(started && started.type === "step-started" ? [started.kind, started.cases, started.severity] : null, ["api", ["D-01", "D-02"], "blocker"]);
    const failed = events.find((e) => e.type === "step-finished" && e.status === "failed");
    assert.ok(failed?.type === "step-finished");
    assert.deepEqual([failed.record.areaKind, failed.record.cases, failed.record.severity, failed.record.findings], ["e2e", ["D-01", "D-02"], "blocker", 1]);
    const unitEnd = events.find((e) => e.type === "unit-finished" && e.unit === "e2e:web/items");
    assert.deepEqual(unitEnd?.type === "unit-finished" ? [unitEnd.status, unitEnd.steps.failed, unitEnd.steps.skipped] : null, ["failed", 1, 1]);
    const areaEnd = events.find((e) => e.type === "area-finished" && e.area === "web");
    assert.deepEqual(areaEnd?.type === "area-finished" ? [areaEnd.status, areaEnd.journeys.passed, areaEnd.journeys.failed] : null, ["failed", 1, 1]);
    const end = events.at(-1)!;
    assert.deepEqual(end.type === "run-finished" ? [end.status, end.exitCode, end.findings] : null, ["failed", 1, 1]);
  } finally {
    await srv.close();
  }
});

test("cached and blocked units still open and close, with no step-started", async () => {
  const dir = project(masterYaml("http://127.0.0.1:9", "automated:\n  tasks:\n    - { id: a, run: \"exit 1\" }\n    - { id: b, run: \"true\", needs: [a] }\n"), {});
  const events: RunEvent[] = [];
  await run(loaded(dir), { ...quiet, onEvent: (e) => events.push(e) });
  checkOrder(events);
  const b = events.filter((e) => "unit" in e && e.unit === "automated:b").map((e) => e.type);
  assert.deepEqual(b, ["unit-started", "step-finished", "unit-finished"]);
});

test("the checked-in schema/events.schema.json is the one the definitions make", () => {
  const file = JSON.parse(fs.readFileSync(path.resolve(here, "..", "schema", "events.schema.json"), "utf8"));
  const made = z.toJSONSchema(RunEventSchema, { io: "output", unrepresentable: "any" });
  const { $id, title, description, ...rest } = file;
  assert.ok($id && title && description);
  assert.deepEqual(rest, JSON.parse(JSON.stringify(made)), "run npm run build");
});

test("--events: one line per event, appended, written while the run goes on", async () => {
  const dir = project(masterYaml("http://127.0.0.1:9"), {});
  const events = path.join(dir, "events.ndjson");
  // The second step reads the events file from inside the run: its own step-started is already there.
  fs.writeFileSync(
    path.join(dir, "areas", "live.yaml"),
    [
      "id: live",
      "title: Live",
      "journeys:",
      "  - id: j",
      "    steps:",
      '      - script: { run: "true" }',
      "      - script:",
      `          run: grep -q '"type":"step-started","phase":"e2e","unit":"e2e:live/j","area":"live","journey":"j","step":1' "$EVENTS"`,
      `          env: { EVENTS: ${JSON.stringify(events)} }`,
    ].join("\n"),
  );
  const sh = (...args: string[]) =>
    new Promise<number | null>((ok) => {
      const env = { ...process.env };
      delete env.SOUNDCHECK_LEDGER;
      const c = spawn(process.execPath, ["--import", "tsx", cli, "run", dir, "--no-preflight", ...args], { env, stdio: "ignore" });
      c.on("close", ok);
    });
  assert.equal(await sh("--events", events), 0);
  assert.equal(await sh("--events", events, "--run", "second"), 0);
  const lines = fs.readFileSync(events, "utf8").split("\n");
  assert.equal(lines.at(-1), "", "every line ends with a newline");
  const parsed = lines.filter(Boolean).map((l) => RunEventSchema.parse(JSON.parse(l)));
  const runs = parsed.filter((e) => e.type === "run-started");
  assert.equal(runs.length, 2, "appended, not replaced");
  assert.equal(runs[1].run, "second");
  checkOrder(parsed.slice(0, parsed.indexOf(runs[1])));
  checkOrder(parsed.slice(parsed.indexOf(runs[1])));
});
