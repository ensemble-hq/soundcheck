/**
 * The catalog: every unit a run can do (automated tasks, security checks, journeys), each with
 * what it checks in words (`description`), what it depends on (`inputs`, `covers`, `needs`), its
 * steps, whether a run now would do it or find it cached, and the command that runs just it.
 *
 * It is what `soundcheck list` prints, and with `--json` what an agent reads to pick the units a
 * change touches, then runs with `soundcheck run --unit a,b,c`. Building it runs nothing and makes
 * no run folder; it reads the ledger and asks each target what it runs.
 */
import { ago, coversOf, deployedVersion, planJourney, type Deployed } from "./changes.js";
import type { RunContext } from "./context.js";
import type { AreaKind, PhaseId, Step, StepKind } from "./contract.js";
import type { Ledger } from "./ledger.js";
import { targetOf, type Project } from "./load.js";
import { planAutomated } from "./runners/automated.js";
import { CHECK_DESCRIPTIONS, planSecurity } from "./runners/security.js";
import { journeySelected, journeyTouched, kindOf, recheckCommand, selectAreas, selectPhases, selectStepsForCases, type RunOptions } from "./run.js";
import { Vault } from "./secrets.js";

export interface CatalogStep {
  n: number;
  kind: StepKind;
  id?: string;
  description?: string;
  /** Test case IDs the step covers. */
  cases?: string[];
  severity?: string;
  /** The step's goal, command, spec or call, on one line. */
  what: string;
}

export interface CatalogUnit {
  unit: string;
  phase: PhaseId;
  kind: "task" | "check" | "journey";
  id: string;
  title?: string;
  description?: string;
  /** For a journey: its area. */
  area?: { id: string; title: string; kind: AreaKind; description?: string };
  /** Globs whose change makes it run again: a task's or check's inputs, a journey's covers. */
  inputs?: string[];
  needs?: string[];
  as?: string;
  target?: string;
  onDemand?: boolean;
  steps?: CatalogStep[];
  /** What a run now would do: run it, find it cached, or be blocked. */
  state: "runs" | "cached" | "blocked";
  why: string;
  cachedFrom?: string;
  recheck: string;
}

export interface Catalog {
  project: string;
  /** The app, in the contract's words (`app.notes`). */
  app?: string;
  phases: PhaseId[];
  units: CatalogUnit[];
}

const line = (s: string) => s.split("\n")[0].trim().slice(0, 160);

export function stepWhat(s: Step): string {
  return line("spec" in s ? s.spec : "explore" in s ? s.explore.goal : "script" in s ? s.script.run : "api" in s ? `${s.api.method} ${s.api.url}` : "suite" in s ? s.suite.run : `${s.manual.checklist.length} checks for ${s.manual.who}`);
}

