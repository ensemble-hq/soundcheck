/**
 * The suite runner: one of the project's own test suites, as a step. It runs the suite's command
 * with sh in its folder (`cwd`, from the repository root), and reads what it did:
 *
 * - from the report the command writes (`report: { junit | tap | jest }`), when it is there and
 *   newer than the run; else from the log's own summary (vitest, jest, pytest, go test, cargo,
 *   mocha, node:test), or the log itself when it is TAP; else only the exit code says.
 *   src/results.ts reads them.
 * - passed, failed and skipped counts (null where the output didn't say), and each failure's name,
 *   message and trace (at most 50 kept; every one counted).
 * - while it runs, its counts so far (`sc.progress`), where the runner says each test as it goes
 *   (TAP, pytest's progress).
 *
 * The status: a report or summary with a failure fails the step, whatever the exit code. Else exit
 * 0 passes (or is `skipped` when it says no test ran), 126 and 127 (the command isn't there) and 3
 * are blocked, anything else fails. Running past `timeout` fails.
 *
 * With --changed (`sc.changed`), only what the change touches runs: the `related` command with the
 * changed files as {files}; else, with `patterns`, the changed files that are test files, given
 * to `run`; else the whole suite. A change to a `changes.always` file runs the whole suite. Files
 * are given relative to the suite's folder, each quoted for the shell.
 */
import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { z } from "zod";
import type { SuiteStep } from "../contract.js";
import { parseJestJson, parseJunit, parseLog, parseProgress, parseTap, reportKindOf, runnerOf, stripAnsi, totalOf, type ParsedResults, type Progress } from "../results.js";
import { redact, resolveRef } from "../secrets.js";
import { repoRoot, start, toMs } from "./automated.js";
import { soundcheckEnv } from "./spec.js";
import type { StepContext, StepResult, SuiteTests } from "./types.js";

type Suite = z.infer<typeof SuiteStep>["suite"];

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const OUT_OF_MEMORY = /JavaScript heap out of memory|Cannot allocate memory|\bENOMEM\b|\bMemoryError\b|out of memory/i;
/** How much of a running suite's output is kept for its progress; past it, progress stops moving. */
const PROGRESS_BYTES = 4 << 20;
/** How much of the end of the log is read for its summary. */
const LOG_TAIL_BYTES = 1 << 20;

/** What a suite runs: the whole of it, or only what the change touches (or nothing, with why). */
export function suiteCommand(s: Suite, o: { root: string; cwd: string; changed?: string[]; always?: string[] }): { command: string; mode: SuiteTests["mode"]; files?: string[] } | { skip: string } {
  const whole = { command: s.run.replace(/\{files\}/g, "").trim(), mode: "all" as const };
  if (!o.changed) return whole;
  const isAlways = o.always?.length ? picomatch(o.always, { dot: true }) : null;
  if (isAlways && o.changed.some((f) => isAlways(f))) return whole;
  const exists = o.changed.filter((f) => fs.existsSync(path.resolve(o.root, f)));
  const args = (files: string[]) => files.map((f) => quote(path.relative(o.cwd, path.resolve(o.root, f)) || ".")).join(" ");
  if (s.related) {
    if (!exists.length) return { skip: "the change touches no files that are still there" };
    return { command: s.related.replace(/\{files\}/g, args(exists)), mode: "related", files: exists };
  }
  if (s.patterns?.length) {
    const include = s.patterns.filter((g) => !g.startsWith("!"));
    const isTest = picomatch(include, { dot: true, ignore: s.patterns.filter((g) => g.startsWith("!")).map((g) => g.slice(1)) });
    const tests = exists.filter((f) => isTest(f));
    if (!tests.length) return { skip: "the change touches none of this suite's test files" };
    return { command: s.run.includes("{files}") ? s.run.replace(/\{files\}/g, args(tests)) : `${s.run} ${args(tests)}`, mode: "patterns", files: tests };
  }
  return whole;
}

/** The report's results, when it is there, newer than `since`, and reads as its kind. */
function readReport(file: string, kind: "junit" | "tap" | "jest", since: number): ParsedResults | null {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).mtimeMs < since - 1000) return null;
    const text = fs.readFileSync(file, "utf8");
    return kind === "junit" ? parseJunit(text) : kind === "tap" ? parseTap(text) : parseJestJson(text);
  } catch {
    return null;
  }
}

