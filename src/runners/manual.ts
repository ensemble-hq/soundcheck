/**
 * The manual runner: a checklist for a person. In a terminal run with `--ask`, it asks item by
 * item and files a finding for each "no". Otherwise it writes the checklist to MANUAL.md in the
 * run folder and the step waits for a person.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import type { z } from "zod";
import type { ManualStep } from "../contract.js";
import { fileFinding, maxSeverity } from "../findings.js";
import type { StepContext, StepResult } from "./types.js";

export async function runManual(sc: StepContext, step: z.infer<typeof ManualStep>, ask: boolean): Promise<StepResult> {
  const m = step.manual;
  const head = `## ${sc.area.title} / ${sc.journey.title ?? sc.journey.id}, step ${sc.index + 1} (for ${m.who})`;
  if (!ask || !process.stdin.isTTY) {
    fs.appendFileSync(path.join(sc.ctx.outDir, "MANUAL.md"), `${head}\n\n${m.checklist.map((c) => `- [ ] ${c}`).join("\n")}\n\n`);
    return { status: "waiting", summary: `${m.checklist.length} checks for ${m.who}, in MANUAL.md` };
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let failed = 0;
  try {
    console.log(`\n${head}`);
    for (const c of m.checklist) {
      const a = (await rl.question(`  ${c}\n    ok? [y/n/s=skip] `)).trim().toLowerCase();
      if (a.startsWith("n")) {
        const what = (await rl.question("    what happened? ")).trim();
        await fileFinding(sc.ctx, {
          title: c,
          severity: maxSeverity("major", sc.severity),
          ...(sc.cases?.length ? { cases: sc.cases } : {}),
          what: what || "Failed a manual check.",
          area: sc.area.id,
          journey: sc.journey.id,
          step: sc.index,
          by: m.who,
        });
        failed++;
      }
    }
  } finally {
    rl.close();
  }
  return { status: failed ? "failed" : "passed", summary: `${m.checklist.length - failed} of ${m.checklist.length} checks passed`, findings: failed };
}
