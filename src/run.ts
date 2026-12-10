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
 *
 * For an engine running it (Restate, Temporal, a job queue): results.json is rewritten after every
 * step with the run's `status` ("running" until it ends) and `updatedAt`, so a run that died
 * leaves what it did; `onEvent` (and `--events`) reports progress as it happens, with a heartbeat
 * every 15 seconds; the run's status maps to an exit code (EXIT_CODES); running again with the
 * same `--run` id counts an attempt. With `outputs` set, the folder is uploaded when the run ends.
 */
import fs from "node:fs";
import path from "node:path";
import { PHASE_ORDER, type Area, type Journey, type PhaseId, type Precondition, type RunSpec, type Step, type StepKind } from "./contract.js";
import { makeContext, type RunContext } from "./context.js";
import { ago, deployedVersion, planJourney, type Deployed } from "./changes.js";
import { fileFinding, readFindings } from "./findings.js";
import { Ledger, openLedgerStore } from "./ledger.js";
import { outputsConfig, uploadRun } from "./stores/s3.js";
import type { Project } from "./load.js";
import { runExplore } from "./runners/explore.js";
import { runApi } from "./runners/api.js";
import { planAutomated, runTask, type TaskResult } from "./runners/automated.js";
import { runManual } from "./runners/manual.js";
import { runScript } from "./runners/script.js";
import { CHECK_DESCRIPTIONS, planSecurity, runSecurityCheck } from "./runners/security.js";
import { resolveUnits } from "./catalog.js";
import { preflight, type PreflightCheck, type PreflightResult, type Work } from "./preflight.js";
import { runSpec } from "./runners/spec.js";
import type { StepContext, StepResult } from "./runners/types.js";
import { redact } from "./secrets.js";
import { Spend, shortCount } from "./spend.js";
import { fillStep, inputsOf } from "./steps.js";

export interface RunOptions {
  /** The phases to run, in this order. Default: the contract's `phases`, or every configured one. */
  phases?: PhaseId[];
  /** Automated tasks to run (and the tasks they need). Alone, it means the automated phase only. */
  tasks?: string[];
  /** Security checks to run (dependencies, secrets, headers, exposed). Alone, it means only those. */
  checks?: string[];
  /** Exactly these units (`automated:<task>`, `security:<check>`, `<phase>:<area>/<journey>`), as `soundcheck list --json` names them. */
  units?: string[];
  /** Why this run: what changed, or what it is for. Kept in results.json and SUMMARY.md. */
  description?: string;
  /** Run every task and journey, even those unchanged since they last passed. */
  fresh?: boolean;
  /** Carry on to the next phase after one fails. */
  keepGoing?: boolean;
  /** false: skip the preflight checks, even when the contract has them. */
  preflight?: boolean;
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
  /** Progress as it happens, for a worker to report (a job's progress, an activity's heartbeat). */
  onEvent?: (e: RunEvent) => void;
  /** How often a `heartbeat` event comes while the run goes on. Default: 15 seconds. */
  heartbeatMs?: number;
}

/**
 * How a run ended, worst first: something failed; something couldn't run (blocked); the model
 * budget ran out (paused); a manual step waits for a person; or everything passed (or was cached).
 */
export type RunStatus = "failed" | "blocked" | "paused" | "waiting" | "passed";

/** `soundcheck run`'s exit code for each status. 2 is for a run that couldn't start: a bad contract, an error. */
export const EXIT_CODES: Record<RunStatus, number> = { passed: 0, failed: 1, blocked: 3, paused: 4, waiting: 5 };

export function runStatus(records: Pick<StepRecord, "status">[], paused?: string): RunStatus {
  const has = (st: string) => records.some((r) => r.status === st);
  return has("failed") ? "failed" : has("blocked") ? "blocked" : paused ? "paused" : has("waiting") ? "waiting" : "passed";
}

