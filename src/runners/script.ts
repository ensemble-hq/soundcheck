/**
 * The script runner: a command from the project (load tests, drills, CLI checks), run with the
 * SOUNDCHECK_* environment. Step `env` values may be references (vault:, env:, keychain:), which
 * are resolved here so the command gets the value and the contract never holds it.
 * Output is redacted into output.log. Exit 0 passes; exit 3 means blocked (a script's way to say
 * something outside the app stopped it); anything else fails.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Precondition } from "../contract.js";
import { redact, resolveRef } from "../secrets.js";
import { readOutputs } from "../steps.js";
import { soundcheckEnv } from "./spec.js";
import type { StepContext, StepResult } from "./types.js";

export async function runScript(sc: StepContext, step: { script: Extract<Precondition, { script: unknown }>["script"] }): Promise<StepResult> {
  const s = step.script;
  const ms = Number(s.timeout.slice(0, -1)) * (s.timeout.endsWith("m") ? 60_000 : 1000);
  const extra = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, resolveRef(v, sc.ctx.vault).reveal()]));
  const env = { ...process.env, ...soundcheckEnv(sc), ...extra };
  const logFile = path.join(sc.dir, "output.log");
  const log = fs.createWriteStream(logFile);
  let tail = "";
  const { code, timedOut } = await new Promise<{ code: number; timedOut: boolean }>((resolve) => {
    const child = spawn("sh", ["-c", s.run], { cwd: sc.ctx.project.dir, env, stdio: [s.interactive ? "inherit" : "ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, ms);
    const out = (b: Buffer) => {
      const t = redact(b.toString());
      if (s.interactive) process.stdout.write(t);
      log.write(t);
      tail = (tail + t).slice(-400);
    };
    child.stdout.on("data", out);
    child.stderr.on("data", out);
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve({ code: c ?? 1, timedOut });
    });
  });
  log.end();
  const last = tail.trim().split("\n").at(-1) ?? "";
  if (timedOut) return { status: "failed", summary: `timed out after ${s.timeout}`, evidence: [logFile] };
  return { status: code === 0 ? "passed" : code === 3 ? "blocked" : "failed", summary: last || `exit ${code}`, evidence: [logFile], outputs: readOutputs(path.join(sc.dir, "outputs.env")) };
}
