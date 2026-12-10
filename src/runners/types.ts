import type { Area, Journey, Severity } from "../contract.js";
import type { RunContext } from "../context.js";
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
}
