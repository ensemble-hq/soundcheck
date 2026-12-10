import type { Area, Journey, Severity } from "../contract.js";
import type { RunContext } from "../context.js";
import type { FailedTest } from "../junit.js";
import type { Progress, TestFailure } from "../results.js";
import type { Spend, TokenUse } from "../spend.js";
import type { ExpectationResult } from "./explore.js";

export interface StepContext {
  ctx: RunContext;
  area: Area;
  journey: Journey;
  index: number;
  account?: string;
  cases?: string[];
  severity?: Severity;
  /** Where this step's evidence goes. */
  dir: string;
  spend: Spend;
  log(line: string): void;
  /** Values from earlier steps this step was filled with (`<id>.<name>` → value). */
  inputs?: Record<string, string>;
  /** The files a change touched (--changed), from the repository root: a suite runs only what they reach. */
  changed?: string[];
  /** A running suite's test counts so far. */
  progress?(p: Progress): void;
}

/** A suite step's tests: counts (null where the output didn't say), failures, and how they were read and chosen. */
export interface SuiteTests {
  total: number | null;
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  /** At most 50, each message and trace capped; every failure is counted in `failed`. */
  failures: TestFailure[];
  /** Where the counts came from: the report, the log's own summary, or (nothing said) only the exit code. */
  from: "junit" | "tap" | "jest" | "log" | "exit-code";
  /** all: the whole suite; related: its `related` command, on the changed files; patterns: the changed test files. */
  mode: "all" | "related" | "patterns";
  /** For related and patterns: the files given to the command, from the repository root. */
  files?: string[];
}

/** `cached`: not run, because what it depends on is unchanged since it last passed. */
export type Status = "passed" | "failed" | "blocked" | "waiting" | "skipped" | "cached";

export interface StepResult {
  status: Status;
  summary: string;
  ms?: number;
  findings?: number;
  evidence?: string[];
  /** Values this step hands to later steps (its declared `outputs`). */
  outputs?: Record<string, string>;
  /** Model tokens the step used (its agent and its judge), by kind and by model. */
  tokens?: TokenUse;
  /** An explore step's expectations, each with its result and who decided it. */
  expectations?: ExpectationResult[];
  /** A suite step's tests, or an automated task's (from its JUnit report). */
  tests?: SuiteTests | TaskTests;
}

/** An automated task's tests, from its `report.junit`. */
export interface TaskTests {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  failures: FailedTest[];
}
