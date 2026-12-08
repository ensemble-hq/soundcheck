/**
 * The api runner: one HTTP call the runner makes and checks (src/checks.ts), for what isn't on a
 * page: a record another system created, a webhook's effect, an API the app offers. With `within`
 * it polls until the check passes or the time is up. Passes or fails; never retries the call
 * beyond that polling, which only reads when the method is GET or HEAD.
 */
import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { describeCheck, runCheck } from "../checks.js";
import type { ApiStep } from "../contract.js";
import type { StepContext, StepResult } from "./types.js";

export async function runApi(sc: StepContext, step: z.infer<typeof ApiStep>): Promise<StepResult> {
  const { within, ...api } = step.api;
  const check = { api, within };
  const what = describeCheck(check);
  const r = await runCheck({ ctx: sc.ctx, account: sc.account, since: Date.now() }, check);
  const file = path.join(sc.dir, "check.json");
  fs.writeFileSync(file, JSON.stringify({ check: what, ok: r.ok, saw: r.saw, ms: r.ms }, null, 2));
  return {
    status: r.ok ? "passed" : "failed",
    summary: r.saw,
    evidence: [file],
    expectations: [{ expect: what, kind: "api", result: r.ok ? "met" : "unmet", evidence: r.saw, by: "runner" }],
  };
}
