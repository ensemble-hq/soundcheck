#!/usr/bin/env node
/**
 * soundcheck check   [dir] [--setup] [--secrets]     validate the contract; write SETUP.md; test the secrets
 * soundcheck list    [dir] [--wave w] [--phase p]    what a run would do, step by step
 * soundcheck setup   [dir] [account...] [--human]    sign accounts in and save their sessions
 * soundcheck run     [dir] [--phase p,q] [--task t] [--target t] [--wave w] [--area a,b] [--journey j]
 *                    [--only spec,explore] [--fresh] [--keep-going] [--json] [--run id] [--ask] [--force]
 * soundcheck schema                                  print where the JSON Schemas are
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needs, probe, setupDoc } from "./check.js";
import { makeContext } from "./context.js";
import { ago, coversOf, deployedVersion, planJourney, type Deployed } from "./changes.js";
import type { RunContext } from "./context.js";
import { PhaseId, type Area, type Journey, type StepKind } from "./contract.js";
import { Vault } from "./secrets.js";
import { Ledger, ledgerPath } from "./ledger.js";
import { load, loadRunSpec, targetOf, type Project } from "./load.js";
import { planAutomated } from "./runners/automated.js";
import { configuredPhases, kindOf, run, selectAreas, selectPhases, selectStepsForCases, mark } from "./run.js";
import { setup } from "./setup.js";

const HELP = `Soundcheck: end-to-end tests for any web app, from a contract the project fills in.

  soundcheck check [dir] [--setup] [--secrets]
      Validate soundcheck.yaml and its area files. --setup writes SETUP.md, the list of
      accounts, vault items and keys to create. --secrets checks each one can be read.
  soundcheck list [dir] [--phase <p,q>] [--wave <id>] [--area <a,b>] [--case <c1,c2>] [--spec <file>]
      Show what a run would do, and which automated tasks are unchanged since they passed.
  soundcheck setup [dir] [account ...] [--human] [--target <t>]
      Sign accounts in to the app and their integrations and save the sessions.
      --human opens a visible browser for sign-ins a person must do.
  soundcheck run [dir] [--phase <automated,e2e,security>] [--task <t,u>]
                 [--target <t>] [--wave <id>] [--area <a,b>] [--journey <j,k>]
                 [--case <c1,c2>] [--spec <file>] [--only <spec,explore,script,manual,api>]
                 [--fresh] [--keep-going] [--json] [--run <id>] [--ask] [--force]
      Run it: the automated tasks, then e2e, then security (the configured ones, or
      --phase in the order given). --task runs only those tasks; --area and the other
      area options run only the area phases. A task whose inputs haven't changed since
      it passed is cached; --fresh runs it anyway. A failed phase stops the next ones
      unless --keep-going. --json prints results.json (progress goes to stderr).
      Evidence and SUMMARY.md go in <dir>/.soundcheck/runs/<run>.

dir defaults to the current directory. https://github.com/ensemble-hq/soundcheck`;

function parse(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (["target", "wave", "area", "journey", "case", "spec", "only", "run", "phase", "task"].includes(k) && argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

/** What each target runs, found once, for `list`. */
const deployedFor = new Map<string, Promise<Deployed>>();
let listVault: Vault | undefined;

/** For `list`: whether a journey would run, and why, without making a run folder. */
async function journeyState(p: Project, phase: string, a: Area, j: Journey, target: string | undefined, fresh: boolean): Promise<string> {
  if (!coversOf(a, j).length) return "";
  const t = targetOf(p, j.target ?? target);
  const vault = (listVault ??= new Vault(p.master.vault));
  const ctx = { project: p, vault, inbox: null, run: "list", stateDir: "", outDir: "", target: t } as RunContext;
  if (!deployedFor.has(t.key)) deployedFor.set(t.key, deployedVersion(ctx));
  const plan = planJourney(ctx, phase, a, j, await deployedFor.get(t.key)!, new Ledger(ledgerPath(p.dir)), fresh);
  if (plan.cached) return `cached: unchanged since run ${plan.cached.run}, ${ago(plan.cached.at)} ago`;
  return plan.why ? `runs: ${plan.why}` : `runs: no pass on its ${plan.files} covered file${plan.files === 1 ? "" : "s"} as they are now, within ${p.master.changes.ttl}`;
}

