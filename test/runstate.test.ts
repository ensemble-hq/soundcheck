// What an engine running Soundcheck sees: results.json kept current while the run goes on, events
// with a heartbeat, the run's status and exit code, attempts, and (with S3) the uploaded folder
// and a shared ledger. Everything runs locally; no model is called.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "../src/load.js";
import { run, runStatus, EXIT_CODES, type RunEvent } from "../src/run.js";
import { masterYaml, project, serve } from "./helpers.js";

const quiet = { log: () => {} };
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

function repo(tasks: string, extra = "") {
  return project(masterYaml("http://127.0.0.1:9", `${extra}automated:\n  tasks:\n${tasks}`), {});
}
function loaded(dir: string) {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}
const results = (outDir: string) => JSON.parse(fs.readFileSync(path.join(outDir, "results.json"), "utf8"));

test("results.json says running, and holds each result as it lands", async () => {
  // The second task reads results.json from inside the run.
  const dir = repo(
    `    - { id: first, run: "echo one" }\n` +
      `    - { id: second, run: "grep -q '\\"status\\": \\"running\\"' \\"$SOUNDCHECK_OUT/results.json\\" && grep -q '\\"journey\\": \\"first\\"' \\"$SOUNDCHECK_OUT/results.json\\"" }\n`,
  );
  const r = await run(loaded(dir), quiet);
  assert.deepEqual(
    r.records.map((x) => `${x.journey}:${x.status}`),
    ["first:passed", "second:passed"],
  );
  const res = results(r.ctx.outDir);
  assert.equal(res.status, "passed");
  assert.equal(res.exitCode, 0);
  assert.equal(res.attempt, 1);
  assert.ok(res.startedAt <= res.updatedAt && res.finishedAt);
  assert.match(fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8"), /\*\*passed\*\*/);
});

test("events: in order, with heartbeats naming the unit in progress", async () => {
  const dir = repo(`    - { id: quick, run: "true" }\n    - { id: slow, run: "sleep 0.4" }\n`);
  const events: RunEvent[] = [];
  const r = await run(loaded(dir), { ...quiet, onEvent: (e) => events.push(e), heartbeatMs: 50 });
  const kinds = events.filter((e) => e.type !== "heartbeat").map((e) => (e.type === "step-finished" ? `step:${e.record.journey}` : e.type === "unit-started" ? `unit:${e.unit}` : e.type));
  assert.deepEqual(kinds, ["run-started", "phase-started", "unit:automated:quick", "step-started", "step:quick", "unit-finished", "unit:automated:slow", "step-started", "step:slow", "unit-finished", "phase-finished", "run-finished"]);
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1), "seq counts every line, heartbeats too");
  const beats = events.filter((e): e is Extract<RunEvent, { type: "heartbeat" }> => e.type === "heartbeat");
  assert.ok(beats.length >= 3, `heartbeats: ${beats.length}`);
  assert.ok(beats.some((b) => b.unit === "automated:slow" && b.steps === 1));
  const end = events.at(-1) as Extract<RunEvent, { type: "run-finished" }>;
  assert.equal(end.status, "passed");
  assert.equal(end.results, path.join(r.ctx.outDir, "results.json"));
  // A listener that throws doesn't stop the run.
  const r2 = await run(loaded(dir), {
    ...quiet,
    onEvent: () => {
      throw new Error("listener broke");
    },
  });
  assert.equal(r2.status, "passed");
});

test("a run that breaks says so in results.json, and in its last event", async () => {
  const dir = repo(`    - { id: t, run: "true" }\n`);
  const p = loaded(dir);
  const events: RunEvent[] = [];
  let outDir = "";
  await assert.rejects(
    run(p, {
      log: () => {},
      onEvent: (e) => {
        events.push(e);
        if (e.type === "run-started") outDir = e.outDir;
        // Breaks the run from inside: the phase loop reads the tasks after this.
        if (e.type === "phase-started") Object.defineProperty(p.master, "automated", { get: () => { throw new Error("contract went away"); } });
      },
    }),
    /contract went away/,
  );
  const res = results(outDir);
  assert.equal(res.status, "error");
  assert.equal(res.exitCode, 2);
  assert.equal(res.error, "contract went away");
  assert.deepEqual(events.at(-1), { ...events.at(-1), type: "run-finished", status: "error", exitCode: 2 });
});

test("status: worst first, and an exit code for each", () => {
  const recs = (...s: string[]) => s.map((status) => ({ status }) as { status: "passed" });
  assert.equal(runStatus(recs("passed", "cached", "skipped")), "passed");
  assert.equal(runStatus(recs("passed", "waiting")), "waiting");
  assert.equal(runStatus(recs("passed", "waiting"), "model spend reached 80%"), "paused");
  assert.equal(runStatus(recs("blocked", "waiting"), "budget"), "blocked");
  assert.equal(runStatus(recs("blocked", "failed")), "failed");
  assert.deepEqual(EXIT_CODES, { passed: 0, failed: 1, blocked: 3, paused: 4, waiting: 5 });
});

test("the same run id again is the next attempt", async () => {
  const dir = repo(`    - { id: t, run: "true" }\n`);
  const p = loaded(dir);
  const id = `sc-retry-${process.pid}`;
  const a = await run(p, { ...quiet, run: id });
  const b = await run(p, { ...quiet, run: id });
  assert.equal(a.attempt, 1);
  assert.equal(b.attempt, 2);
  assert.equal(results(b.ctx.outDir).attempt, 2);
  assert.match(fs.readFileSync(path.join(b.ctx.outDir, "SUMMARY.md"), "utf8"), /attempt 2/);
});

