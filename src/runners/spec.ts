/**
 * The spec runner: a Playwright test file from the project, run as the journey's account.
 * The spec imports `test` from "@ensemble-hq/soundcheck/test", which reads the run from the
 * SOUNDCHECK_* environment set here: its `page` starts signed in, held to the allowed hosts.
 * A generated config keeps traces off (a trace would record typed secrets) and writes a JSON
 * report into the step's folder.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SpecStep } from "../contract.js";
import type { z } from "zod";
import { redact } from "../secrets.js";
import { readOutputs } from "../steps.js";
import type { StepContext, StepResult } from "./types.js";

export function soundcheckEnv(sc: StepContext): Record<string, string> {
  const step = sc.journey.steps[sc.index];
  return {
    ...(step?.cases?.length ? { SOUNDCHECK_CASES: step.cases.join(",") } : {}),
    ...(step?.severity ? { SOUNDCHECK_SEVERITY: step.severity } : {}),
    SOUNDCHECK_PROJECT: sc.ctx.project.dir,
    SOUNDCHECK_TARGET: sc.ctx.target.key,
    SOUNDCHECK_RUN: sc.ctx.run,
    SOUNDCHECK_OUT: sc.ctx.outDir,
    SOUNDCHECK_STATE_DIR: sc.ctx.stateDir,
    SOUNDCHECK_AREA: sc.area.id,
    SOUNDCHECK_JOURNEY: sc.journey.id,
    SOUNDCHECK_STEP: String(sc.index),
    SOUNDCHECK_STEP_DIR: sc.dir,
    SOUNDCHECK_OUTPUTS: path.join(sc.dir, "outputs.env"),
    SOUNDCHECK_BASE_URL: sc.ctx.target.url,
    ...(sc.account ? { SOUNDCHECK_ACCOUNT: sc.account } : {}),
  };
}

export async function runSpec(sc: StepContext, step: z.infer<typeof SpecStep>): Promise<StepResult> {
  const file = path.resolve(sc.ctx.project.dir, step.spec);
  const report = path.join(sc.dir, "report.json");
  const config = path.join(sc.dir, "playwright.config.mjs");
  fs.writeFileSync(
    config,
    `export default ${JSON.stringify(
      {
        testDir: path.dirname(file),
        testMatch: path.basename(file),
        outputDir: path.join(sc.dir, "test-results"),
        timeout: 10 * 60_000,
        retries: sc.ctx.project.master.rules.retries,
        workers: 1,
        reporter: [["json", { outputFile: report }], ["line"]],
        use: { baseURL: sc.ctx.target.url, trace: "off", video: "off", screenshot: "only-on-failure" },
      },
      null,
      2,
    )};\n`,
  );
  const env = { ...process.env, ...soundcheckEnv(sc), ...Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, String(v)])) };
  const log = fs.createWriteStream(path.join(sc.dir, "output.log"));
  const code = await new Promise<number>((resolve) => {
    const child = spawn("npx", ["playwright", "test", "--config", config], { cwd: sc.ctx.project.dir, env, stdio: ["ignore", "pipe", "pipe"] });
    const out = (b: Buffer) => log.write(redact(b.toString()));
    child.stdout.on("data", out);
    child.stderr.on("data", out);
    child.on("close", (c) => resolve(c ?? 1));
  });
  log.end();
  const counts = readCounts(report);
  const summary = counts ? `${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped` : `playwright exited ${code}`;
  return { status: code === 0 ? "passed" : "failed", summary, outputs: readOutputs(path.join(sc.dir, "outputs.env")) };
}

function readCounts(report: string): { passed: number; failed: number; skipped: number } | null {
  try {
    const r = JSON.parse(fs.readFileSync(report, "utf8")) as { stats?: { expected: number; unexpected: number; flaky: number; skipped: number } };
    if (!r.stats) return null;
    return { passed: r.stats.expected + r.stats.flaky, failed: r.stats.unexpected, skipped: r.stats.skipped };
  } catch {
    return null;
  }
}