export type RunEvent =
  | { type: "run-started"; run: string; description?: string; attempt: number; phases: PhaseId[]; outDir: string; at: string }
  | { type: "phase-started"; phase: PhaseId; at: string }
  /** What was checked before anything was spent; `failed` ones block what depends on them. */
  | { type: "preflight"; checks: PreflightCheck[]; ms: number; at: string }
  | { type: "unit-started"; phase: PhaseId; unit: string; at: string }
  /** A step or task's result, as it lands. */
  | { type: "step"; record: StepRecord; at: string }
  | { type: "phase-finished"; phase: PhaseRecord; at: string }
  /** Still going: the unit in progress and how many results are in so far. */
  | { type: "heartbeat"; unit?: string; steps: number; at: string }
  /** `error`: the run itself broke (exit code 2); results.json has the message. */
  | { type: "run-finished"; status: RunStatus | "error"; exitCode: number; results: string; outputs?: string; at: string };

export interface RunResult {
  ctx: RunContext;
  records: StepRecord[];
  phases: PhaseRecord[];
  paused?: string;
  deployed: Record<string, Deployed>;
  status: RunStatus;
  attempt: number;
  /** Where the run folder was uploaded, with `outputs`. */
  outputs?: string;
}

/** What a phase runner reports into as it goes. */
interface Progress {
  log: (line: string) => void;
  unit(phase: PhaseId, unit: string): void;
  step(r: StepRecord): void;
}

export interface StepRecord extends StepResult {
  phase: PhaseId;
  /** What is re-checked as one: `automated:<task>`, or `<phase>:<area>/<journey>`. */
  unit: string;
  /** The command that runs just this unit again. */
  recheck: string;
  /** The step's id, when it has one. */
  id?: string;
  /** What the step (or task, or check) checks, from the contract. */
  description?: string;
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
  /** Model tokens its steps used. */
  tokens?: number;
}

/** The phases the contract has something for. */
export function configuredPhases(p: Project): PhaseId[] {
  return PHASE_ORDER.filter((ph) => (ph === "automated" ? !!p.master.automated : (ph === "security" && !!p.master.security) || p.areas.some((a) => a.phase === ph)));
}

/**
 * The phases a run does, in order. `--phase` says exactly; `--task` alone means automated; area
 * options (`--wave`, `--area`, `--journey`, `--only`) alone mean the area phases.
 */