test("soundcheck run: exit codes, and --events as JSON lines", async () => {
  const other = await serve({ "/": "taken" });
  const blocked = repo(`    - id: smoke\n      serve: { run: "sleep 30", url: "${other.base}" }\n      checks: [{ api: { url: / } }]\n`);
  try {
    await cliCases(blocked);
  } finally {
    await other.close();
  }
});

async function cliCases(blocked: string) {
  // Not spawnSync: the server holding the port lives in this process and must keep answering.
  const sh = (dir: string, ...args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((ok) => {
      const env = { ...process.env };
      delete env.SOUNDCHECK_LEDGER;
      const c = spawn(process.execPath, ["--import", "tsx", cli, "run", dir, ...args], { env });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("close", (status) => ok({ status, stdout, stderr }));
    });
  const passed = repo(`    - { id: ok, run: "true" }\n`);
  const events = path.join(passed, "events.ndjson");
  assert.equal((await sh(passed, "--events", events)).status, 0);
  const lines = fs.readFileSync(events, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "run-started");
  assert.deepEqual(lines.at(-1), { ...lines.at(-1), type: "run-finished", status: "passed", exitCode: 0 });

  assert.equal((await sh(repo(`    - { id: bad, run: "exit 1" }\n`))).status, 1);
  // A server already on the app's port: the task can't run, so it's blocked: 3.
  const b = await sh(blocked, "--json");
  assert.equal(b.status, 3, b.stderr);
  assert.equal(JSON.parse(b.stdout).status, "blocked");
  // A contract with problems: 2.
  const broken = project("version: 1\nname: x\n", {});
  assert.equal((await sh(broken)).status, 2);
  // --events - with --json: both want stdout.
  const both = await sh(passed, "--json", "--events", "-");
  assert.equal(both.status, 2);
  assert.match(both.stderr, /both want stdout/);
}

test("outputs and the ledger in S3: the folder is uploaded, and a second run is cached", { skip: process.env.SOUNDCHECK_TEST_S3 ? undefined : "SOUNDCHECK_TEST_S3 not set" }, async () => {
  const u = new URL(process.env.SOUNDCHECK_TEST_S3!);
  const bucket = u.pathname.slice(1);
  const place = `bucket: ${bucket}, endpoint: "${u.protocol}//${u.host}", accessKeyId: ${decodeURIComponent(u.username)}, secretAccessKey: ${decodeURIComponent(u.password)}`;
  const prefix = `runs-test-${Date.now().toString(36)}/`;
  const dir = repo(`    - { id: lint, run: "echo hi > \\"$SOUNDCHECK_STEP_DIR/out.txt\\"", inputs: ["*.yaml"] }\n`, `ledger: { kind: s3, ${place}, prefix: "${prefix}ledger/" }\noutputs: { kind: s3, ${place}, prefix: "${prefix}" }\n`);
  const p = loaded(dir);
  const first = await run(p, quiet);
  assert.equal(first.status, "passed");
  assert.equal(first.outputs, `s3://${bucket}/${prefix}${first.ctx.run}/`);
  assert.equal(results(first.ctx.outDir).outputs, first.outputs);

  const { S3Client, ListObjectsV2Command, GetObjectCommand } = await import("@aws-sdk/client-s3");
  const s3 = new S3Client({ region: "us-east-1", endpoint: `${u.protocol}//${u.host}`, forcePathStyle: true, credentials: { accessKeyId: decodeURIComponent(u.username), secretAccessKey: decodeURIComponent(u.password) } });
  const keys = ((await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}${first.ctx.run}/` }))).Contents ?? []).map((o) => o.Key!.slice(`${prefix}${first.ctx.run}/`.length));
  assert.ok(keys.includes("results.json") && keys.includes("SUMMARY.md") && keys.includes("automated/lint/out.txt"), keys.join(", "));
  const uploaded = JSON.parse(await (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}${first.ctx.run}/results.json` }))).Body!.transformToString());
  assert.equal(uploaded.status, "passed", "the uploaded results.json is the final one");
  s3.destroy();

  // Another checkout of the same project (another worker) finds the pass in the shared ledger.
  const elsewhere = repo(`    - { id: lint, run: "echo hi > \\"$SOUNDCHECK_STEP_DIR/out.txt\\"", inputs: ["*.yaml"] }\n`, `ledger: { kind: s3, ${place}, prefix: "${prefix}ledger/" }\noutputs: { kind: s3, ${place}, prefix: "${prefix}" }\n`);
  const second = await run(loaded(elsewhere), quiet);
  assert.deepEqual(second.records.map((r) => r.status), ["cached"]);
  assert.equal(second.records[0].cachedFrom, first.ctx.run);
});

test("an upload that fails leaves the run's result as it was", async () => {
  const dir = repo(`    - { id: t, run: "true" }\n`, `outputs: { kind: s3, bucket: nowhere, endpoint: "http://127.0.0.1:9", accessKeyId: a, secretAccessKey: b }\n`);
  const lines: string[] = [];
  const r = await run(loaded(dir), { log: (l) => lines.push(l) });
  assert.equal(r.status, "passed");
  assert.equal(r.outputs, undefined);
  const res = results(r.ctx.outDir);
  assert.equal(res.outputs, undefined);
  assert.ok(res.uploadError);
  assert.ok(lines.some((l) => l.startsWith("Couldn't upload the run folder")));
});
