// The catalog an agent picks from (`soundcheck list --json`), and running exactly the units it
// picked (`--unit`), with the run's own description. Everything runs locally; no model is called.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { catalog, resolveUnits } from "../src/catalog.js";
import { FileLedgerStore, Ledger } from "../src/ledger.js";
import { load } from "../src/load.js";
import { run } from "../src/run.js";
import { masterYaml, project, serve } from "./helpers.js";

const quiet = { log: () => {} };
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

const web = `id: web
title: Web
description: The web app's pages.
covers: ["src/web/**"]
journeys:
  - id: save
    title: Save a note
    description: A note typed in is saved and shown again after a reload.
    steps:
      - script: { run: "true" }
        description: Types a note and saves it.
      - script: { run: "true" }
  - id: billing
    steps:
      - script: { run: "true" }
  - id: first-signup
    onDemand: true
    steps:
      - script: { run: "true" }
`;

function setup(base: string) {
  const dir = project(
    masterYaml(base, `automated:\n  tasks:\n    - { id: lint, description: "Lints the TypeScript sources.", run: "true", inputs: ["src/**"] }\n    - { id: unit, run: "true" }\nsecurity:\n  exposed: true\n`).replace("app:\n  signIn: { kind: none }", 'app:\n  signIn: { kind: none }\n  notes: "A notes app."'),
    { web },
  );
  fs.mkdirSync(path.join(dir, "src", "web"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "web", "a.ts"), "1");
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}
const ledgerOf = (dir: string) => new Ledger(new FileLedgerStore(path.join(dir, ".soundcheck", "ledger.json")), () => {});

test("the catalog: every unit, what it checks, what it depends on, and whether it would run", async () => {
  const srv = await serve({ "/": "<p>home</p>" });
  try {
    const p = setup(srv.base);
    const c = await catalog(p, ledgerOf(p.dir));
    assert.equal(c.app, "A notes app.");
    assert.deepEqual(c.phases, ["automated", "e2e", "security"]);
    assert.deepEqual(
      c.units.map((u) => `${u.unit} ${u.state}`),
      ["automated:lint runs", "automated:unit runs", "e2e:web/save runs", "e2e:web/billing runs", "e2e:web/first-signup runs", "security:exposed runs"],
    );
    const lint = c.units[0];
    assert.equal(lint.description, "Lints the TypeScript sources.");
    assert.deepEqual(lint.inputs, ["src/**"]);
    assert.match(lint.recheck, / --unit automated:lint$/);
    const save = c.units.find((u) => u.unit === "e2e:web/save")!;
    assert.equal(save.description, "A note typed in is saved and shown again after a reload.");
    assert.deepEqual(save.area, { id: "web", title: "Web", kind: "e2e", description: "The web app's pages." });
    assert.deepEqual(save.inputs, ["src/web/**"]);
    assert.deepEqual(save.steps, [
      { n: 1, kind: "script", description: "Types a note and saves it.", what: "true" },
      { n: 2, kind: "script", what: "true" },
    ]);
    assert.equal(c.units.find((u) => u.unit === "e2e:web/first-signup")!.onDemand, true);
    assert.match(c.units.find((u) => u.unit === "security:exposed")!.description!, /must not serve/);

    // After a run: a task with unchanged inputs is cached. (No target version: journeys always run.)
    await run(p, quiet);
    const after = await catalog(p, ledgerOf(p.dir));
    assert.equal(after.units[0].state, "cached");
    assert.match(after.units[0].why, /^unchanged since run sc-/);
    assert.equal(after.units[1].state, "runs");
    assert.equal(after.units[1].why, "no `inputs`: always runs");
  } finally {
    await srv.close();
  }
});

test("--unit runs exactly the units named, on-demand journeys too; --description is kept", async () => {
  const srv = await serve({ "/": "<p>home</p>" });
  try {
    const p = setup(srv.base);
    const r = await run(p, { ...quiet, units: ["e2e:web/first-signup", "automated:lint", "security:exposed"], description: "Fix: notes lost on reload (#123)" });
    assert.deepEqual([...new Set(r.records.map((x) => x.unit))], ["automated:lint", "e2e:web/first-signup", "security:exposed"]);
    const res = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
    assert.equal(res.description, "Fix: notes lost on reload (#123)");
    assert.match(fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8"), /\*\*passed\*\*\. Fix: notes lost on reload \(#123\)/);
    assert.equal(res.steps[0].description, "Lints the TypeScript sources.");

    const one = await run(p, { ...quiet, units: ["e2e:web/save"] });
    assert.deepEqual(one.records.map((x) => `${x.unit} ${x.step} ${x.description ?? "-"}`), ["e2e:web/save 0 Types a note and saves it.", "e2e:web/save 1 -"]);
    assert.deepEqual(one.phases.map((ph) => ph.id), ["e2e"]);

    assert.throws(() => resolveUnits(p, ["e2e:web/nope"]), /no unit "e2e:web\/nope" \(soundcheck list --json shows them\)/);
    assert.throws(() => resolveUnits(p, ["security:headers"]), /no unit "security:headers"/);
    assert.throws(() => resolveUnits(p, ["automated:web/save"]), /no unit/);
  } finally {
    await srv.close();
  }
});

test("soundcheck list --json", async () => {
  const srv = await serve({ "/": "<p>home</p>" });
  try {
    const p = setup(srv.base);
    const out = await new Promise<string>((ok, bad) => {
      const c = spawn(process.execPath, ["--import", "tsx", cli, "list", p.dir, "--json"]);
      let s = "";
      c.stdout.on("data", (d) => (s += d));
      c.on("close", (code) => (code === 0 ? ok(s) : bad(new Error(`exit ${code}`))));
    });
    const c = JSON.parse(out);
    assert.equal(c.project, "Local");
    assert.equal(c.units.length, 6);
    assert.ok(c.units.every((u: { recheck: string }) => / --unit \S+$/.test(u.recheck)));
  } finally {
    await srv.close();
  }
});
