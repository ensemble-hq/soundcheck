/**
 * A run: the areas the contract and the command select, in order, each journey's steps in order
 * as its account. A step that fails or is blocked ends its journey (later steps depend on it);
 * the run carries on with the next journey. results.json and SUMMARY.md go in the run folder.
 */
import fs from "node:fs";
import path from "node:path";
import type { Area, Journey, Step, StepKind } from "./contract.js";
import { makeContext, type RunContext } from "./context.js";
import { readFindings } from "./findings.js";
import type { Project } from "./load.js";
import { runExplore } from "./runners/explore.js";
import { runApi } from "./runners/api.js";
import { runManual } from "./runners/manual.js";
import { runScript } from "./runners/script.js";
import { runSpec } from "./runners/spec.js";
import type { StepContext, StepResult } from "./runners/types.js";
import { Spend } from "./spend.js";

export interface RunOptions {
  target?: string;
  wave?: string;
  areas?: string[];
  journeys?: string[];
  /** Step kinds to run; others are skipped. Default: all. */
  kinds?: StepKind[];
  ask?: boolean;
  force?: boolean;
  log?: (line: string) => void;
}

export interface StepRecord extends StepResult {
  area: string;
  journey: string;
  step: number;
  kind: string;
  account?: string;
}

export const kindOf = (s: Step): StepKind =>
  "spec" in s ? "spec" : "explore" in s ? "explore" : "script" in s ? "script" : "api" in s ? "api" : "manual";

/** The areas a run covers, in order. Throws when a wave is not due yet, unless forced. */
export function selectAreas(p: Project, o: Pick<RunOptions, "wave" | "areas" | "force">): Area[] {
  let ids: string[] | null = null;
  if (o.wave) {
    const w = p.master.waves.find((x) => x.id === o.wave);
    if (!w) throw new Error(`no wave "${o.wave}"`);
    if (w.notBefore && Date.now() < Date.parse(w.notBefore) && !o.force) throw new Error(`wave "${w.id}" starts at ${w.notBefore} (--force to run it now)`);
    ids = w.areas;
  }
  if (o.areas?.length) ids = ids ? ids.filter((a) => o.areas!.includes(a)) : o.areas;
  if (!ids) return p.areas;
  const missing = ids.filter((id) => !p.areas.some((a) => a.id === id));
  if (missing.length) throw new Error(`no area ${missing.map((m) => `"${m}"`).join(", ")}`);
  return ids.map((id) => p.areas.find((a) => a.id === id)!);
}

export async function run(project: Project, o: RunOptions = {}): Promise<{ ctx: RunContext; records: StepRecord[]; paused?: string }> {
  const log = o.log ?? ((l: string) => console.log(l));
  const areas = selectAreas(project, o);
  const spend = new Spend(project.master.budgets);
  const records: StepRecord[] = [];
  let paused: string | undefined;
  const ctxFor = new Map<string, RunContext>();
  const base = makeContext(project, { target: o.target });
  ctxFor.set(base.target.key, base);
  log(`Soundcheck run ${base.run} against ${base.target.url}`);
  log(`Evidence: ${base.outDir}`);

  outer: for (const area of areas) {
    log(`\n${area.title}`);
    for (const journey of area.journeys) {
      if (o.journeys?.length ? !o.journeys.includes(journey.id) : journey.onDemand) continue;
      const tkey = journey.target ?? o.target;
      const ctx = tkey && tkey !== base.target.key ? (ctxFor.get(tkey) ?? makeContext(project, { target: tkey, run: base.run })) : base;
      ctxFor.set(ctx.target.key, ctx);
      log(`  ${journey.title ?? journey.id}${journey.as ? ` (as ${journey.as})` : ""}`);
      let stop: string | null = null;
      for (let i = 0; i < journey.steps.length; i++) {
        const step = journey.steps[i];
        const kind = kindOf(step);
        const rec = { area: area.id, journey: journey.id, step: i, kind, account: journey.as };
        if (stop) {
          records.push({ ...rec, status: "skipped", summary: stop });
          continue;
        }
        if (o.kinds && !o.kinds.includes(kind)) {
          records.push({ ...rec, status: "skipped", summary: `${kind} steps not selected` });
          continue;
        }
        const over = spend.over();
        if (over) {
          paused = over;
          records.push({ ...rec, status: "skipped", summary: `paused: ${over}` });
          break outer;
        }
        const dir = path.join(ctx.outDir, area.id, journey.id, `step-${i + 1}-${kind}`);
        fs.mkdirSync(dir, { recursive: true });
        const sc: StepContext = { ctx, area, journey, index: i, account: journey.as, dir, spend, log };
        const t0 = Date.now();
        let r: StepResult;
        try {
          r = await runStep(sc, step, journey, o);
        } catch (e) {
          r = { status: "failed", summary: `error: ${(e as Error).message.split("\n")[0]}` };
        }
        r.ms = Date.now() - t0;
        records.push({ ...rec, ...r });
        log(`    ${mark(r.status)} ${i + 1}. ${kind}: ${r.summary}`);
        if (r.status === "failed" || r.status === "blocked") stop = `after step ${i + 1} ${r.status}`;
      }
    }
  }
  write(base, records, spend, paused);
  return { ctx: base, records, paused };
}

function runStep(sc: StepContext, step: Step, journey: Journey, o: RunOptions): Promise<StepResult> {
  if ("spec" in step) return runSpec(sc, step);
  if ("explore" in step) return runExplore(sc, step.explore);
  if ("script" in step) return runScript(sc, step);
  if ("api" in step) return runApi(sc, step);
  void journey;
  return runManual(sc, step, o.ask ?? false);
}

export const mark = (s: StepResult["status"]) => ({ passed: "✓", failed: "✗", blocked: "■", waiting: "…", skipped: "-" })[s];

function write(ctx: RunContext, records: StepRecord[], spend: Spend, paused?: string) {
  const findings = readFindings(ctx.outDir);
  const count = (s: string) => records.filter((r) => r.status === s).length;
  fs.writeFileSync(
    path.join(ctx.outDir, "results.json"),
    JSON.stringify({ run: ctx.run, target: ctx.target.url, finishedAt: new Date().toISOString(), paused, spend: { tokens: spend.tokens, usd: Number(spend.usd.toFixed(4)) }, steps: records, findings: findings.length }, null, 2),
  );
  const lines = [
    `# Soundcheck run ${ctx.run}`,
    "",
    `Target ${ctx.target.url}. ${count("passed")} passed, ${count("failed")} failed, ${count("blocked")} blocked, ${count("waiting")} waiting for a person, ${count("skipped")} skipped. ${findings.length} findings.`,
    paused ? `\n**Paused:** ${paused}` : "",
    `\nModel use: ${spend.tokens.toLocaleString("en")} tokens${spend.usd ? `, about $${spend.usd.toFixed(2)}` : ""}.`,
    "\n| Area | Journey | Step | Result | Summary |",
    "|---|---|---|---|---|",
    ...records.map((r) => `| ${r.area} | ${r.journey} | ${r.step + 1} ${r.kind} | ${mark(r.status)} ${r.status} | ${r.summary.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`),
    findings.length ? "\n## Findings\n" : "",
    ...findings.map((f) => `- **${f.severity}** ${f.title} (${f.area}/${f.journey})${f.issue?.startsWith("http") ? ` ${f.issue}` : ""}`),
  ];
  fs.writeFileSync(path.join(ctx.outDir, "SUMMARY.md"), lines.filter((l) => l !== "").join("\n") + "\n");
}
