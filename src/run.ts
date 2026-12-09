/**
 * A run: the phases the contract and the command select, in order (by default automated, then
 * e2e, then security; each only when the contract configures it).
 *
 * - automated: the project's own test commands on the checkout (src/runners/automated.ts). A
 *   task whose inputs are unchanged since it last passed is `cached`, not run (src/ledger.ts).
 * - e2e and security: the areas in that phase, in order, each journey's steps in order as its
 *   account. A step that fails or is blocked ends its journey (later steps depend on it); the run
 *   carries on with the next journey.
 *
 * A phase with a failed or blocked step or task stops the phases after it, unless the contract
 * says `onFail: continue` or the command `--keep-going`. Every record names its unit (a task, or
 * a journey) and the command that re-checks just that unit, for whoever fixes it: a person, or an
 * automation engine that loops fix → re-check. results.json and SUMMARY.md go in the run folder.
 */
import fs from "node:fs";
import path from "node:path";
import { PHASE_ORDER, type Area, type Journey, type PhaseId, type Precondition, type RunSpec, type Step, type StepKind } from "./contract.js";
import { makeContext, type RunContext } from "./context.js";
import { ago, deployedVersion, planJourney, type Deployed } from "./changes.js";
import { fileFinding, readFindings } from "./findings.js";
import { Ledger, ledgerPath } from "./ledger.js";
import type { Project } from "./load.js";
import { runExplore } from "./runners/explore.js";
import { runApi } from "./runners/api.js";
import { planAutomated, runTask, type TaskResult } from "./runners/automated.js";
import { runManual } from "./runners/manual.js";
import { runScript } from "./runners/script.js";
import { runSpec } from "./runners/spec.js";
import type { StepContext, StepResult } from "./runners/types.js";
import { redact } from "./secrets.js";
import { Spend } from "./spend.js";
import { fillStep, inputsOf } from "./steps.js";

export interface RunOptions {
  /** The phases to run, in this order. Default: the contract's `phases`, or every configured one. */
  phases?: PhaseId[];
  /** Automated tasks to run (and the tasks they need). Alone, it means the automated phase only. */
  tasks?: string[];
  /** Run every task and journey, even those unchanged since they last passed. */
  fresh?: boolean;
  /** Carry on to the next phase after one fails. */
  keepGoing?: boolean;
  /** The run's id. Default: SOUNDCHECK_RUN, or a new one. */
  run?: string;
  target?: string;
  wave?: string;
  areas?: string[];
  journeys?: string[];
  /** Case IDs to run (with transitive `${step.<id>.<name>}` step dependencies). */
  cases?: string[];
  /** Loaded run spec metadata (if run started from `--spec`). */
  spec?: RunSpec & { file?: string };
  /** Step kinds to run; others are skipped. Default: all. */
  kinds?: StepKind[];
  ask?: boolean;
  force?: boolean;
  log?: (line: string) => void;
}

export interface StepRecord extends StepResult {
  phase: PhaseId;
  /** What is re-checked as one: `automated:<task>`, or `<phase>:<area>/<journey>`. */
  unit: string;
  /** The command that runs just this unit again. */
  recheck: string;
  /** The step's id, when it has one. */
  id?: string;
  /** Test case IDs covered by this step, if any. */
  cases?: string[];
  /** For a task: "automated". */
  area: string;
  /** For a task: its id. */
  journey: string;
  step: number;
  /** A step kind, or "task". */
  kind: string;
  account?: string;
  /** For a cached task or journey: the run that last passed it. */
  cachedFrom?: string;
  /** For a task with a JUnit report: its tests. */
  tests?: TaskResult["tests"];
}

export interface PhaseRecord {
  id: PhaseId;
  status: "passed" | "failed" | "skipped";
  summary: string;
  ms?: number;
}

/** The phases the contract has something for. */
export function configuredPhases(p: Project): PhaseId[] {
  return PHASE_ORDER.filter((ph) => (ph === "automated" ? !!p.master.automated : p.areas.some((a) => a.phase === ph)));
}

/**
 * The phases a run does, in order. `--phase` says exactly; `--task` alone means automated; area
 * options (`--wave`, `--area`, `--journey`, `--only`) alone mean the area phases.
 */
