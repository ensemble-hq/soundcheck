import type { Area, Journey } from "../contract.js";
import type { RunContext } from "../context.js";
import type { Spend } from "../spend.js";
import type { ExpectationResult } from "./explore.js";

export interface StepContext {
  ctx: RunContext;
  area: Area;
  journey: Journey;
  index: number;
  account?: string;
  /** Where this step's evidence goes. */
  dir: string;
  spend: Spend;
  log(line: string): void;
}

export type Status = "passed" | "failed" | "blocked" | "waiting" | "skipped";

export interface StepResult {
  status: Status;
  summary: string;
  ms?: number;
  findings?: number;
  evidence?: string[];
  /** An explore step's expectations, each with its result and who decided it. */
  expectations?: ExpectationResult[];
}