function logTail(file: string): string {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    try {
      const n = Math.min(size, LOG_TAIL_BYTES);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

const same = (a: Progress | null, b: Progress) => !!a && a.passed === b.passed && a.failed === b.failed && a.skipped === b.skipped && a.total === b.total;

export async function runSuite(sc: StepContext, step: Pick<z.infer<typeof SuiteStep>, "suite">): Promise<StepResult & { tests?: SuiteTests }> {
  const s = step.suite;
  const root = repoRoot(sc.ctx.project);
  const cwd = path.resolve(root, s.cwd ?? ".");
  if (!fs.existsSync(cwd)) return { status: "blocked", summary: `no folder ${s.cwd} in the repository` };
  const pick = suiteCommand(s, { root, cwd, changed: sc.changed, always: sc.ctx.project.master.changes.always });
  if ("skip" in pick) return { status: "skipped", summary: pick.skip, tests: { total: 0, passed: 0, failed: 0, skipped: 0, failures: [], from: "exit-code", mode: s.related ? "related" : "patterns", files: [] } };
  let extra: Record<string, string>;
  try {
    extra = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, resolveRef(v, sc.ctx.vault).reveal()]));
  } catch (e) {
    return { status: "blocked", summary: `env: ${(e as Error).message}` };
  }
  const env: Record<string, string | undefined> = { ...process.env, ...soundcheckEnv(sc), ...extra };
  // Set when Soundcheck itself runs under node --test: a suite's own node --test would report to it, not to its output.
  if (!s.env?.NODE_TEST_CONTEXT) delete env.NODE_TEST_CONTEXT;
  const logFile = path.join(sc.dir, "output.log");
  fs.writeFileSync(path.join(sc.dir, "command.txt"), redact(pick.command) + "\n");
  const evidence = [logFile];
  const started = Date.now();

  // Progress: the counts so far, from the complete lines of output, at most every 250 ms.
  let seen = "";
  let last: Progress | null = null;
  let timer: NodeJS.Timeout | null = null;
  const report = (p: Progress) => {
    if (p.passed == null && p.failed == null && p.skipped == null && p.total == null) return;
    if (same(last, p)) return;
    last = p;
    try {
      sc.progress?.(p);
    } catch {}
  };
  const check = () => {
    timer = null;
    const upTo = seen.lastIndexOf("\n");
    if (upTo >= 0) report(parseProgress(seen.slice(0, upTo + 1)));
  };
  const onOutput = (t: string) => {
    if (!sc.progress || seen.length > PROGRESS_BYTES) return;
    seen += t;
    timer ??= setTimeout(check, 250);
  };

  const p = start(pick.command, cwd, env, logFile, onOutput);
  let timedOut = false;
  const limit = setTimeout(() => {
    timedOut = true;
    p.stop();
  }, toMs(s.timeout));
  const code = await p.exited;
  clearTimeout(limit);
  await p.flushed;
  if (timer) {
    clearTimeout(timer);
    check();
  }

  const log = logTail(logFile);
  const runner = runnerOf(pick.command);
  let parsed: ParsedResults | null = null;
  let from: SuiteTests["from"] = "exit-code";
  if (s.report) {
    const [kind, rel] = Object.entries(s.report)[0] as ["junit" | "tap" | "jest", string];
    const file = path.resolve(root, rel);
    parsed = readReport(file, kind, started);
    if (parsed) {
      from = kind;
      evidence.push(file);
    }
  }
  if (!parsed) {
    parsed = parseLog(log, runner);
    if (parsed) from = "log";
  }
  if (!parsed && reportKindOf(stripAnsi(log)) === "tap") {
    // TAP on stdout with no summary of its own (tape, prove, a custom harness).
    parsed = parseTap(log);
    if (parsed) from = "tap";
  }
  const r = parsed ?? { passed: null, failed: null, skipped: null, failures: [] };
  const tests: SuiteTests = {
    total: totalOf(r),
    passed: r.passed,
    failed: r.failed,
    skipped: r.skipped,
    failures: r.failures.map((f) => ({ name: redact(f.name), message: redact(f.message), trace: redact(f.trace) })),
    from,
    mode: pick.mode,
    ...(pick.files ? { files: pick.files } : {}),
  };
  if (from !== "exit-code") report({ passed: r.passed, failed: r.failed, skipped: r.skipped, total: tests.total });

  const counts = from === "exit-code" ? "" : [r.passed != null && `${r.passed} passed`, r.failed != null && `${r.failed} failed`, r.skipped != null && `${r.skipped} skipped`].filter(Boolean).join(", ");
  const first = tests.failures[0] ? `; first: ${tests.failures[0].name}${tests.failures[0].message ? `: ${tests.failures[0].message.split("\n")[0]}` : ""}` : "";
  const scope = pick.mode === "related" ? ` (related to ${pick.files!.length} changed file${pick.files!.length === 1 ? "" : "s"})` : pick.mode === "patterns" ? ` (${pick.files!.length} changed test file${pick.files!.length === 1 ? "" : "s"})` : "";
  const lastLine = p.tail().trim().split("\n").at(-1)?.trim() ?? "";
  const said = (counts ? `${counts}${first}` : lastLine || `exit ${code}`) + scope;
  const done = (status: StepResult["status"], summary: string): StepResult & { tests: SuiteTests } => ({ status, summary: summary.slice(0, 500), evidence, tests });

  if (timedOut) return done("failed", `timed out after ${s.timeout}${counts ? `; so far ${counts}` : ""}`);
  if (r.failed) return done("failed", said);
  if (code === 0) return from !== "exit-code" && (r.passed ?? 0) + (r.failed ?? 0) === 0 ? done("skipped", `no tests ran${scope}`) : done("passed", said);
  if (code === 126 || code === 127) return done("blocked", `the command couldn't run (exit ${code}): ${lastLine || pick.command.split(" ")[0]}`);
  if (code === 3) return done("blocked", said);
  if (runner === "pytest" && code === 5) return done("skipped", `no tests ran${scope}`);
  if ((code === 137 || code === 128) && !r.failures.length) return done("failed", `killed (exit ${code}), likely out of memory${scope}`);
  if (!r.failures.length && OUT_OF_MEMORY.test(log.slice(-8_000))) return done("failed", `out of memory (exit ${code})${scope}`);
  return done("failed", counts ? said : `exit ${code}${lastLine ? `: ${lastLine}` : ""}${scope}`);
}
