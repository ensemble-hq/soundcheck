/**
 * Run events: what a run reports as it goes, one JSON object per line (`--events <file>`, or
 * `onEvent` as a library). A host follows the file live, so this is a contract: every line has
 * `v` (this format's version), `seq` (1, 2, 3 … within one run of the command), `ts` (when) and
 * `run` (the run's id), and the ids of what it is about (phase, unit, area, journey, step).
 * New event types and new fields may come within a version; a reader ignores what it doesn't know.
 * Anything else (a field renamed or removed, a meaning changed) is a new `v`.
 *
 * docs/EVENTS.md says what each event means and the order they come in; schema/events.schema.json
 * is generated from these definitions (src/schema-gen.ts).
 */
import { z } from "zod";
import { AreaKind, PhaseId, Severity } from "./contract.js";

export const EVENTS_VERSION = 1;

const count = z.number().int().min(0);
const maybe = count.nullable();
const StepStatus = z.enum(["passed", "failed", "blocked", "waiting", "skipped", "cached"]).describe("cached: not run, unchanged since it passed; waiting: for a person; skipped: not run (an earlier step failed, not selected, or nothing to run)");
const StepKindOrUnit = z.enum(["spec", "explore", "script", "manual", "api", "suite", "task", "check"]).describe("The step's kind; `task` for an automated task, `check` for a security check");
const UnitKind = z.enum(["task", "check", "journey"]);
const Counts = z
  .object({ passed: count, failed: count, blocked: count, waiting: count, skipped: count, cached: count })
  .describe("How many had each status");

const envelope = {
  v: z.literal(EVENTS_VERSION).describe("The events format's version"),
  seq: z.number().int().min(1).describe("1 for the first line of a run, then one more for each line: a gap means a line was lost"),
  ts: z.iso.datetime().describe("When it happened (ISO 8601, UTC)"),
  run: z.string().describe("The run's id (--run, or made up)"),
};

/**
 * Where an event is: its phase, its unit (`automated:<task>`, `security:<check>`, or
 * `<phase>:<area>/<journey>`), and its area and journey ids. A task's area is `automated` and its
 * journey the task's id; a security check's area is `checks` and its journey the check's id (as in
 * results.json).
 */
const at = {
  phase: PhaseId,
  unit: z.string(),
  area: z.string(),
  journey: z.string(),
};
const atStep = { ...at, step: count.describe("The step's index in its journey, from 0 (a task or check is step 0)") };

/** A step's result, as results.json has it in `steps`. Fields past these may be there too. */
export const StepRecordSchema = z
  .looseObject({
    ...atStep,
    areaKind: AreaKind,
    kind: StepKindOrUnit,
    status: StepStatus,
    summary: z.string(),
    recheck: z.string().describe("The command that runs just this unit again"),
    id: z.string().optional(),
    description: z.string().optional(),
    cases: z.array(z.string()).optional(),
    severity: Severity.optional(),
    account: z.string().optional(),
    ms: count.optional(),
    findings: count.optional(),
    evidence: z.array(z.string()).optional(),
    cachedFrom: z.string().optional(),
    tests: z
      .looseObject({
        total: maybe,
        passed: maybe.optional(),
        failed: maybe,
        skipped: maybe,
        failures: z.array(z.looseObject({ name: z.string(), message: z.string(), trace: z.string().optional() })),
        from: z.enum(["junit", "tap", "jest", "log", "exit-code"]).optional(),
        mode: z.enum(["all", "related", "patterns"]).optional(),
        files: z.array(z.string()).optional(),
      })
      .optional()
      .describe("A suite step's tests (or an automated task's, from its JUnit report)"),
  })
  .describe("A step's result: results.json's `steps` entry");

