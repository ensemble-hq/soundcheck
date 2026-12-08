#!/usr/bin/env node
/**
 * soundcheck check   [dir] [--setup] [--secrets]     validate the contract; write SETUP.md; test the secrets
 * soundcheck list    [dir] [--wave w]                what a run would do, step by step
 * soundcheck setup   [dir] [account...] [--human]    sign accounts in and save their sessions
 * soundcheck run     [dir] [--target t] [--wave w] [--area a,b] [--journey j] [--only spec,explore] [--ask] [--force]
 * soundcheck schema                                  print where the JSON Schemas are
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { needs, probe, setupDoc } from "./check.js";
import { makeContext } from "./context.js";
import type { StepKind } from "./contract.js";
import { load, type Project } from "./load.js";
import { kindOf, run, selectAreas, mark } from "./run.js";
import { setup } from "./setup.js";

const HELP = `Soundcheck: end-to-end tests for any web app, from a contract the project fills in.

  soundcheck check [dir] [--setup] [--secrets]
      Validate soundcheck.yaml and its area files. --setup writes SETUP.md, the list of
      accounts, vault items and keys to create. --secrets checks each one can be read.
  soundcheck list [dir] [--wave <id>] [--area <a,b>]
      Show what a run would do.
  soundcheck setup [dir] [account ...] [--human] [--target <t>]
      Sign accounts in to the app and their integrations and save the sessions.
      --human opens a visible browser for sign-ins a person must do.
  soundcheck run [dir] [--target <t>] [--wave <id>] [--area <a,b>] [--journey <j,k>]
                 [--only <spec,explore,script,manual,api>] [--ask] [--force]
      Run it. Evidence and SUMMARY.md go in <dir>/.soundcheck/runs/<run>.

dir defaults to the current directory. https://github.com/ensemble-hq/soundcheck`;

function parse(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (["target", "wave", "area", "journey", "only", "run"].includes(k) && argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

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
      console.log(`${p.master.name}: contract OK. ${p.areas.length} areas, ${p.areas.reduce((n, a) => n + a.journeys.length, 0)} journeys.`);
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
      for (const a of selectAreas(p, { wave: str("wave"), areas: list(flags.area), force: true })) {
        console.log(`\n${a.id}: ${a.title}`);
        for (const j of a.journeys) {
          console.log(`  ${j.id}${j.as ? ` (as ${j.as})` : ""}${j.onDemand ? " [on demand: --journey " + j.id + "]" : ""}${j.title ? `: ${j.title}` : ""}`);
          j.steps.forEach((s, i) => {
            const k = kindOf(s);
            const what = "spec" in s ? s.spec : "explore" in s ? s.explore.goal : "script" in s ? s.script.run : "api" in s ? `${s.api.method} ${s.api.url}` : `${s.manual.checklist.length} checks for ${s.manual.who}`;
            console.log(`    ${i + 1}. ${k}: ${what.split("\n")[0].slice(0, 100)}`);
          });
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
      const kinds = list(flags.only) as StepKind[] | undefined;
      const r = await run(p, { target: str("target"), wave: str("wave"), areas: list(flags.area), journeys: list(flags.journey), kinds, ask: flags.ask === true, force: flags.force === true });
      const by = (s: string) => r.records.filter((x) => x.status === s).length;
      console.log(`\n${mark("passed")} ${by("passed")}  ${mark("failed")} ${by("failed")}  ${mark("blocked")} ${by("blocked")}  ${mark("waiting")} ${by("waiting")}  ${mark("skipped")} ${by("skipped")}${r.paused ? `\nPaused: ${r.paused}` : ""}`);
      console.log(`Summary: ${path.join(r.ctx.outDir, "SUMMARY.md")}`);
      process.exit(by("failed") ? 1 : 0);
    }
    case "schema": {
      const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "schema");
      console.log(`${dir}/soundcheck.schema.json\n${dir}/area.schema.json`);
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