export function selectPhases(p: Project, o: Pick<RunOptions, "phases" | "tasks" | "wave" | "areas" | "journeys" | "cases" | "kinds">): PhaseId[] {
  const have = configuredPhases(p);
  if (o.phases?.length) {
    const missing = o.phases.filter((ph) => !have.includes(ph));
    if (missing.length) throw new Error(`the contract has nothing for phase ${missing.map((m) => `"${m}"`).join(", ")}`);
    return [...new Set(o.phases)];
  }
  if (o.tasks?.length) return ["automated"];
  const listed = (p.master.phases ?? PHASE_ORDER).filter((ph) => have.includes(ph));
  if (o.wave || o.areas?.length || o.journeys?.length || o.cases?.length || o.kinds?.length) return listed.filter((ph) => ph !== "automated");
  return listed;
}

/** Step indices in `journey` covering any ID in `cases`, closed over `${step.<id>.<name>}` dependencies. */
export function selectStepsForCases(journey: Journey, cases: Set<string>): Set<number> {
  const selected = new Set<number>();
  const queue: number[] = [];
  journey.steps.forEach((step, idx) => {
    if (step.cases?.some((c) => cases.has(c))) {
      selected.add(idx);
      queue.push(idx);
    }
  });
  while (queue.length) {
    const idx = queue.pop()!;
    for (const ref of inputsOf(journey.steps[idx])) {
      for (let prev = idx - 1; prev >= 0; prev--) {
        if (journey.steps[prev].id === ref.id && !selected.has(prev)) {
          selected.add(prev);
          queue.push(prev);
        }
      }
    }
  }
  return selected;
}

