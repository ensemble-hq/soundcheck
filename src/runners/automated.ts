/**
 * The automated phase: the project's own tests, run on the checkout (unit and integration
 * suites, type checks, linters, smoke tests). Soundcheck doesn't write these tests; it runs the
 * commands the contract names, in order, and keeps what they did.
 *
 * - A task runs `run` with sh in the repository root (or its `cwd`). Exit 0 passes, 3 is blocked,
 *   anything else fails. Output is redacted into the task's output.log.
 * - `serve` starts the app from the checkout first, waits for `ready`, then runs the task's
 *   `checks` (the same API checks as e2e, held to the served host) and `run` (with
 *   SOUNDCHECK_BASE_URL), and stops the app, its whole process group, at the end.
 * - `report.junit` names a JUnit file the command writes; the tests that failed go in the result.
 * - `needs` names earlier tasks that must pass first.
 * - A task with `inputs` whose fingerprint (src/ledger.ts) matches its last pass is `cached`,
 *   not run. A task without `inputs`, or with `cache: false`, always runs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describeCheck, runCheck } from "../checks.js";
import type { AutomatedTask } from "../contract.js";
import type { RunContext } from "../context.js";
import { readJunit } from "../junit.js";
import { fingerprint, type Ledger, type LedgerEntry } from "../ledger.js";
import type { Project } from "../load.js";
import { redact, resolveRef } from "../secrets.js";
import type { StepResult, TaskTests } from "./types.js";

export const toMs = (d: string) => Number(d.slice(0, -1)) * ({ s: 1000, m: 60_000, h: 3_600_000 }[d.slice(-1)] ?? 1000);

/** Where the repository is: the contract's `root`, from the contract's folder. */
export const repoRoot = (p: Project) => path.resolve(p.dir, p.master.root);

export const taskUnit = (id: string) => `automated:${id}`;

export interface TaskPlan {
  task: AutomatedTask;
  unit: string;
  /** Absent when the task is never cached (no inputs, or cache: false). */
  fingerprint?: string;
  /** How many files went into the fingerprint. */
  files?: number;
  /** Its last pass on this same fingerprint, when there is one. */
  cached?: LedgerEntry;
}

/**
 * The tasks a run does, in contract order, each with its fingerprint and whether it can be
 * skipped. `only` picks tasks by id; the tasks they need come along.
 */