export async function catalog(p: Project, ledger: Ledger, o: Pick<RunOptions, "phases" | "tasks" | "checks" | "wave" | "areas" | "journeys" | "cases" | "target" | "fresh" | "changed"> = {}): Promise<Catalog> {
  const phases = selectPhases(p, o);
  const units: CatalogUnit[] = [];
  const areaPicked = !!(o.wave || o.areas?.length || o.journeys?.length || o.cases?.length);
  const vault = new Vault(p.master.vault);
  const deployed = new Map<string, Promise<Deployed>>();
  for (const ph of phases) {
    if (ph === "automated" && p.master.automated && (!areaPicked || o.tasks?.length)) {
      for (const t of await planAutomated(p, ledger, { only: o.tasks, fresh: o.fresh }))
        units.push({
          unit: t.unit,
          phase: ph,
          kind: "task",
          id: t.task.id,
          ...(t.task.title ? { title: t.task.title } : {}),
          ...(t.task.description ? { description: t.task.description } : {}),
          ...(t.task.inputs ? { inputs: t.task.inputs } : {}),
          ...(t.task.needs?.length ? { needs: t.task.needs } : {}),
          steps: [{ n: 1, kind: "script", what: line(t.task.run ?? `serve ${t.task.serve?.run}`) }],
          ...(t.cached
            ? { state: "cached" as const, why: `unchanged since run ${t.cached.run}, ${ago(t.cached.at)} ago`, cachedFrom: t.cached.run }
            : { state: "runs" as const, why: t.fingerprint ? `${t.files} input files changed, or not passed yet` : "no `inputs`: always runs" }),
          recheck: recheckCommand(p, o, ["--unit", t.unit]),
        });
    }
    if (ph === "security" && p.master.security && !areaPicked)
      for (const c of await planSecurity(p, ledger, { only: o.checks, fresh: o.fresh }))
        units.push({
          unit: c.unit,
          phase: ph,
          kind: "check",
          id: c.id,
          description: CHECK_DESCRIPTIONS[c.id],
          ...(c.tool ? { title: c.tool } : {}),
          ...(c.blocked
            ? { state: "blocked" as const, why: c.blocked }
            : c.cached
              ? { state: "cached" as const, why: `unchanged since run ${c.cached.run}, ${ago(c.cached.at)} ago`, cachedFrom: c.cached.run }
              : { state: "runs" as const, why: c.live ? "checks the target: always runs" : `${c.files} files changed, or not passed yet` }),
          recheck: recheckCommand(p, o, ["--unit", c.unit]),
        });
    if (o.checks?.length || o.tasks?.length) continue;
    for (const a of selectAreas(p, { wave: o.wave, areas: o.areas, force: true }).filter((x) => x.phase === ph))
      for (const j of a.journeys) {
        if (o.journeys?.length && !journeySelected(o, ph, a, j)) continue;
        if (!journeyTouched(p, a, j, o.changed)) continue;
        // With cases: only journeys with a step for one, and only those steps (and what they use).
        const picked = o.cases?.length ? selectStepsForCases(j, new Set(o.cases)) : null;
        if (picked && !picked.size) continue;
        const unit = `${ph}:${a.id}/${j.id}`;
        const covers = coversOf(a, j);
        let state: Pick<CatalogUnit, "state" | "why" | "cachedFrom"> = { state: "runs", why: "no `covers`: always runs" };
        if (covers.length) {
          const t = targetOf(p, j.target ?? o.target);
          const ctx = { project: p, vault, inbox: null, run: "list", stateDir: "", outDir: "", target: t } as RunContext;
          if (ph !== "automated" && !deployed.has(t.key)) deployed.set(t.key, deployedVersion(ctx));
          const plan = await planJourney(ctx, ph, a, j, ph === "automated" ? { mode: "checkout" } : await deployed.get(t.key)!, ledger, o.fresh);
          state = plan.cached
            ? { state: "cached", why: `unchanged since run ${plan.cached.run}, ${ago(plan.cached.at)} ago`, cachedFrom: plan.cached.run }
            : { state: "runs", why: plan.why ?? `no pass on its ${plan.files} covered file${plan.files === 1 ? "" : "s"} as they are now, within ${p.master.changes.ttl}` };
        }
        units.push({
          unit,
          phase: ph,
          kind: "journey",
          id: j.id,
          ...(j.title ? { title: j.title } : {}),
          ...(j.description ? { description: j.description } : {}),
          area: { id: a.id, title: a.title, kind: a.kind, ...(a.description ? { description: a.description } : {}) },
          ...(covers.length ? { inputs: covers } : {}),
          ...(j.as ? { as: j.as } : {}),
          ...(j.target ? { target: j.target } : {}),
          ...(j.onDemand ? { onDemand: true } : {}),
          steps: j.steps.flatMap((s, i) => (picked && !picked.has(i) ? [] : [{ n: i + 1, kind: kindOf(s), ...(s.id ? { id: s.id } : {}), ...(s.description ? { description: s.description } : {}), ...(s.cases?.length ? { cases: s.cases } : {}), ...(s.severity ? { severity: s.severity } : {}), what: stepWhat(s) }])),
          ...state,
          recheck: recheckCommand(p, o, ["--unit", unit]),
        });
      }
  }
  // As a run: the automated phase only when it has something to do.
  const doing = phases.filter((ph) => ph !== "automated" || units.some((u) => u.phase === ph) || !!o.phases?.includes(ph));
  return { project: p.master.name, ...(p.master.app.notes ? { app: p.master.app.notes.trim() } : {}), phases: doing, units };
}

/** Checks `units` against the contract and sorts them by what selects them in a run. */
export function resolveUnits(p: Project, units: string[]): { phases: PhaseId[]; tasks: string[]; checks: string[]; journeys: string[] } {
  const tasks: string[] = [];
  const checks: string[] = [];
  const journeys: string[] = [];
  const phases = new Set<PhaseId>();
  const sec = p.master.security;
  for (const u of units) {
    const m = /^(automated|e2e|security):(.+)$/.exec(u);
    const rest = m?.[2] ?? "";
    if (m?.[1] === "automated" && p.master.automated?.tasks.some((t) => t.id === rest)) {
      tasks.push(rest);
      phases.add("automated");
    } else if (m?.[1] === "security" && !rest.includes("/") && sec && rest in sec && sec[rest as keyof typeof sec]) {
      checks.push(rest);
      phases.add("security");
    } else if (m && rest.includes("/") && p.areas.some((a) => a.phase === m[1] && a.id === rest.split("/")[0] && a.journeys.some((j) => j.id === rest.slice(rest.indexOf("/") + 1)))) {
      journeys.push(u);
      phases.add(m[1] as PhaseId);
    } else throw new Error(`no unit "${u}" (soundcheck list --json shows them)`);
  }
  const order: PhaseId[] = p.master.phases ?? ["automated", "e2e", "security"];
  return { phases: [...order.filter((ph) => phases.has(ph)), ...[...phases].filter((ph) => !order.includes(ph))], tasks, checks, journeys };
}