/** A finding as it is filed: findings.jsonl's line. Fields past these may be there too. */
export const FindingSchema = z.looseObject({
  title: z.string(),
  severity: Severity,
  what: z.string(),
  fingerprint: z.string().describe("Names the problem across runs"),
  at: z.string(),
  cases: z.array(z.string()).optional(),
  area: z.string().optional(),
  journey: z.string().optional(),
  step: count.optional(),
  issue: z.string().optional(),
  known: z.boolean().optional(),
});

const PreflightCheckSchema = z.object({ id: z.string(), status: z.enum(["ok", "renewed", "warning", "failed"]), summary: z.string() });

const e = <T extends string, S extends z.ZodRawShape>(type: T, shape: S, describe: string) => z.object({ ...envelope, type: z.literal(type), ...shape }).describe(describe);

export const RunEventSchema = z.discriminatedUnion("type", [
  e("run-started", { attempt: z.number().int().min(1), phases: z.array(PhaseId), outDir: z.string(), description: z.string().optional(), changed: count.optional().describe("With --changed: how many files the change touched") }, "The first line of a run"),
  e("phase-started", { phase: PhaseId }, "A phase begins"),
  e("preflight", { phase: PhaseId, checks: z.array(PreflightCheckSchema), ms: count }, "What was checked before anything was spent; failed ones block what depends on them"),
  e("area-started", { phase: PhaseId, area: z.string(), kind: AreaKind, title: z.string(), journeys: count.describe("How many of its journeys this run selected") }, "An area begins (only areas with selected journeys)"),
  e("unit-started", { ...at, unitKind: UnitKind, steps: count.describe("How many steps it has") }, "A unit (a task, a check, or a journey) begins"),
  e("step-started", { ...atStep, kind: StepKindOrUnit, id: z.string().optional(), cases: z.array(z.string()).optional(), severity: Severity.optional() }, "A step begins running (cached, blocked and skipped steps have no step-started)"),
  e("progress", { ...atStep, passed: maybe, failed: maybe, skipped: maybe, total: maybe.describe("How many tests there are, once the runner has said") }, "A running suite's test counts so far; null where its output doesn't say"),
  e("finding", { phase: PhaseId.optional(), unit: z.string().optional(), area: z.string().optional(), journey: z.string().optional(), step: count.optional(), finding: FindingSchema }, "A finding was filed"),
  e("step-finished", { ...atStep, status: StepStatus, summary: z.string(), record: StepRecordSchema }, "A step's result, as it lands (every step of a selected unit has one, run or not)"),
  e("unit-finished", { ...at, unitKind: UnitKind, status: StepStatus.describe("The worst of its steps' statuses: failed, blocked, waiting; cached or skipped when all its steps were; else passed"), steps: Counts }, "A unit ends"),
  e("area-finished", { phase: PhaseId, area: z.string(), kind: AreaKind, status: StepStatus, journeys: Counts }, "An area ends"),
  e("phase-finished", { phase: PhaseId, status: z.enum(["passed", "failed", "skipped"]), summary: z.string(), ms: count.optional(), tokens: count.optional() }, "A phase ends; one that didn't run (an earlier phase failed) has phase-finished, skipped, and no phase-started"),
  e("heartbeat", { unit: z.string().optional(), steps: count.describe("How many step results are in so far") }, "Still going, every 15 seconds by default"),
  e(
    "run-finished",
    {
      status: z.enum(["passed", "failed", "blocked", "paused", "waiting", "error"]),
      exitCode: z.number().int(),
      results: z.string().describe("results.json's path"),
      findings: count,
      outputs: z.string().optional().describe("Where the run folder was uploaded"),
      error: z.string().optional().describe("For status error: what broke"),
    },
    "The last line of a run. `error`: the run itself broke (exit code 2)",
  ),
]);

export type RunEvent = z.infer<typeof RunEventSchema>;
type Distribute<T> = T extends unknown ? Omit<T, keyof typeof envelope> : never;
/** An event before its envelope (v, seq, ts, run) is added. */
export type EventBody = Distribute<RunEvent>;
