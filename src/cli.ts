#!/usr/bin/env node
/**
 * soundcheck check   [dir] [--setup] [--secrets]     validate the contract; write SETUP.md; test the secrets
 * soundcheck list    [dir] [--wave w] [--phase p] [--json]   every unit a run would do, and what each checks
 * soundcheck setup   [dir] [account...] [--human]    sign accounts in and save their sessions
 * soundcheck preflight [dir] [run's selection options] [--json]   what a run would find before it spends anything
 * soundcheck run     [dir] [--phase p,q] [--task t] [--check c] [--target t] [--wave w] [--area a,b] [--journey j]
 *                    [--only spec,explore] [--changed file] [--fresh] [--keep-going] [--no-preflight] [--json] [--events file] [--run id] [--ask] [--force]
 * soundcheck schema                                  print where the JSON Schemas are
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needs, probe, setupDoc } from "./check.js";
import { makeContext } from "./context.js";
import { PhaseId, type StepKind } from "./contract.js";
import { Vault } from "./secrets.js";
import { Ledger, openLedgerStore } from "./ledger.js";
import { load, loadRunSpec, type Project } from "./load.js";
import { catalog } from "./catalog.js";
import { readChanged } from "./changes.js";
import { configuredPhases, preflightOnly, run, selectPhases, mark, EXIT_CODES, type RunEvent } from "./run.js";
import { setup } from "./setup.js";

const HELP = `Soundcheck: end-to-end tests for any web app, from a contract the project fills in.

  soundcheck check [dir] [--setup] [--secrets]
      Validate soundcheck.yaml and its area files. --setup writes SETUP.md, the list of
      accounts, vault items and keys to create. --secrets checks each one can be read.
  soundcheck list [dir] [--phase <p,q>] [--wave <id>] [--area <a,b>] [--journey <j,k>]
                  [--case <c1,c2>] [--changed <file>] [--spec <file>] [--json]
      Show every unit a run would do (tasks, checks, journeys), what each checks, and
      whether it would run or is cached. --json prints it for an agent to choose from.
  soundcheck setup [dir] [account ...] [--human] [--target <t>]
      Sign accounts in to the app and their integrations and save the sessions.
      --human opens a visible browser for sign-ins a person must do.
  soundcheck preflight [dir] [--target <t>] [--phase …] [--unit …] [--area …] [--json]
      What a run with the same options would check before it spends anything: the
      targets answer, model keys can be read, a browser starts, saved sessions still
      work (renewed when they don't, unless preflight.sessions is check). Exit code 0
      when all is well, 3 when something would block.
  soundcheck run [dir] [--phase <automated,e2e,security>] [--task <t,u>] [--check <c,d>]
                 [--target <t>] [--wave <id>] [--area <a,b>] [--journey <j,k>]
                 [--case <c1,c2>] [--spec <file>] [--only <spec,explore,script,manual,api,suite>]
                 [--changed <file>] [--fresh] [--keep-going] [--unit <u,v>] [--description <why>]
                 [--no-preflight] [--json] [--events <file>] [--run <id>] [--ask] [--force]
      Run it: the automated tasks, then e2e, then security (the configured ones, or
      --phase in the order given). --unit runs exactly those units, as list --json
      names them; --description says why, in results.json and SUMMARY.md.
      Before the first phase that needs the target, preflight checks what the run needs
      and blocks only what depends on a problem; --no-preflight skips it.
      --task runs only those tasks, --check only those
      security checks (dependencies, secrets, headers, exposed); --area and the other
      area options run only the areas. --journey takes ids, or <area>/<journey>.
      --changed names a file listing the files a change touched, one path per line
      from the repository root (- reads them from stdin): only the journeys whose
      covers match one run (and those without covers), and suite steps run only the
      tests the change reaches. A task whose inputs haven't changed since
      it passed is cached; --fresh runs it anyway. A failed phase stops the next ones
      unless --keep-going. --json prints results.json (progress goes to stderr).
      --events appends progress as JSON lines to a file (- for stdout), one line per
      event, written as it happens (docs/EVENTS.md), with a heartbeat every 15s.
      Evidence and SUMMARY.md go in <dir>/.soundcheck/runs/<run>; results.json is
      rewritten after every step.
      Exit code: 0 passed, 1 failed, 3 blocked, 4 paused (budget), 5 waiting for a
      person, 2 couldn't run (a bad contract, an error).

dir defaults to the current directory. https://github.com/ensemble-hq/soundcheck`;

function parse(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (["target", "wave", "area", "journey", "only", "run", "phase", "task", "check", "unit", "description", "events", "changed", "case", "spec"].includes(k) && argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

const phasesFlag = (v: string | true | undefined) => {
  const l = list(v);
  for (const ph of l ?? []) if (!PhaseId.safeParse(ph).success) throw new Error(`no phase "${ph}": automated, e2e or security`);
  return l as PhaseId[] | undefined;
};

const list = (v: string | true | undefined) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

/**
 * --changed <file>: the files a change touched, one path per line, from the repository root (as
 * `git diff --name-only` prints them). Blank lines and lines starting with # are ignored. `-`
 * reads the list from stdin.
 */