export function selectPhases(p: Project, o: Pick<RunOptions, "phases" | "tasks" | "checks" | "wave" | "areas" | "journeys" | "cases" | "kinds">): PhaseId[] {
  const have = configuredPhases(p);
  if (o.phases?.length) {
    const missing = o.phases.filter((ph) => !have.includes(ph));
    if (missing.length) throw new Error(`the contract has nothing for phase ${missing.map((m) => `"${m}"`).join(", ")}`);
    return [...new Set(o.phases)];
  }
  if (o.tasks?.length || o.checks?.length) return [...(o.tasks?.length ? (["automated"] as const) : []), ...(o.checks?.length ? (["security"] as const) : [])];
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
export function recheckCommand(p: Project, o: Pick<RunOptions, "target">, args: string[]): string {
  const dir = path.relative(process.cwd(), p.dir) || ".";
  const q = (v: string) => (/^[\w./@:,-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
  return ["soundcheck", "run", q(dir), ...args, ...(o.target ? ["--target", o.target] : [])].map((a, i) => (i < 3 ? a : q(a))).join(" ");
}

/** Whether a run with these options does this journey. */
/** Whether a run with these options does this journey. With `cases`, only journeys with a step for one of them, on-demand ones included. */
export const journeySelected = (o: Pick<RunOptions, "units" | "journeys" | "cases">, phase: PhaseId, area: Area, journey: Journey) =>
  (o.units ? o.units.includes(`${phase}:${area.id}/${journey.id}`) : o.journeys?.length ? o.journeys.includes(journey.id) : !!o.cases?.length || !journey.onDemand) &&
  (!o.cases?.length || selectStepsForCases(journey, new Set(o.cases)).size > 0);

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

/** What a run with these options does: its phases, and the areas, journeys and checks in them. */
function plan(project: Project, opts: RunOptions) {
  let o = opts;
  if (o.units?.length) {
    // Units say exactly what to run: they replace the other ways of choosing.
    const u = resolveUnits(project, o.units);
    o = { ...o, phases: u.phases, tasks: u.tasks, checks: u.checks, units: u.journeys, wave: undefined, areas: undefined, journeys: undefined };
  }
  const byUnit = !!opts.units?.length;
  const phases = selectPhases(project, o);
  /** Area options pick journeys; with them (or --check) a run does no journeys or checks it wasn't asked for. */
  const areaPicked = !!(o.wave || o.areas?.length || o.journeys?.length || o.cases?.length || o.kinds?.length);
  const areas = byUnit ? (o.units!.length ? project.areas : []) : phases.some((ph) => ph !== "automated") && !o.checks?.length ? selectAreas(project, o) : [];
  if (o.cases?.length && areas.length) {
    const known = new Set<string>();
    for (const a of areas)
      for (const j of a.journeys)
        if (!o.journeys?.length || o.journeys.includes(j.id))
          for (const st of j.steps) for (const c of st.cases ?? []) known.add(c);
    const missing = o.cases.filter((c) => !known.has(c));
    if (missing.length) throw new Error(`no case ${missing.map((m) => `"${m}"`).join(", ")}`);
  }
  const sec = project.master.security;
  const doChecks = phases.includes("security") && !!sec && (byUnit ? o.checks!.length > 0 : !areaPicked);
  const work: Work = {
    journeys: areas.flatMap((area) => (phases.includes(area.phase) ? area.journeys.filter((j) => journeySelected(o, area.phase, area, j)).map((journey) => ({ phase: area.phase, area, journey })) : [])),
    checks: doChecks ? (o.checks?.length ? o.checks : Object.keys(sec!).filter((k) => sec![k as keyof typeof sec])) : [],
    ...(o.kinds?.length ? { kinds: o.kinds } : {}),
  };
  return { o, phases, areas, doChecks, work };
}

/** Contexts for a run's targets, made once each. */
function contexts(project: Project, base: RunContext) {
  const made = new Map<string, RunContext>([[base.target.key, base]]);
  return (target?: string): RunContext => {
    const key = target ?? base.target.key;
    if (!made.has(key)) made.set(key, makeContext(project, { target: key, run: base.run }));
    return made.get(key)!;
  };
}

/**
 * Only the preflight checks for what a run with these options would do (`soundcheck preflight`).
 * Null when there is nothing to check (no target, no models), or the contract turns it off.
 */
export async function preflightOnly(project: Project, opts: RunOptions = {}): Promise<PreflightResult | null> {
  const { work } = plan(project, opts);
  const base = makeContext(project, { target: opts.target, run: opts.run });
  return preflight(project, work, contexts(project, base), opts.log ?? ((l) => console.log(l)));
}

export async function run(project: Project, opts: RunOptions = {}): Promise<RunResult> {
  const { o, phases, areas, doChecks, work } = plan(project, opts);
  const log = o.log ?? ((l: string) => console.log(l));
  const emit = (e: RunEvent) => {
    try {
      o.onEvent?.(e);
    } catch {}
  };
  const now = () => new Date().toISOString();
  const outputs = outputsConfig(project.master.outputs);
  const spend = new Spend(project.master.budgets);
  const records: StepRecord[] = [];
  const phaseRecords: PhaseRecord[] = [];
  let paused: string | undefined;
  const base = makeContext(project, { target: o.target, run: o.run, prefix: o.spec?.name });
  const contextFor = contexts(project, base);
  /** Found before the first phase that needs the target; undefined until then, null when there is none. */
  let pre: PreflightResult | null | undefined;
  const ledger = new Ledger(await openLedgerStore(project, base.vault), log);
  /** What each target runs, found once per run; `known` holds the ones found so far. */
  const deployed = new Map<string, Promise<Deployed>>();
  const known: Record<string, Deployed> = {};
  const spec = runSpecOf(o);
  const state: RunState = { startedAt: now(), attempt: previousAttempt(base) + 1, status: "running", ...(o.description ? { description: o.description } : {}), ...(Object.keys(spec).length ? { spec } : {}) };
  fs.writeFileSync(
    path.join(base.outDir, "run.json"),
    JSON.stringify({ run: base.run, startedAt: state.startedAt, project: project.dir, target: base.target.key, targetUrl: base.target.url, phases, spec }, null, 2) + "\n",
  );
  const save = () => write(base, records, phaseRecords, spend, paused, known, state);
  let current: string | undefined;
  const progress: Progress = {
    log,
    unit(phase, unit) {
      current = unit;
      emit({ type: "unit-started", phase, unit, at: now() });
    },
    step(r) {
      records.push(r);
      save();
      emit({ type: "step", record: r, at: now() });
    },
  };
  log(`Soundcheck run ${base.run}${state.attempt > 1 ? ` (attempt ${state.attempt})` : ""}: ${phases.join(" → ")}${phases.some((ph) => ph !== "automated") ? ` against ${base.target.url}` : ""}`);
  log(`Evidence: ${base.outDir}`);
  save();
  emit({ type: "run-started", run: base.run, ...(o.description ? { description: o.description } : {}), attempt: state.attempt, phases, outDir: base.outDir, at: now() });
  const beat = setInterval(() => emit({ type: "heartbeat", ...(current ? { unit: current } : {}), steps: records.length, at: now() }), o.heartbeatMs ?? 15_000);
  beat.unref();

  try {
    let stopped: string | null = null;
    for (const phase of phases) {
      if (stopped) {
        const ph: PhaseRecord = { id: phase, status: "skipped", summary: stopped };
        phaseRecords.push(ph);
        emit({ type: "phase-finished", phase: ph, at: now() });
        log(`\n${PHASE_TITLE[phase]}: skipped (${stopped})`);
        continue;
      }
      log(`\n${PHASE_TITLE[phase]}`);
      emit({ type: "phase-started", phase, at: now() });
      if (phase !== "automated" && pre === undefined) {
        pre = o.preflight === false ? null : await preflight(project, work, contextFor, log);
        if (pre) {
          for (const [k, v] of Object.entries(pre.deployed)) {
            deployed.set(k, Promise.resolve(v));
            known[k] = v;
          }
          state.preflight = { ms: pre.ms, checks: pre.checks };
          save();
          emit({ type: "preflight", checks: pre.checks, ms: pre.ms, at: now() });
        }
      }
      const t0 = Date.now();
      const recs: StepRecord[] = [];
      if (phase === "automated") recs.push(...(await runAutomated(base, project, o, ledger, progress)));
      else {
        if (phase === "security" && doChecks) recs.push(...(await runChecks(base, project, o, ledger, spend, progress, pre ?? null)));
        const r = await runAreas(base, contextFor, project, areas.filter((a) => a.phase === phase), phase, o, spend, ledger, deployed, known, progress, pre ?? null);
        paused = r.paused;
        recs.push(...r.records);
      }
      current = undefined;
      const n = (st: string) => recs.filter((r) => r.status === st).length;
      const bad = n("failed") + n("blocked");
      const ran = recs.length - n("skipped");
      const summary = !recs.length ? "nothing selected" : [`${n("passed")} passed`, n("cached") && `${n("cached")} cached`, n("failed") && `${n("failed")} failed`, n("blocked") && `${n("blocked")} blocked`, n("waiting") && `${n("waiting")} waiting`, n("skipped") && `${n("skipped")} skipped`].filter(Boolean).join(", ");
      const tokens = recs.reduce((t, r) => t + (r.tokens?.total ?? 0), 0);
      const ph: PhaseRecord = { id: phase, status: !recs.length ? "skipped" : bad ? "failed" : "passed", summary, ms: Date.now() - t0, ...(tokens ? { tokens } : {}) };
      phaseRecords.push(ph);
      save();
      emit({ type: "phase-finished", phase: ph, at: now() });
      if (paused) stopped = `paused: ${paused}`;
      else if (bad && ran && project.master.onFail === "stop" && !o.keepGoing) stopped = `${phase} failed`;
    }
  } catch (e) {
    Object.assign(state, { status: "error", error: (e as Error).message.split("\n")[0], finishedAt: now() });
    save();
    emit({ type: "run-finished", status: "error", exitCode: 2, results: path.join(base.outDir, "results.json"), at: now() });
    throw e;
  } finally {
    clearInterval(beat);
    await ledger.close();
  }
  for (const [k, v] of deployed) known[k] = await v;
  const status = runStatus(records, paused);
  Object.assign(state, { status, finishedAt: now() });
  if (outputs) state.outputs = `s3://${outputs.bucket}/${outputs.prefix}${base.run}/`;
  save();
  let uploaded: string | undefined;
  if (outputs) {
    try {
      const up = await uploadRun(outputs, base.outDir, base.run, base.vault);
      uploaded = up.url;
      log(`Uploaded ${up.files} files to ${up.url}`);
    } catch (e) {
      // The run's own result stands; only the copy is missing.
      delete state.outputs;
      state.uploadError = (e as Error).message.split("\n")[0];
      save();
      log(`Couldn't upload the run folder: ${state.uploadError}`);
    }
  }
  emit({ type: "run-finished", status, exitCode: EXIT_CODES[status], results: path.join(base.outDir, "results.json"), ...(uploaded ? { outputs: uploaded } : {}), at: now() });
  return { ctx: base, records, phases: phaseRecords, paused, deployed: known, status, attempt: state.attempt, ...(uploaded ? { outputs: uploaded } : {}) };
}

interface RunState {
  description?: string;
  /** The options the run was started with (or its `--spec` file). */
  spec?: RunSpecRecord;
  startedAt: string;
  finishedAt?: string;
  attempt: number;
  status: RunStatus | "running" | "error";
  error?: string;
  outputs?: string;
  uploadError?: string;
  preflight?: { ms: number; checks: PreflightCheck[] };
}

type RunSpecRecord = Partial<RunSpec> & { file?: string };

/** The run's selection as a run spec: the `--spec` file's, else the options given. */
function runSpecOf(o: RunOptions): RunSpecRecord {
  if (o.spec) return o.spec;
  return {
    ...(o.phases ? { phases: o.phases } : {}),
    ...(o.tasks ? { tasks: o.tasks } : {}),
    ...(o.checks ? { checks: o.checks } : {}),
    ...(o.units ? { units: o.units } : {}),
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
}

/** How many times this run id ran before, from the results.json an earlier attempt left. */
function previousAttempt(ctx: RunContext): number {
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(ctx.outDir, "results.json"), "utf8"));
    return prev.run === ctx.run ? Number(prev.attempt) || 1 : 0;
  } catch {
    return 0;
  }
}

const PHASE_TITLE: Record<PhaseId, string> = { automated: "Automated", e2e: "E2E", security: "Security" };

/** The automated phase: each task in order, cached when its inputs haven't changed since it passed. */
async function runAutomated(ctx: RunContext, project: Project, o: RunOptions, ledger: Ledger, progress: Progress): Promise<StepRecord[]> {
  const log = progress.log;
  const plans = await planAutomated(project, ledger, { only: o.tasks, fresh: o.fresh });
  const statusOf = new Map<string, string>();
  const out: StepRecord[] = [];
  for (const plan of plans) {
    const { task, unit } = plan;
    const rec = { phase: "automated" as const, unit, ...(task.description ? { description: task.description } : {}), recheck: recheckCommand(project, o, ["--unit", unit]), area: "automated", journey: task.id, step: 0, kind: "task" };
    const need = (task.needs ?? []).find((n) => !["passed", "cached"].includes(statusOf.get(n) ?? "skipped"));
    let r: StepRecord;
    if (need) r = { ...rec, status: "blocked", summary: `needs ${need}, which ${statusOf.get(need) ?? "did not run"}` };
    else if (plan.cached) r = { ...rec, status: "cached", summary: `unchanged since run ${plan.cached.run}: ${plan.cached.summary}`, cachedFrom: plan.cached.run };
    else {
      progress.unit("automated", unit);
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
      if (plan.fingerprint) await ledger.record(unit, { fingerprint: plan.fingerprint, status: r.status, run: ctx.run, at: new Date().toISOString(), summary: r.summary.slice(0, 300) });
    }
    statusOf.set(task.id, r.status);
    out.push(r);
    progress.step(r);
    log(`  ${mark(r.status)} ${task.title ?? task.id}: ${r.summary}`);
  }
  return out;
}

/** The security phase's checks that need no model: scanners on the checkout, HTTP checks on the target. */
async function runChecks(ctx: RunContext, project: Project, o: RunOptions, ledger: Ledger, spend: Spend, progress: Progress, pre: PreflightResult | null): Promise<StepRecord[]> {
  const log = progress.log;
  const out: StepRecord[] = [];
  const plans = await planSecurity(project, ledger, { only: o.checks, fresh: o.fresh });
  if (plans.length) log("  Checks");
  for (const plan of plans) {
    const rec = { phase: "security" as const, unit: plan.unit, description: CHECK_DESCRIPTIONS[plan.id], recheck: recheckCommand(project, o, ["--unit", plan.unit]), area: "checks", journey: plan.id, step: 0, kind: "check" };
    let r: StepRecord;
    const blocked = plan.cached ? null : pre?.blockCheck(plan.id);
    if (plan.cached) r = { ...rec, status: "cached", summary: `unchanged since run ${plan.cached.run} (${ago(plan.cached.at)} ago): ${plan.cached.summary}`, cachedFrom: plan.cached.run };
    else if (blocked) r = { ...rec, status: "blocked", summary: `preflight: ${blocked}` };
    else {
      progress.unit("security", plan.unit);
      const dir = path.join(ctx.outDir, "checks", plan.id);
      fs.mkdirSync(dir, { recursive: true });
      const t0 = Date.now();
      const before = spend.snapshot();
      let res: StepResult;
      try {
        res = await runSecurityCheck(ctx, plan, dir, { ledger, spend, log });
      } catch (e) {
        res = { status: "failed", summary: `error: ${(e as Error).message.split("\n")[0]}` };
      }
      const used = spend.since(before);
      r = { ...rec, ...res, ms: Date.now() - t0, ...(used ? { tokens: used } : {}) };
      if (plan.fingerprint && (r.status === "passed" || r.status === "failed")) await ledger.record(plan.unit, { fingerprint: plan.fingerprint, status: r.status, run: ctx.run, at: new Date().toISOString(), summary: r.summary.slice(0, 300) });
    }
    out.push(r);
    progress.step(r);
    log(`    ${mark(r.status)} ${plan.id}: ${r.summary}`);
  }
  return out;
}

/** An area phase (e2e or security): each journey's steps in order, as its account. */
async function runAreas(
  base: RunContext,
  contextFor: (target?: string) => RunContext,
  project: Project,
  areas: Area[],
  phase: PhaseId,
  o: RunOptions,
  spend: Spend,
  ledger: Ledger,
  deployed: Map<string, Promise<Deployed>>,
  known: Record<string, Deployed>,
  progress: Progress,
  pre: PreflightResult | null,
): Promise<{ records: StepRecord[]; paused?: string }> {
  const log = progress.log;
  const records: StepRecord[] = [];
  const add = (r: StepRecord) => {
    records.push(r);
    progress.step(r);
  };
  let paused: string | undefined;

  outer: for (const area of areas) {
    log(`\n${area.title}`);
    for (const journey of area.journeys) {
      if (!journeySelected(o, phase, area, journey)) continue;
      const caseSteps = o.cases?.length ? selectStepsForCases(journey, new Set(o.cases)) : null;
      const ctx = contextFor(journey.target);
      log(`  ${journey.title ?? journey.id}${journey.as ? ` (as ${journey.as})` : ""}`);
      let stop: string | null = null;
      /** Outputs of this journey's steps so far, by step id. */
      const outputs = new Map<string, Record<string, string>>();
      const unit = `${phase}:${area.id}/${journey.id}`;
      const recheck = recheckCommand(project, o, ["--unit", unit]);
      if (!deployed.has(ctx.target.key)) {
        const d = deployedVersion(ctx);
        deployed.set(ctx.target.key, d);
        const v = await d;
        known[ctx.target.key] = v;
        const short = (c?: string) => c?.slice(0, 9);
        if (v.mode === "git") log(`  (${ctx.target.key} runs ${short(v.commit)}${v.head && v.head !== v.commit ? `; the checkout is at ${short(v.head)}` : ""})`);
        else if (v.mode === "none" && ctx.target.version) log(`  (can't tell what ${ctx.target.key} runs: ${v.why}; every journey runs)`);
      }
      const dep = await deployed.get(ctx.target.key)!;
      const plan = await planJourney(ctx, phase, area, journey, dep, ledger, o.fresh);
      if (plan.cached && !o.kinds && !o.cases?.length) {
        const c = plan.cached;
        const why = `unchanged${c.commit ? ` at ${dep.commit?.slice(0, 9)}` : ""} since run ${c.run} (${ago(c.at)} ago)`;
        journey.steps.forEach((step, i) =>
          add({ phase, unit, recheck, ...(step.id ? { id: step.id } : {}), ...(step.description ? { description: step.description } : {}), ...(step.cases ? { cases: step.cases } : {}), area: area.id, journey: journey.id, step: i, kind: kindOf(step), account: journey.as, status: "cached", summary: i === 0 ? why : "with its journey", cachedFrom: c.run }),
        );
        log(`    ${mark("cached")} ${why}`);
        continue;
      }
      const blocked = pre?.blockJourney(ctx.target.key, journey);
      if (blocked) {
        journey.steps.forEach((step, i) =>
          add({ phase, unit, recheck, ...(step.id ? { id: step.id } : {}), ...(step.description ? { description: step.description } : {}), area: area.id, journey: journey.id, step: i, kind: kindOf(step), account: journey.as, ...(i === 0 ? { status: "blocked", summary: `preflight: ${blocked}` } : { status: "skipped", summary: "after step 1 blocked" }) }),
        );
        log(`    ${mark("blocked")} preflight: ${blocked}`);
        continue;
      }
      const first = records.length;
      progress.unit(phase, unit);
      for (let i = 0; i < journey.steps.length; i++) {
        const step = journey.steps[i];
        const kind = kindOf(step);
        const rec = { phase, unit, recheck, ...(step.id ? { id: step.id } : {}), ...(step.description ? { description: step.description } : {}), ...(step.cases ? { cases: step.cases } : {}), area: area.id, journey: journey.id, step: i, kind, account: journey.as };
        if (stop) {
          add({ ...rec, status: "skipped", summary: stop });
          continue;
        }
        if (caseSteps && !caseSteps.has(i)) {
          add({ ...rec, status: "skipped", summary: `not in selected cases (${o.cases!.join(", ")})` });
          continue;
        }
        if (o.kinds && !o.kinds.includes(kind)) {
          add({ ...rec, status: "skipped", summary: `${kind} steps not selected` });
          continue;
        }
        const over = spend.over();
        if (over) {
          paused = over;
          add({ ...rec, status: "skipped", summary: `paused: ${over}` });
          break outer;
        }
        const dir = path.join(ctx.outDir, area.id, journey.id, `step-${i + 1}-${kind}`);
        fs.mkdirSync(dir, { recursive: true });
        const sc: StepContext = { ctx, area, journey, index: i, account: journey.as, cases: step.cases, severity: step.severity, dir, spend, log };
        const t0 = Date.now();
        const before = spend.snapshot();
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
        const used = spend.since(before);
        if (used) r.tokens = used;
        if (step.id && r.status === "passed" && r.outputs) outputs.set(step.id, r.outputs);
        add({ ...rec, ...r, ...(r.outputs ? { outputs: Object.fromEntries(Object.entries(r.outputs).map(([k, v]) => [k, redact(v)])) } : {}) });
        log(`    ${mark(r.status)} ${i + 1}. ${kind}: ${r.summary}${used ? ` (${shortCount(used.total)} tokens)` : ""}`);
        if (r.status === "failed" || r.status === "blocked") stop = `after step ${i + 1} ${r.status}`;
      }
      // Into the ledger: a journey that ran to its end, or failed on the way. One only partly run
      // (--only, a pause) or waiting for a person says nothing either way.
      const mine = records.slice(first);
      const outcome = mine.some((r) => r.status === "failed" || r.status === "blocked") ? "failed" : mine.length === journey.steps.length && mine.every((r) => r.status === "passed") ? "passed" : null;
      if (plan.fingerprint && outcome && !paused)
        await ledger.record(unit, { fingerprint: plan.fingerprint, ...(dep.commit ? { commit: dep.commit } : {}), status: outcome, run: ctx.run, at: new Date().toISOString(), summary: mine.find((r) => r.status !== "passed")?.summary.slice(0, 300) ?? `${mine.length} steps passed` });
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

function preflightLine(checks: PreflightCheck[]): string {
  const bad = checks.filter((c) => c.status !== "ok");
  if (!bad.length) return `Preflight: all ${checks.length} checks passed.`;
  return [`Preflight: ${checks.length - bad.length} of ${checks.length} checks passed.`, ...bad.map((c) => `- ${c.status === "failed" ? "✗" : c.status === "renewed" ? "↻" : "!"} ${c.id}: ${c.summary}`)].join("\n");
}

export const mark = (s: StepResult["status"]) => ({ passed: "✓", failed: "✗", blocked: "■", waiting: "…", skipped: "-", cached: "↺" })[s];

/** results.json (whole, by rename, so a reader never sees half of it) and SUMMARY.md. */
function write(ctx: RunContext, records: StepRecord[], phases: PhaseRecord[], spend: Spend, paused: string | undefined, deployed: Record<string, Deployed>, state: RunState) {
  const findings = readFindings(ctx.outDir);
  const count = (s: string) => records.filter((r) => r.status === s).length;
  const usesTarget = phases.some((ph) => ph.id !== "automated");
  const file = path.join(ctx.outDir, "results.json");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        run: ctx.run,
        ...(state.description ? { description: state.description } : {}),
        ...(state.spec ? { spec: state.spec } : {}),
        status: state.status,
        ...(state.status === "error" ? { exitCode: 2, error: state.error } : state.status !== "running" ? { exitCode: EXIT_CODES[state.status] } : {}),
        attempt: state.attempt,
        project: ctx.project.dir,
        target: ctx.target.url,
        deployed,
        startedAt: state.startedAt,
        updatedAt: new Date().toISOString(),
        ...(state.finishedAt ? { finishedAt: state.finishedAt } : {}),
        paused,
        ...(state.preflight ? { preflight: state.preflight } : {}),
        ...(state.outputs ? { outputs: state.outputs } : {}),
        ...(state.uploadError ? { uploadError: state.uploadError } : {}),
        spend: { tokens: spend.tokens, ...spend.snapshot(), usd: Number(spend.usd.toFixed(4)) },
        phases,
        steps: records,
        findings: findings.length,
      },
      null,
      2,
    ),
  );
  fs.renameSync(tmp, file);
  const cell = (t: string) => t.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const tables = phases.flatMap((ph) => {
    const recs = records.filter((r) => r.phase === ph.id);
    const head = `\n## ${PHASE_TITLE[ph.id]}: ${ph.status}${ph.summary ? ` (${ph.summary})` : ""}\n`;
    if (!recs.length) return [head];
    if (ph.id === "automated")
      return [head, "| Task | Result | Summary |", "|---|---|---|", ...recs.map((r) => `| ${r.journey} | ${mark(r.status)} ${r.status} | ${cell(r.summary)} |`)];
    return [
      head,
      "| Area | Journey | Step | Result | Cases | Tokens | Summary |",
      "|---|---|---|---|---|---|---|",
      ...recs.map((r) => {
        const cases = r.cases?.length ? r.cases.join(", ") : "";
        const used = r.tokens ? `${shortCount(r.tokens.total)}${r.tokens.usd ? ` · $${r.tokens.usd.toFixed(4)}` : ""}` : "";
        return `| ${r.area} | ${r.journey} | ${r.step + 1} ${r.kind} | ${mark(r.status)} ${r.status} | ${cell(cases)} | ${used} | ${cell(r.summary)} |`;
      }),
    ];
  });
  const modelSpendLines = Object.entries(spend.snapshot().byModel).map(
    ([k, m]) => `- \`${k}\`: ${m.total.toLocaleString("en")} tokens (in ${m.input.toLocaleString("en")}, out ${m.output.toLocaleString("en")}, cache read ${m.cacheRead.toLocaleString("en")}, cache write ${m.cacheWrite.toLocaleString("en")})${m.usd ? `, about $${m.usd.toFixed(4)}` : ""}`,
  );
  const rechecks = [...new Map(records.filter((r) => r.status === "failed" || r.status === "blocked").map((r) => [r.unit, r.recheck])).values()];
  const lines = [
    `# Soundcheck run ${ctx.run}`,
    "",
    `**${state.status === "running" ? "Running" : state.status}**${state.attempt > 1 ? ` (attempt ${state.attempt})` : ""}.${state.description ? ` ${state.description}` : ""}`,
    `${usesTarget ? `Target ${ctx.target.url}. ` : ""}${count("passed")} passed, ${count("cached")} cached (unchanged since they passed), ${count("failed")} failed, ${count("blocked")} blocked, ${count("waiting")} waiting for a person, ${count("skipped")} skipped. ${findings.length} findings.`,
    `\nPhases: ${phases.map((ph) => `${ph.id} ${ph.status === "skipped" ? "-" : mark(ph.status)} ${ph.status}`).join(" · ")}`,
    state.preflight ? `\n${preflightLine(state.preflight.checks)}` : "",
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