/** `soundcheck run` for one unit, from the folder the run was started in. */
function recheckCommand(p: Project, o: RunOptions, args: string[]): string {
  const dir = path.relative(process.cwd(), p.dir) || ".";
  const q = (v: string) => (/^[\w./@:,-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  return ["soundcheck", "run", q(dir), ...args, ...(o.target ? ["--target", o.target] : [])].map((a, i) => (i < 3 ? a : q(a))).join(" ");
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

export async function run(project: Project, o: RunOptions = {}): Promise<{ ctx: RunContext; records: StepRecord[]; phases: PhaseRecord[]; paused?: string; deployed: Record<string, Deployed> }> {
  const log = o.log ?? ((l: string) => console.log(l));
  const phases = selectPhases(project, o);
  const areas = phases.some((ph) => ph !== "automated") ? selectAreas(project, o) : [];
  if (o.cases?.length && areas.length) {
    const known = new Set<string>();
    for (const a of areas)
      for (const j of a.journeys)
        if (!o.journeys?.length || o.journeys.includes(j.id))
          for (const st of j.steps) for (const c of st.cases ?? []) known.add(c);
    const missing = o.cases.filter((c) => !known.has(c));
    if (missing.length) throw new Error(`no case ${missing.map((m) => `"${m}"`).join(", ")}`);
  }
  const spend = new Spend(project.master.budgets);
  const records: StepRecord[] = [];
  const phaseRecords: PhaseRecord[] = [];
  let paused: string | undefined;
  const base = makeContext(project, { target: o.target, run: o.run, prefix: o.spec?.name });
  const ledger = new Ledger(ledgerPath(project.dir));
  /** What each target runs, found once per run. */
  const deployed = new Map<string, Promise<Deployed>>();
  const specOut = o.spec ?? {
    ...(o.phases ? { phases: o.phases } : {}),
    ...(o.tasks ? { tasks: o.tasks } : {}),
    ...(o.target ? { target: o.target } : {}),
    ...(o.wave ? { wave: o.wave } : {}),
    ...(o.areas ? { areas: o.areas } : {}),
    ...(o.journeys ? { journeys: o.journeys } : {}),
    ...(o.cases ? { cases: o.cases } : {}),
    ...(o.kinds ? { only: o.kinds } : {}),
    ...(o.fresh ? { fresh: true } : {}),
    ...(o.keepGoing ? { keepGoing: true } : {}),
    ...(o.force ? { force: true } : {}),
  };
  fs.writeFileSync(
    path.join(base.outDir, "run.json"),
    JSON.stringify(
      {
        run: base.run,
        startedAt: new Date().toISOString(),
        project: project.dir,
        target: base.target.key,
        targetUrl: base.target.url,
        phases,
        spec: specOut,
      },
      null,
      2,
    ) + "\n",
  );
  log(`Soundcheck run ${base.run}: ${phases.join(" → ")}${phases.some((ph) => ph !== "automated") ? ` against ${base.target.url}` : ""}`);
  log(`Evidence: ${base.outDir}`);

  let stopped: string | null = null;
  for (const phase of phases) {
    if (stopped) {
      phaseRecords.push({ id: phase, status: "skipped", summary: stopped });
      log(`\n${PHASE_TITLE[phase]}: skipped (${stopped})`);
      continue;
    }
    log(`\n${PHASE_TITLE[phase]}`);
    const t0 = Date.now();
    const recs =
      phase === "automated"
        ? await runAutomated(base, project, o, ledger, log)
        : await runAreas(base, project, areas.filter((a) => a.phase === phase), phase, o, spend, ledger, deployed, log).then((r) => {
            paused = r.paused;
            return r.records;
          });
    records.push(...recs);
    const n = (st: string) => recs.filter((r) => r.status === st).length;
    const bad = n("failed") + n("blocked");
    const ran = recs.length - n("skipped");
    const summary = !recs.length ? "nothing selected" : [`${n("passed")} passed`, n("cached") && `${n("cached")} cached`, n("failed") && `${n("failed")} failed`, n("blocked") && `${n("blocked")} blocked`, n("waiting") && `${n("waiting")} waiting`, n("skipped") && `${n("skipped")} skipped`].filter(Boolean).join(", ");
    phaseRecords.push({ id: phase, status: !recs.length ? "skipped" : bad ? "failed" : "passed", summary, ms: Date.now() - t0 });
    if (paused) stopped = `paused: ${paused}`;
    else if (bad && ran && project.master.onFail === "stop" && !o.keepGoing) stopped = `${phase} failed`;
  }
  const dep: Record<string, Deployed> = {};
  for (const [k, v] of deployed) dep[k] = await v;
  write(base, records, phaseRecords, spend, paused, dep, specOut);
  return { ctx: base, records, phases: phaseRecords, paused, deployed: dep };
}

const PHASE_TITLE: Record<PhaseId, string> = { automated: "Automated", e2e: "E2E", security: "Security" };

/** The automated phase: each task in order, cached when its inputs haven't changed since it passed. */
async function runAutomated(ctx: RunContext, project: Project, o: RunOptions, ledger: Ledger, log: (l: string) => void): Promise<StepRecord[]> {
  const plans = planAutomated(project, ledger, { only: o.tasks, fresh: o.fresh });
  const statusOf = new Map<string, string>();
  const out: StepRecord[] = [];
  for (const plan of plans) {
    const { task, unit } = plan;
    const rec = { phase: "automated" as const, unit, recheck: recheckCommand(project, o, ["--task", task.id]), area: "automated", journey: task.id, step: 0, kind: "task" };
    const need = (task.needs ?? []).find((n) => !["passed", "cached"].includes(statusOf.get(n) ?? "skipped"));
    let r: StepRecord;
    if (need) r = { ...rec, status: "blocked", summary: `needs ${need}, which ${statusOf.get(need) ?? "did not run"}` };
    else if (plan.cached) r = { ...rec, status: "cached", summary: `unchanged since run ${plan.cached.run}: ${plan.cached.summary}`, cachedFrom: plan.cached.run };
    else {
      const dir = path.join(ctx.outDir, "automated", task.id);
      fs.mkdirSync(dir, { recursive: true });
      const t0 = Date.now();
      let res: TaskResult;
      try {
        res = await runTask(ctx, task, dir);
      } catch (e) {
        res = { status: "failed", summary: `error: ${(e as Error).message.split("\n")[0]}` };
      }
      r = { ...rec, ...res, ms: Date.now() - t0 };
      if (plan.fingerprint) ledger.record(unit, { fingerprint: plan.fingerprint, status: r.status, run: ctx.run, at: new Date().toISOString(), summary: r.summary.slice(0, 300) });
    }
    statusOf.set(task.id, r.status);
    out.push(r);
    log(`  ${mark(r.status)} ${task.title ?? task.id}: ${r.summary}`);
  }
  return out;
}

/** An area phase (e2e or security): each journey's steps in order, as its account. */
async function runAreas(
  base: RunContext,
  project: Project,
  areas: Area[],
  phase: PhaseId,
  o: RunOptions,
  spend: Spend,
  ledger: Ledger,
  deployed: Map<string, Promise<Deployed>>,
  log: (l: string) => void,
): Promise<{ records: StepRecord[]; paused?: string }> {
  const records: StepRecord[] = [];
  let paused: string | undefined;
  const ctxFor = new Map<string, RunContext>([[base.target.key, base]]);

  const caseSet = o.cases?.length ? new Set(o.cases) : null;
  outer: for (const area of areas) {
    log(`\n${area.title}`);
    for (const journey of area.journeys) {
      const caseSteps = caseSet ? selectStepsForCases(journey, caseSet) : null;
      if (o.journeys?.length ? !o.journeys.includes(journey.id) : !caseSet && journey.onDemand) continue;
      if (caseSteps && caseSteps.size === 0) continue;
      const tkey = journey.target ?? o.target;
      const ctx = tkey && tkey !== base.target.key ? (ctxFor.get(tkey) ?? makeContext(project, { target: tkey, run: base.run })) : base;
      ctxFor.set(ctx.target.key, ctx);
      log(`  ${journey.title ?? journey.id}${journey.as ? ` (as ${journey.as})` : ""}`);
      let stop: string | null = null;
      /** Outputs of this journey's steps so far, by step id. */
      const outputs = new Map<string, Record<string, string>>();
      const unit = `${phase}:${area.id}/${journey.id}`;
      const recheck = recheckCommand(project, o, ["--area", area.id, "--journey", journey.id]);
      if (!deployed.has(ctx.target.key)) {
        const d = deployedVersion(ctx);
        deployed.set(ctx.target.key, d);
        const v = await d;
        const short = (c?: string) => c?.slice(0, 9);
        if (v.mode === "git") log(`  (${ctx.target.key} runs ${short(v.commit)}${v.head && v.head !== v.commit ? `; the checkout is at ${short(v.head)}` : ""})`);
        else if (v.mode === "none" && ctx.target.version) log(`  (can't tell what ${ctx.target.key} runs: ${v.why}; every journey runs)`);
      }
      const dep = await deployed.get(ctx.target.key)!;
      const plan = planJourney(ctx, phase, area, journey, dep, ledger, o.fresh);
      if (plan.cached && !o.kinds && !o.cases?.length) {
        const c = plan.cached;
        const why = `unchanged${c.commit ? ` at ${dep.commit?.slice(0, 9)}` : ""} since run ${c.run} (${ago(c.at)} ago)`;
        journey.steps.forEach((step, i) =>
          records.push({ phase, unit, recheck, ...(step.id ? { id: step.id } : {}), ...(step.cases ? { cases: step.cases } : {}), area: area.id, journey: journey.id, step: i, kind: kindOf(step), account: journey.as, status: "cached", summary: i === 0 ? why : "with its journey", cachedFrom: c.run }),
        );
        log(`    ${mark("cached")} ${why}`);
        continue;
      }
      const first = records.length;
      for (let i = 0; i < journey.steps.length; i++) {
        const step = journey.steps[i];
        const kind = kindOf(step);
        const rec = { phase, unit, recheck, ...(step.id ? { id: step.id } : {}), ...(step.cases ? { cases: step.cases } : {}), area: area.id, journey: journey.id, step: i, kind, account: journey.as };
        if (stop) {
          records.push({ ...rec, status: "skipped", summary: stop });
          continue;
        }
        if (caseSteps && !caseSteps.has(i)) {
          records.push({ ...rec, status: "skipped", summary: `not in selected cases (${o.cases!.join(", ")})` });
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
        const sc: StepContext = { ctx, area, journey, index: i, account: journey.as, cases: step.cases, severity: step.severity, dir, spend, log };
        const s0 = spend.snapshot();
        const t0 = Date.now();
        let r: StepResult;
        let filled: Step | null = null;
        try {
          const f = fillStep(step, outputs);
          filled = f.step;
          if (Object.keys(f.used).length) sc.inputs = f.used;
        } catch (e) {
          r = { status: "blocked", summary: (e as Error).message };
        }
        if (filled) {
          try {
            r = (await runPreconditions(sc, filled.preconditions ?? [])) ?? (await runStep(sc, filled, journey, o));
            if (r.status === "passed") r = withOutputs(filled, r);
          } catch (e) {
            r = { status: "failed", summary: `error: ${(e as Error).message.split("\n")[0]}` };
          }
        }
        r!.ms = Date.now() - t0;
        r = r!;
        if (r.status === "failed" && !r.findings) {
          await fileFinding(ctx, {
            title: `Step ${i + 1} (${kind}) failed`,
            severity: step.severity ?? "major",
            ...(step.cases?.length ? { cases: step.cases } : {}),
            what: r.summary,
            area: area.id,
            journey: journey.id,
            step: i,
            account: journey.as,
            url: r.outputs?.url,
            evidence: r.evidence,
            by: "runner",
          });
          r.findings = 1;
        }
        const stepSpend = spend.since(s0);
        if (stepSpend.tokens > 0) r.spend = stepSpend;
        if (step.id && r.status === "passed" && r.outputs) outputs.set(step.id, r.outputs);
        records.push({ ...rec, ...r, ...(r.outputs ? { outputs: Object.fromEntries(Object.entries(r.outputs).map(([k, v]) => [k, redact(v)])) } : {}) });
        log(`    ${mark(r.status)} ${i + 1}. ${kind}: ${r.summary}`);
        if (r.status === "failed" || r.status === "blocked") stop = `after step ${i + 1} ${r.status}`;
      }
      // Into the ledger: a journey that ran to its end, or failed on the way. One only partly run
      // (--only, a pause) or waiting for a person says nothing either way.
      const mine = records.slice(first);
      const outcome = mine.some((r) => r.status === "failed" || r.status === "blocked") ? "failed" : mine.length === journey.steps.length && mine.every((r) => r.status === "passed") ? "passed" : null;
      if (plan.fingerprint && outcome && !paused)
        ledger.record(unit, { fingerprint: plan.fingerprint, ...(dep.commit ? { commit: dep.commit } : {}), status: outcome, run: ctx.run, at: new Date().toISOString(), summary: mine.find((r) => r.status !== "passed")?.summary.slice(0, 300) ?? `${mine.length} steps passed` });
    }
  }
  return { records, paused };
}

function runStep(sc: StepContext, step: Step, journey: Journey, o: RunOptions): Promise<StepResult> {
  if ("spec" in step) return runSpec(sc, step);
  if ("explore" in step) return runExplore(sc, step.explore, step.outputs);
  if ("script" in step) return runScript(sc, step);
  if ("api" in step) return runApi(sc, step);
  void journey;
  return runManual(sc, step, o.ask ?? false);
}

/**
 * Runs a step's preconditions in order, each in its own folder. Returns a blocked result for the
 * first that doesn't pass, or null when all did.
 */
async function runPreconditions(sc: StepContext, list: Precondition[]): Promise<StepResult | null> {
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    const sub: StepContext = { ...sc, dir: path.join(sc.dir, `pre-${i + 1}`) };
    fs.mkdirSync(sub.dir, { recursive: true });
    const r = "script" in p ? await runScript(sub, { script: p.script }) : await runApi(sub, { api: p.api });
    if (r.status !== "passed") {
      const what = "script" in p ? `script ${p.script.run.split("\n")[0].slice(0, 60)}` : `${p.api.method} ${p.api.url}`;
      return { status: "blocked", summary: `precondition ${i + 1} (${what}) ${r.status}: ${r.summary}`, evidence: r.evidence };
    }
  }
  return null;
}

/** Keeps a passed step's declared outputs; one that is missing fails the step. */
function withOutputs(step: Step, r: StepResult): StepResult {
  const declared = Object.keys(step.outputs ?? {});
  const got = r.outputs ?? {};
  const keep = Object.fromEntries(Object.entries(got).filter(([k]) => declared.includes(k) || ("explore" in step && k === "url")));
  const missing = declared.filter((k) => !(k in got));
  if (missing.length) return { ...r, status: "failed", summary: `${r.summary} No value for output ${missing.join(", ")}.`, outputs: keep };
  return { ...r, outputs: keep };
}

export const mark = (s: StepResult["status"]) => ({ passed: "✓", failed: "✗", blocked: "■", waiting: "…", skipped: "-", cached: "↺" })[s];

function write(ctx: RunContext, records: StepRecord[], phases: PhaseRecord[], spend: Spend, paused: string | undefined, deployed: Record<string, Deployed>, spec?: RunOptions["spec"]) {
  const findings = readFindings(ctx.outDir);
  const count = (s: string) => records.filter((r) => r.status === s).length;
  const usesTarget = phases.some((ph) => ph.id !== "automated");
  const spendSummary = spend.summary();
  fs.writeFileSync(
    path.join(ctx.outDir, "results.json"),
    JSON.stringify(
      { run: ctx.run, project: ctx.project.dir, target: ctx.target.url, deployed, ...(spec && Object.keys(spec).length ? { spec } : {}), finishedAt: new Date().toISOString(), paused, spend: spendSummary, phases, steps: records, findings: findings.length },
      null,
      2,
    ),
  );
  const cell = (t: string) => t.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const tables = phases.flatMap((ph) => {
    const recs = records.filter((r) => r.phase === ph.id);
    const head = `\n## ${PHASE_TITLE[ph.id]}: ${ph.status}${ph.summary ? ` (${ph.summary})` : ""}\n`;
    if (!recs.length) return [head];
    if (ph.id === "automated")
      return [head, "| Task | Result | Summary |", "|---|---|---|", ...recs.map((r) => `| ${r.journey} | ${mark(r.status)} ${r.status} | ${cell(r.summary)} |`)];
    return [
      head,
      "| Area | Journey | Step | Result | Cases | Spend | Summary |",
      "|---|---|---|---|---|---|---|",
      ...recs.map((r) => {
        const cases = r.cases?.length ? r.cases.join(", ") : "-";
        const cost = r.spend?.usd ? `$${r.spend.usd.toFixed(4)}` : r.spend?.tokens ? `${r.spend.tokens} tok` : "-";
        return `| ${r.area} | ${r.journey} | ${r.step + 1} ${r.kind} | ${mark(r.status)} ${r.status} | ${cell(cases)} | ${cost} | ${cell(r.summary)} |`;
      }),
    ];
  });
  const modelSpendLines = Object.entries(spendSummary.byModel).map(
    ([k, ms]) => `- \`${k}\`: ${ms.tokens.toLocaleString("en")} tokens (in ${ms.inputTokens.toLocaleString("en")}, out ${ms.outputTokens.toLocaleString("en")}, cache-read ${ms.cacheReadTokens.toLocaleString("en")}, cache-write ${ms.cacheCreationTokens.toLocaleString("en")})${ms.usd ? ` · ~$${ms.usd.toFixed(4)}` : ""}`,
  );
  const rechecks = [...new Map(records.filter((r) => r.status === "failed" || r.status === "blocked").map((r) => [r.unit, r.recheck])).values()];
  const lines = [
    `# Soundcheck run ${ctx.run}`,
    "",
    `${usesTarget ? `Target ${ctx.target.url}. ` : ""}${count("passed")} passed, ${count("cached")} cached (unchanged since they passed), ${count("failed")} failed, ${count("blocked")} blocked, ${count("waiting")} waiting for a person, ${count("skipped")} skipped. ${findings.length} findings.`,
    `\nPhases: ${phases.map((ph) => `${ph.id} ${ph.status === "skipped" ? "-" : mark(ph.status)} ${ph.status}`).join(" · ")}`,
    paused ? `\n**Paused:** ${paused}` : "",
    `\nModel use: ${spend.tokens.toLocaleString("en")} tokens${spend.usd ? `, about $${spend.usd.toFixed(2)}` : ""}.`,
    ...modelSpendLines,
    ...tables,
    findings.length ? "\n## Findings\n" : "",
    ...findings.map((f) => `- **${f.severity}** ${f.cases?.length ? `[${f.cases.join(", ")}] ` : ""}${f.title} (${f.area}/${f.journey})${f.issue?.startsWith("http") ? ` ${f.issue}` : ""}`),
    rechecks.length ? "\n## To re-check after a fix\n" : "",
    ...rechecks.map((c) => `- \`${c}\``),
  ];
  fs.writeFileSync(path.join(ctx.outDir, "SUMMARY.md"), lines.filter((l) => l !== "").join("\n") + "\n");
}