function changedFlag(v: string | true | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  if (v === true) throw new Error("--changed needs a file listing the changed files (one per line), or - for stdin");
  const text = fs.readFileSync(v === "-" ? 0 : v, "utf8");
  return readChanged(text);
}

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
      console.log(`${p.master.name}: contract OK. ${tasks ? `${tasks} automated task${tasks === 1 ? "" : "s"}, ` : ""}${p.master.security ? `security checks: ${Object.keys(p.master.security).filter((k) => p.master.security![k as keyof typeof p.master.security]).join(", ")}; ` : ""}${p.areas.length} areas, ${p.areas.reduce((n, a) => n + a.journeys.length, 0)} journeys. Phases: ${selectPhases(p, {}).join(" → ")}.`);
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
        checks: list(flags.check) ?? spec?.checks,
        wave: str("wave") ?? spec?.wave,
        areas: list(flags.area) ?? spec?.areas,
        journeys: list(flags.journey) ?? spec?.journeys,
        cases: list(flags.case) ?? spec?.cases,
        changed: changedFlag(flags.changed),
        target: str("target") ?? spec?.target,
        fresh: flags.fresh === true || spec?.fresh === true,
      };
      const ledger = new Ledger(await openLedgerStore(p, new Vault(p.master.vault)), (l) => console.error(l.trim()));
      const c = await catalog(p, ledger, o).finally(() => ledger.close());
      if (flags.json === true) {
        process.stdout.write(JSON.stringify(c, null, 2) + "\n");
        return;
      }
      console.log(`Phases: ${c.phases.join(" → ") || "none"}${configuredPhases(p).length > c.phases.length ? ` (configured: ${configuredPhases(p).join(", ")})` : ""}`);
      let heading = "";
      for (const u of c.units) {
        const h = u.kind === "task" ? `automated: the project's own tests (in ${path.relative(process.cwd(), path.resolve(p.dir, p.master.root)) || "."})` : u.kind === "check" ? "security checks" : `${u.area!.kind === "e2e" ? "" : `${u.area!.kind} `}${u.area!.id}: ${u.area!.title}`;
        if (h !== heading) console.log(`\n${(heading = h)}`);
        const state = `[${u.state}: ${u.why}]`;
        if (u.kind === "task") console.log(`  ${u.id}${u.needs ? ` (needs ${u.needs.join(", ")})` : ""}: ${u.steps![0].what.slice(0, 80)} ${state}`);
        else if (u.kind === "check") console.log(`  ${u.id}${u.title ? ` (${u.title})` : ""} ${state}`);
        else console.log(`  ${u.id}${u.as ? ` (as ${u.as})` : ""}${u.onDemand ? ` [on demand: --unit ${u.unit}]` : ""}${u.title ? `: ${u.title}` : ""} ${state}`);
        if (u.description) console.log(`      ${u.description}`);
        if (u.kind === "journey") for (const st of u.steps!) console.log(`    ${st.n}. ${st.kind}${st.cases?.length ? ` [${st.cases.join(", ")}]` : ""}${st.severity ? ` (${st.severity})` : ""}: ${st.what.slice(0, 100)}${st.description ? `\n         ${st.description}` : ""}`);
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
    case "preflight": {
      const p = loadOrExit(rest[0] ?? ".");
      const json = flags.json === true;
      const r = await preflightOnly(p, {
        phases: phasesFlag(flags.phase),
        tasks: list(flags.task),
        checks: list(flags.check),
        units: list(flags.unit),
        target: str("target"),
        wave: str("wave"),
        areas: list(flags.area),
        journeys: list(flags.journey),
        changed: changedFlag(flags.changed),
        kinds: list(flags.only) as StepKind[] | undefined,
        log: json ? (l) => console.error(l) : (l) => console.log(l),
      });
      const failed = r?.checks.filter((c) => c.status === "failed") ?? [];
      if (json) process.stdout.write(JSON.stringify(r ? { checks: r.checks, ms: r.ms, deployed: r.deployed } : { checks: [] }, null, 2) + "\n");
      else if (!r) console.log(p.master.preflight === false ? "Preflight is off (preflight: false)." : "Nothing to check: the selection opens no browser and uses no model.");
      else console.log(failed.length ? `\n${failed.length} problem${failed.length === 1 ? "" : "s"}: what depends on ${failed.length === 1 ? "it" : "them"} would be blocked.` : "\nAll clear.");
      process.exit(failed.length ? EXIT_CODES.blocked : 0);
    }
    case "run": {
      const p = loadOrExit(rest[0] ?? ".");
      const specFile = str("spec");
      const spec = specFile ? loadRunSpec(specFile) : undefined;
      const kinds = (list(flags.only) as StepKind[] | undefined) ?? spec?.only;
      const json = flags.json === true;
      const events = flags.events;
      if (events === true) throw new Error("--events needs a file, or - for stdout");
      if (events === "-" && json) throw new Error("--events - and --json both want stdout: give --events a file");
      // Append-only, one write per line, no buffer in between: a host can follow the file live.
      const fd = events === undefined ? null : events === "-" ? 1 : fs.openSync(events, "a");
      const onEvent = fd === null ? undefined : (e: RunEvent) => void fs.writeSync(fd, JSON.stringify(e) + "\n");
      const r = await run(p, {
        phases: phasesFlag(flags.phase) ?? spec?.phases,
        tasks: list(flags.task) ?? spec?.tasks,
        checks: list(flags.check) ?? spec?.checks,
        units: list(flags.unit) ?? spec?.units,
        description: str("description") ?? spec?.description,
        fresh: flags.fresh === true || spec?.fresh === true,
        keepGoing: flags["keep-going"] === true || spec?.keepGoing === true,
        ...(flags["no-preflight"] === true || spec?.preflight === false ? { preflight: false } : {}),
        run: str("run"),
        target: str("target") ?? spec?.target,
        wave: str("wave") ?? spec?.wave,
        areas: list(flags.area) ?? spec?.areas,
        journeys: list(flags.journey) ?? spec?.journeys,
        cases: list(flags.case) ?? spec?.cases,
        spec: spec ? { ...spec, ...(specFile ? { file: specFile } : {}) } : undefined,
        changed: changedFlag(flags.changed),
        kinds,
        ask: flags.ask === true,
        force: flags.force === true || spec?.force === true,
        ...(json || events === "-" ? { log: (l: string) => console.error(l) } : {}),
        ...(onEvent ? { onEvent } : {}),
      });
      if (fd !== null && fd !== 1) fs.closeSync(fd);
      const by = (s: string) => r.records.filter((x) => x.status === s).length;
      if (json) process.stdout.write(fs.readFileSync(path.join(r.ctx.outDir, "results.json"), "utf8"));
      else {
        console.log(`\n${mark("passed")} ${by("passed")}  ${mark("cached")} ${by("cached")}  ${mark("failed")} ${by("failed")}  ${mark("blocked")} ${by("blocked")}  ${mark("waiting")} ${by("waiting")}  ${mark("skipped")} ${by("skipped")}${r.paused ? `\nPaused: ${r.paused}` : ""}`);
        const skippedPhases = r.phases.filter((ph) => ph.status === "skipped" && ph.summary !== "nothing selected");
        if (skippedPhases.length) console.log(`Not run: ${skippedPhases.map((ph) => `${ph.id} (${ph.summary})`).join(", ")}`);
        console.log(`Summary: ${path.join(r.ctx.outDir, "SUMMARY.md")}`);
        if (r.status !== "passed") console.log(`Result: ${r.status} (exit ${EXIT_CODES[r.status]})`);
      }
      process.exit(EXIT_CODES[r.status]);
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

// 2: couldn't do it at all. A run's own outcomes have their own codes (EXIT_CODES).
main().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