const phasesFlag = (v: string | true | undefined) => {
  const l = list(v);
  for (const ph of l ?? []) if (!PhaseId.safeParse(ph).success) throw new Error(`no phase "${ph}": automated, e2e or security`);
  return l as PhaseId[] | undefined;
};

const list = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

function loadOrExit(dir: string): Project {
  const { project, problems } = load(dir);
  for (const p of problems) console.error(`${p.file}${p.where ? ` ${p.where}` : ""}: ${p.message}`);
  if (!project || problems.length) {
    console.error(`\n${problems.length} problem${problems.length === 1 ? "" : "s"}: fix the contract and run soundcheck check again.`);
    process.exit(2);
  }
  return project;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const { flags, rest } = parse(args);
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  switch (cmd) {
    case "check": {
      const p = loadOrExit(rest[0] ?? ".");
      const ns = needs(p);
      const bad = flags.secrets ? await probe(p, ns) : undefined;
      const tasks = p.master.automated?.tasks.length ?? 0;
      console.log(`${p.master.name}: contract OK. ${tasks ? `${tasks} automated task${tasks === 1 ? "" : "s"}, ` : ""}${p.areas.length} areas, ${p.areas.reduce((n, a) => n + a.journeys.length, 0)} journeys. Phases: ${selectPhases(p, {}).join(" → ")}.`);
      if (flags.setup) {
        const f = path.join(p.dir, "SETUP.md");
        fs.writeFileSync(f, setupDoc(p, ns, bad));
        console.log(`wrote ${path.relative(process.cwd(), f) || f}`);
      }
      if (bad) {
        const probed = ns.filter((n) => n.probe).length;
        console.log(`secrets: ${probed - bad.size} of ${probed} readable`);
        for (const [n, why] of bad) console.log(`  missing: ${n.what.trim()} (${why})`);
        if (bad.size) process.exit(1);
      }
      return;
    }
    case "list": {
      const p = loadOrExit(rest[0] ?? ".");
      const specFile = str("spec");
      const spec = specFile ? loadRunSpec(specFile) : undefined;
      const o = {
        phases: phasesFlag(flags.phase) ?? spec?.phases,
        tasks: list(flags.task) ?? spec?.tasks,
        wave: str("wave") ?? spec?.wave,
        areas: list(flags.area) ?? spec?.areas,
        journeys: list(flags.journey) ?? spec?.journeys,
        cases: list(flags.case) ?? spec?.cases,
        target: str("target") ?? spec?.target,
        fresh: flags.fresh === true || spec?.fresh === true,
      };
      const phases = selectPhases(p, o);
      console.log(`Phases: ${phases.join(" → ") || "none"}${configuredPhases(p).length > phases.length ? ` (configured: ${configuredPhases(p).join(", ")})` : ""}`);
      const caseSet = o.cases?.length ? new Set(o.cases) : null;
      for (const ph of phases) {
        if (ph === "automated") {
          console.log(`\nautomated: the project's own tests (in ${path.relative(process.cwd(), path.resolve(p.dir, p.master.root)) || "."})`);
          for (const t of planAutomated(p, new Ledger(ledgerPath(p.dir)), { only: o.tasks, fresh: o.fresh })) {
            const state = !t.fingerprint ? "always runs" : t.cached ? `cached: unchanged since run ${t.cached.run}` : `runs: ${t.files} input files changed or not passed yet`;
            console.log(`  ${t.task.id}${t.task.needs?.length ? ` (needs ${t.task.needs.join(", ")})` : ""}: ${(t.task.run ?? `serve ${t.task.serve?.run}`).split("\n")[0].slice(0, 80)} [${state}]`);
          }
          continue;
        }
        for (const a of selectAreas(p, { wave: o.wave, areas: o.areas, force: true }).filter((x) => x.phase === ph)) {
          const matchingJourneys = a.journeys.filter((j) => (!o.journeys?.length || o.journeys.includes(j.id)) && (!caseSet || selectStepsForCases(j, caseSet).size > 0));
          if (!matchingJourneys.length) continue;
          console.log(`\n${ph === "security" ? "security " : ""}${a.id}: ${a.title}`);
          for (const j of matchingJourneys) {
            const caseSteps = caseSet ? selectStepsForCases(j, caseSet) : null;
            const state = await journeyState(p, ph, a, j, o.target, o.fresh);
            console.log(`  ${j.id}${j.as ? ` (as ${j.as})` : ""}${j.onDemand ? " [on demand: --journey " + j.id + "]" : ""}${j.title ? `: ${j.title}` : ""}${state ? ` [${state}]` : ""}`);
            j.steps.forEach((s, i) => {
              if (caseSteps && !caseSteps.has(i)) return;
              const k = kindOf(s);
              const what = "spec" in s ? s.spec : "explore" in s ? s.explore.goal : "script" in s ? s.script.run : "api" in s ? `${s.api.method} ${s.api.url}` : `${s.manual.checklist.length} checks for ${s.manual.who}`;
              const cases = s.cases?.length ? ` [${s.cases.join(", ")}]` : "";
              console.log(`    ${i + 1}. ${k}: ${what.split("\n")[0].slice(0, 100)}${cases}`);
            });
          }
        }
      }
      return;
    }
    case "setup": {
      const p = loadOrExit(rest[0] && fs.existsSync(rest[0]) ? rest.shift()! : ".");
      const ctx = makeContext(p, { target: str("target") });
      const r = await setup(ctx, { accounts: rest, human: flags.human === true });
      console.log(`\n${r.ok.length} ready, ${r.needsHuman.length} need a person, ${r.failed.length} failed.`);
      if (r.failed.length) process.exit(1);
      return;
    }
    case "run": {
      const p = loadOrExit(rest[0] ?? ".");
      const specFile = str("spec");
      const spec = specFile ? loadRunSpec(specFile) : undefined;
      const kinds = (list(flags.only) as StepKind[] | undefined) ?? spec?.only;
      const json = flags.json === true;
      const r = await run(p, {
        phases: phasesFlag(flags.phase) ?? spec?.phases,
        tasks: list(flags.task) ?? spec?.tasks,
        fresh: flags.fresh === true || spec?.fresh === true,
        keepGoing: flags["keep-going"] === true || spec?.keepGoing === true,
        run: str("run"),
        target: str("target") ?? spec?.target,
        wave: str("wave") ?? spec?.wave,
        areas: list(flags.area) ?? spec?.areas,
        journeys: list(flags.journey) ?? spec?.journeys,
        cases: list(flags.case) ?? spec?.cases,
        spec: spec ? { ...spec, ...(specFile ? { file: specFile } : {}) } : undefined,
        kinds,
        ask: flags.ask === true,
        force: flags.force === true || spec?.force === true,
        ...(json ? { log: (l: string) => console.error(l) } : {}),
      });
      const by = (s: string) => r.records.filter((x) => x.status === s).length;
      if (json) process.stdout.write(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
      else {
        console.log(`\n${mark("passed")} ${by("passed")}  ${mark("cached")} ${by("cached")}  ${mark("failed")} ${by("failed")}  ${mark("blocked")} ${by("blocked")}  ${mark("waiting")} ${by("waiting")}  ${mark("skipped")} ${by("skipped")}${r.paused ? `\nPaused: ${r.paused}` : ""}`);
        const skippedPhases = r.phases.filter((ph) => ph.status === "skipped" && ph.summary !== "nothing selected");
        if (skippedPhases.length) console.log(`Not run: ${skippedPhases.map((ph) => `${ph.id} (${ph.summary})`).join(", ")}`);
        console.log(`Summary: ${path.join(r.ctx.outDir, "SUMMARY.md")}`);
      }
      process.exit(by("failed") ? 1 : 0);
    }
    case "schema": {
      const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "schema");
      console.log(`${dir}/soundcheck.schema.json\n${dir}/area.schema.json\n${dir}/run-spec.schema.json`);
      return;
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    default:
      console.error(`unknown command "${cmd}"\n\n${HELP}`);
      process.exit(2);
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
