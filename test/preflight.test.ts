// Preflight: before a run spends anything, the target answers, the model keys can be read, a
// browser starts, and saved sessions still work (renewed, or the account's journeys blocked).
import assert from "node:assert/strict";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { preflightOnly, run, type RunEvent } from "../src/run.js";
import { call, masterYaml, project, scripted, serve } from "./helpers.js";

after(() => useModel(null));

const quiet = { log: () => {} };
const passes = () => [call("finish", { outcome: "passed", summary: "Looked.", expectations: [{ n: 1, result: "met", evidence: "Home" }] })];
const area = (as?: string) =>
  `id: app\ntitle: App\njourneys:\n  - id: browse\n${as ? `    as: ${as}\n` : ""}    steps:\n      - explore: { goal: Look around, expect: [The home page shows] }\n  - id: script\n    steps:\n      - script: { run: "echo ok" }\n`;
const loaded = (dir: string) => {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
};
const resultsOf = (outDir: string) => JSON.parse(fs.readFileSync(path.join(outDir, "results.json"), "utf8"));

test("preflight: a target that is down blocks its browser journeys before anything is spent; scripts still run", async () => {
  const m = scripted([passes]);
  useModel(m.factory);
  const dir = project(masterYaml("http://127.0.0.1:9"), { app: area() });
  const events: RunEvent[] = [];
  const r = await run(loaded(dir), { ...quiet, onEvent: (e) => events.push(e) });
  assert.deepEqual(r.records.map((x) => `${x.journey}:${x.status}`), ["browse:blocked", "script:passed"]);
  assert.match(r.records[0].summary, /^preflight: target "local" is down: http:\/\/127\.0\.0\.1:9 can't be reached/);
  assert.equal(m.seen.system.length, 0, "no model conversation was started");
  assert.equal(r.status, "blocked");
  const res = resultsOf(r.ctx.outDir);
  assert.deepEqual(res.preflight.checks.map((c: { id: string; status: string }) => `${c.id}:${c.status}`), ["target:local:failed", "model:explorer:ok", "browser:ok"]);
  const ev = events.find((e) => e.type === "preflight");
  assert.ok(ev && ev.type === "preflight" && ev.checks.length === 3);
  assert.match(fs.readFileSync(path.join(r.ctx.outDir, "SUMMARY.md"), "utf8"), /Preflight: 2 of 3 checks passed\.\n- ✗ target:local: /);

  // With --only script, nothing opens a browser or calls a model: nothing to check.
  assert.equal(await preflightOnly(loaded(dir), { ...quiet, kinds: ["script"] }), null);

  // The same, on its own (soundcheck preflight); and nothing when the contract turns it off.
  const only = await preflightOnly(loaded(dir), quiet);
  assert.ok(only?.checks.some((c) => c.id === "target:local" && c.status === "failed"));
  const off = project(masterYaml("http://127.0.0.1:9", "preflight: false\n"), { app: area() });
  assert.equal(await preflightOnly(loaded(off), quiet), null);
  assert.equal(resultsOf((await run(loaded(off), { ...quiet, phases: ["e2e"], units: ["e2e:app/script"] })).ctx.outDir).preflight, undefined);
});

test("preflight: a model key that can't be read blocks the steps that use it, and says which", async () => {
  useModel(null);
  const srv = await serve({ "/": "<!doctype html><title>Home</title><h1>Home</h1>" });
  try {
    delete process.env.SC_PREFLIGHT_NO_SUCH_KEY;
    const master = masterYaml(srv.base).replace("pricePerMTok:", 'apiKey: "env:SC_PREFLIGHT_NO_SUCH_KEY", pricePerMTok:');
    const r = await run(loaded(project(master, { app: area() })), quiet);
    assert.deepEqual(r.records.map((x) => `${x.journey}:${x.status}`), ["browse:blocked", "script:passed"]);
    assert.match(r.records[0].summary, /^preflight: model "explorer": .*SC_PREFLIGHT_NO_SUCH_KEY/);
    assert.equal(r.records[0].tokens, undefined);
    const checks = resultsOf(r.ctx.outDir).preflight.checks;
    assert.ok(checks.some((c: { id: string; status: string; summary: string }) => c.id === "target:local" && c.status === "ok" && / answered 200$/.test(c.summary)));
  } finally {
    await srv.close();
  }
});

test("preflight: sessions are signed in again when they stop working (renew), or block the account's journeys (check)", async () => {
  useModel(scripted([passes]).factory);
  const valid = new Set<string>();
  const signedIn = (req: http.IncomingMessage) => valid.has(/sid=(\w+)/.exec(req.headers.cookie ?? "")?.[1] ?? "");
  let signIns = 0;
  const srv = await serve({
    "/login": (req, res, body) => {
      if (req.method === "POST" && new URLSearchParams(body).get("password") === "pw-123") {
        const sid = `s${++signIns}x${Math.random().toString(36).slice(2, 8)}`;
        valid.add(sid);
        return res.writeHead(302, { location: "/", "set-cookie": `sid=${sid}; Path=/; HttpOnly` }).end();
      }
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Sign in</title><form method=post action=/login><input type=email name=email><input type=password name=password><button type=submit>Sign in</button></form>`);
    },
    "/": (req, res) => (signedIn(req) ? res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Home</title><h1>Home</h1>") : res.writeHead(302, { location: "/login" }).end()),
  });
  process.env.SCP_APP_ALICE_PASSWORD = "pw-123";
  try {
    const master = (extra = "") =>
      masterYaml(srv.base, `vault: { kind: env, prefix: SCP }\naccounts:\n  alice: { email: alice@example.test }\n${extra}`).replace("signIn: { kind: none }", "signIn: { kind: password-form }");
    const dir = project(master(), { app: area("alice") });
    const session = (r: Awaited<ReturnType<typeof run>>) => resultsOf(r.ctx.outDir).preflight.checks.find((c: { id: string }) => c.id === "session:alice");

    // No saved session yet: signed in, saved, and the journey runs.
    const first = await run(loaded(dir), quiet);
    assert.equal(session(first).status, "renewed");
    assert.match(session(first).summary, /no saved session; signed in again and saved/);
    assert.equal(first.records[0].status, "passed", first.records[0].summary);
    assert.equal(signIns, 1);
    const state = path.join(process.env.SOUNDCHECK_STATE_DIR!, "accounts", "alice.json");
    assert.equal(fs.statSync(state).mode & 0o777, 0o600);

    // It still works: nothing to do.
    const second = await run(loaded(dir), quiet);
    assert.equal(session(second).status, "ok");
    assert.equal(signIns, 1);

    // The app signs everyone out: renewed from the saved state.
    valid.clear();
    const renewed = await run(loaded(dir), quiet);
    assert.equal(session(renewed).status, "renewed");
    assert.match(session(renewed).summary, /^the saved session is signed out; signed in again and saved$/);
    assert.equal(renewed.records[0].status, "passed");
    assert.equal(signIns, 2);

    // Signed out again. With `sessions: check`, alice's journey is blocked, saying how to fix it.
    valid.clear();
    fs.writeFileSync(path.join(dir, "soundcheck.yaml"), master("preflight: { sessions: check }\n"));
    const third = await run(loaded(dir), quiet);
    assert.equal(session(third).status, "failed");
    assert.deepEqual(third.records.map((x) => `${x.journey}:${x.status}`), ["browse:blocked", "script:passed"]);
    assert.match(third.records[0].summary, /^preflight: alice: the saved session is signed out: soundcheck setup alice$/);
    assert.equal(signIns, 2);
  } finally {
    delete process.env.SCP_APP_ALICE_PASSWORD;
    await srv.close();
  }
});