export async function planAutomated(p: Project, ledger: Ledger | null, o: { only?: string[]; fresh?: boolean } = {}): Promise<TaskPlan[]> {
  const tasks = p.master.automated?.tasks ?? [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  let pick: Set<string> | null = null;
  if (o.only?.length) {
    const missing = o.only.filter((id) => !byId.has(id));
    if (missing.length) throw new Error(`no task ${missing.map((m) => `"${m}"`).join(", ")}`);
    pick = new Set<string>();
    const add = (id: string) => {
      if (pick!.has(id)) return;
      pick!.add(id);
      for (const n of byId.get(id)?.needs ?? []) add(n);
    };
    o.only.forEach(add);
  }
  const root = repoRoot(p);
  const always = p.master.changes.always;
  const fps = new Map<string, string>();
  const out: TaskPlan[] = [];
  if (ledger && !o.fresh) await ledger.load(tasks.filter((t) => !pick || pick.has(t.id)).map((t) => taskUnit(t.id)));
  for (const task of tasks) {
    const unit = taskUnit(task.id);
    let fp: { hash: string; files: number } | undefined;
    if (task.inputs && task.cache) {
      const upstream = (task.needs ?? []).map((n) => `${n}:${fps.get(n) ?? "uncached"}`);
      fp = fingerprint(root, [...task.inputs, ...always], task, upstream);
      fps.set(task.id, fp.hash);
    }
    if (pick && !pick.has(task.id)) continue;
    const cached = fp && ledger && !o.fresh ? await ledger.passed(unit, fp.hash) : undefined;
    out.push({ task, unit, ...(fp ? { fingerprint: fp.hash, files: fp.files } : {}), ...(cached ? { cached } : {}) });
  }
  return out;
}

export interface TaskResult extends StepResult {
  tests?: TaskTests;
}

/** Runs one task (its server, checks and command), with its evidence in `dir`. */
export async function runTask(ctx: RunContext, task: AutomatedTask, dir: string): Promise<TaskResult> {
  const root = repoRoot(ctx.project);
  const cwd = path.resolve(root, task.cwd ?? ".");
  if (!fs.existsSync(cwd)) return { status: "blocked", summary: `no folder ${path.relative(ctx.project.dir, cwd) || cwd}` };
  const started = Date.now();
  const resolveEnv = (e?: Record<string, string>) => Object.fromEntries(Object.entries(e ?? {}).map(([k, v]) => [k, resolveRef(v, ctx.vault).reveal()]));
  let env: Record<string, string | undefined>;
  try {
    env = {
      ...process.env,
      SOUNDCHECK_PROJECT: ctx.project.dir,
      SOUNDCHECK_RUN: ctx.run,
      SOUNDCHECK_OUT: ctx.outDir,
      SOUNDCHECK_PHASE: "automated",
      SOUNDCHECK_TASK: task.id,
      SOUNDCHECK_STEP_DIR: dir,
      ...resolveEnv(task.env),
    };
  } catch (e) {
    return { status: "blocked", summary: `env: ${(e as Error).message}` };
  }
  const evidence: string[] = [];
  let server: Proc | null = null;
  try {
    const parts: string[] = [];
    let failed = false;
    if (task.serve) {
      const s = task.serve;
      const ready = new URL(s.ready, s.url);
      if (await listening(ready)) return { status: "blocked", summary: `something already answers at ${ready.origin}: stop it, or serve on another port` };
      const serveLog = path.join(dir, "serve.log");
      evidence.push(serveLog);
      let serveEnv: Record<string, string>;
      try {
        serveEnv = resolveEnv(s.env);
      } catch (e) {
        return { status: "blocked", summary: `serve env: ${(e as Error).message}` };
      }
      server = start(s.run, cwd, { ...env, ...serveEnv, SOUNDCHECK_BASE_URL: s.url }, serveLog);
      const up = await waitReady(ready, toMs(s.within), server);
      if (!up.ok) return { status: "failed", summary: up.why, evidence };
      env.SOUNDCHECK_BASE_URL = s.url;
      parts.push(`served at ${s.url}`);
      if (task.checks?.length) {
        const origin = new URL(s.url).origin;
        const local: RunContext = { ...ctx, target: { key: "serve", url: s.url, hosts: [], origin } };
        const results = [];
        for (const c of task.checks) {
          const r = await runCheck({ ctx: local, since: started }, c);
          results.push({ check: describeCheck(c), ok: r.ok, saw: r.saw });
        }
        const file = path.join(dir, "checks.json");
        fs.writeFileSync(file, JSON.stringify(results, null, 2));
        evidence.push(file);
        const bad = results.filter((r) => !r.ok);
        if (bad.length) failed = true;
        parts.push(bad.length ? `${bad.length} of ${results.length} checks failed: ${bad[0].saw}` : `${results.length} checks passed`);
      }
    }
    let code = 0;
    let timedOut = false;
    let last = "";
    if (task.run) {
      const logFile = path.join(dir, "output.log");
      evidence.push(logFile);
      const p = start(task.run, cwd, env, logFile);
      const timer = setTimeout(() => {
        timedOut = true;
        p.stop();
      }, toMs(task.timeout));
      code = await p.exited;
      clearTimeout(timer);
      await p.flushed;
      last = p.tail().trim().split("\n").at(-1)?.trim() ?? "";
    }
    let tests: TaskResult["tests"];
    if (task.report) {
      const f = path.resolve(root, task.report.junit);
      if (fs.existsSync(f) && fs.statSync(f).mtimeMs >= started - 1000) {
        const r = readJunit(fs.readFileSync(f, "utf8"));
        tests = { total: r.tests, passed: r.tests - r.failed - r.skipped, failed: r.failed, skipped: r.skipped, failures: r.failures.map((x) => ({ ...x, message: redact(x.message) })) };
        evidence.push(f);
        if (r.failed) failed = true;
        parts.push(`${r.tests - r.failed - r.skipped} passed, ${r.failed} failed, ${r.skipped} skipped${r.failures[0] ? `; first: ${r.failures[0].name}: ${r.failures[0].message}` : ""}`);
      } else parts.push(`no fresh report at ${task.report.junit}`);
    }
    if (timedOut) return { status: "failed", summary: `timed out after ${task.timeout}`, evidence, ...(tests ? { tests } : {}) };
    const status = code === 3 && !failed ? "blocked" : code !== 0 || failed ? "failed" : "passed";
    if (task.run && !task.report) parts.push(last || `exit ${code}`);
    else if (task.run && code !== 0) parts.push(`exit ${code}`);
    return { status, summary: parts.join("; ") || `exit ${code}`, evidence, ...(tests ? { tests } : {}) };
  } finally {
    if (server) {
      server.stop();
      await Promise.race([server.exited, new Promise((ok) => setTimeout(ok, 5000))]);
    }
  }
}

export interface Proc {
  child: ChildProcess;
  exited: Promise<number>;
  flushed: Promise<void>;
  tail(): string;
  stop(): void;
}

/**
 * Process groups still running. They are their own groups, so a Ctrl-C at the terminal doesn't
 * reach them: stop them when Soundcheck is stopped, or an interrupted smoke test leaves the app
 * running.
 */
const live = new Set<Proc>();
let hooked = false;
function stopLiveOnExit() {
  if (hooked) return;
  hooked = true;
  process.on("exit", () => live.forEach((p) => p.stop()));
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(sig, () => {
      live.forEach((p) => p.stop());
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
}

/**
 * Starts `cmd` with sh in its own process group (so stopping it stops what it started), its
 * output redacted into `logFile` (and, redacted, to `onOutput` as it comes).
 */
export function start(cmd: string, cwd: string, env: Record<string, string | undefined>, logFile: string, onOutput?: (text: string) => void): Proc {
  const log = fs.createWriteStream(logFile);
  let tail = "";
  const child = spawn("sh", ["-c", cmd], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const out = (b: Buffer) => {
    const t = redact(b.toString());
    log.write(t);
    tail = (tail + t).slice(-2000);
    onOutput?.(t);
  };
  child.stdout!.on("data", out);
  child.stderr!.on("data", out);
  const exited = new Promise<number>((ok) => {
    child.on("error", () => ok(127));
    child.on("close", (c, sig) => ok(c ?? (sig ? 128 : 1)));
  });
  const flushed = exited.then(() => new Promise<void>((ok) => log.end(ok)));
  const proc: Proc = {
    child,
    exited,
    flushed,
    tail: () => tail,
    stop() {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
      }, 3000).unref();
    },
  };
  stopLiveOnExit();
  live.add(proc);
  void exited.then(() => live.delete(proc));
  return proc;
}

/** Whether anything at all answers HTTP there (a 404 too). */
async function listening(url: URL): Promise<boolean> {
  try {
    await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

/** Whether it answers 2xx or 3xx: the app is ready. */
async function answers(url: URL): Promise<boolean> {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    return r.status < 400;
  } catch {
    return false;
  }
}

async function waitReady(url: URL, within: number, server: Proc): Promise<{ ok: true } | { ok: false; why: string }> {
  const until = Date.now() + within;
  let exited: number | null = null;
  void server.exited.then((c) => (exited = c));
  while (Date.now() < until) {
    if (exited !== null) return { ok: false, why: `the app exited (code ${exited}) before ${url.href} answered; see serve.log` };
    if (await answers(url)) return { ok: true };
    await new Promise((ok) => setTimeout(ok, 500));
  }
  return { ok: false, why: `${url.href} didn't answer within ${Math.round(within / 1000)}s; see serve.log` };
}

