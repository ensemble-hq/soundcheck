// Typed expectations and the api step (issue #3): checks the runner makes itself, with `within`
// for "eventually". Every call goes to a local server.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { jsonPath, runCheck } from "../src/checks.js";
import { makeContext } from "../src/context.js";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run } from "../src/run.js";
import { call, masterYaml, project, refOf, scripted, serve } from "./helpers.js";

test("jsonPath", () => {
  const doc = { items: [{ state: "ready", "odd key": 1 }, { state: "new" }], n: null, s: "abc" };
  assert.deepEqual(jsonPath(doc, "$.items[0].state"), { found: true, value: "ready" });
  assert.deepEqual(jsonPath(doc, "$.items[-1].state"), { found: true, value: "new" });
  assert.deepEqual(jsonPath(doc, "$.items.length"), { found: true, value: 2 });
  assert.deepEqual(jsonPath(doc, `$.items[0]["odd key"]`), { found: true, value: 1 });
  assert.deepEqual(jsonPath(doc, "$.s.length"), { found: true, value: 3 });
  assert.deepEqual(jsonPath(doc, "$.n"), { found: true, value: null });
  assert.deepEqual(jsonPath(doc, "$.items[5]"), { found: false });
  assert.deepEqual(jsonPath(doc, "$.missing.deeper"), { found: false });
  assert.deepEqual(jsonPath(doc, "$"), { found: true, value: doc });
  assert.throws(() => jsonPath(doc, "items"), /starts with \$/);
  assert.throws(() => jsonPath(doc, "$..x"), /can't read/);
});

let srv: Awaited<ReturnType<typeof serve>>;
let polls = 0;
const seenAuth: string[] = [];
before(async () => {
  srv = await serve({
    "/api/doc": (req, res) => {
      seenAuth.push(String(req.headers.authorization ?? req.headers["x-key"] ?? ""));
      if (req.headers.authorization !== "Bearer tok-123" && req.headers["x-key"] !== "tok-123") return res.writeHead(401).end("{}");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "d1", title: "sc-run-doc", items: [{ state: "ready" }] }));
    },
    "/api/slow": (_q, res) => {
      polls++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state: polls >= 3 ? "ready" : "pending" }));
    },
    "/api/echo": (req, res, body) => res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, got: JSON.parse(body || "null") })),
    "/api/moved": (_q, res) => res.writeHead(302, { location: "http://evil.example/steal" }).end(),
    "/": `<!doctype html><title>Docs</title><h1>Docs</h1><button onclick="setTimeout(()=>{document.body.insertAdjacentHTML('beforeend','<p>Published</p>');history.pushState({}, '', '/docs/d1')}, 1200)">Publish</button>`,
    "/inbox/messages": (req, res) => {
      if (req.headers.authorization !== "Bearer inbox-tok") return res.writeHead(401).end("{}");
      const to = new URL(req.url!, "http://x").searchParams.get("to");
      const messages = to === "owner@inbox.test" ? [{ key: "m1", to, from: "app@example.test", subject: "You're invited to sc-run-doc", receivedAt: Date.now() }] : [];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages }));
    },
    "/inbox/messages/m1": (_q, res) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ key: "m1", to: "owner@inbox.test", from: "app@example.test", subject: "You're invited to sc-run-doc", receivedAt: Date.now(), text: "Open the document: accept the invite.", html: "", links: [] })),
  });
  process.env.SC_API_TOKEN = "tok-123";
  process.env.SC_INBOX_TOKEN = "inbox-tok";
});
after(async () => {
  useModel(null);
  await srv.close();
});

const ctxFor = (extra = "", areas: Record<string, string> = { a: "id: a\ntitle: A\njourneys:\n  - id: j\n    steps:\n      - script: { run: \"true\" }\n" }) => {
  const { project: p, problems } = load(project(masterYaml(srv.base, extra), areas));
  assert.deepEqual(problems, []);
  return makeContext(p!);
};

test("api: a token from a reference, the status and JSON values", async () => {
  const ctx = ctxFor();
  const env = { ctx, since: Date.now() };
  const ok = await runCheck(env, { api: { url: "/api/doc", method: "GET", token: "env:SC_API_TOKEN", json: { "$.items[0].state": "ready", "$.title": { matches: "^sc-" }, "$.id": { exists: true }, "$.gone": { exists: false } } } });
  assert.ok(ok.ok, ok.saw);
  assert.match(ok.saw, /GET \/api\/doc answered 200; \$\.items\[0\]\.state is "ready"/);
  assert.ok(!ok.saw.includes("tok-123"));
  const raw = await runCheck(env, { api: { url: "/api/doc", method: "GET", token: "env:SC_API_TOKEN", tokenHeader: "X-Key" } });
  assert.ok(raw.ok, raw.saw);
  assert.equal(seenAuth.at(-1), "tok-123");
  const bad = await runCheck(env, { api: { url: "/api/doc", method: "GET", token: "env:SC_API_TOKEN", json: { "$.items[0].state": "done", "$.items.length": 1 } } });
  assert.equal(bad.ok, false);
  assert.match(bad.saw, /\$\.items\[0\]\.state is "ready" \(wanted "done"\); \$\.items\.length is 1$/);
  const unauth = await runCheck(env, { api: { url: "/api/doc", method: "GET" } });
  assert.equal(unauth.ok, false);
  assert.match(unauth.saw, /answered 401, not 2xx/);
  assert.ok((await runCheck(env, { api: { url: "/api/doc", method: "GET", status: [401, 403] } })).ok);
  const post = await runCheck(env, { api: { url: "/api/echo", method: "POST", body: { name: "x" }, status: 201, json: { "$.got.name": "x", "$.method": "POST" } } });
  assert.ok(post.ok, post.saw);
});

test("api: held to the allowed hosts, and redirects are not followed", async () => {
  const ctx = ctxFor();
  const env = { ctx, since: Date.now() };
  const off = await runCheck(env, { api: { url: "http://evil.example/api", method: "GET", token: "env:SC_API_TOKEN" } });
  assert.equal(off.ok, false);
  assert.match(off.saw, /evil\.example is not an allowed host/);
  const moved = await runCheck(env, { api: { url: "/api/moved", method: "GET", token: "env:SC_API_TOKEN" } });
  assert.equal(moved.ok, false);
  assert.match(moved.saw, /answered 302, not 2xx/);
});

test("api: within polls a GET until it's true, and is refused for a POST", async () => {
  const ctx = ctxFor();
  const env = { ctx, since: Date.now() };
  polls = 0;
  const r = await runCheck(env, { api: { url: "/api/slow", method: "GET", json: { "$.state": "ready" } }, within: "10s" });
  assert.ok(r.ok, r.saw);
  assert.equal(polls, 3);
  polls = 0;
  const once = await runCheck(env, { api: { url: "/api/slow", method: "GET", json: { "$.state": "ready" } } });
  assert.equal(once.ok, false);
  assert.equal(polls, 1);
  const post = await runCheck(env, { api: { url: "/api/echo", method: "POST" }, within: "5s" });
  assert.equal(post.ok, false);
  assert.match(post.saw, /only for GET or HEAD/);
});

test("email: through the inbox, by subject and text", async () => {
  const ctx = ctxFor(`inbox: { kind: cloudflare-worker, domain: inbox.test, url: "${srv.base}/inbox", token: env:SC_INBOX_TOKEN }\naccounts:\n  owner: {}\n  viewer: {}\n`);
  const env = { ctx, account: "owner", since: Date.now() };
  const hit = await runCheck(env, { email: { subject: "invited", body: "accept the invite" } });
  assert.ok(hit.ok, hit.saw);
  assert.match(hit.saw, /email to owner@inbox\.test: "You're invited to sc-run-doc", its text matches/);
  const wrongBody = await runCheck(env, { email: { subject: "invited", body: "declined" } });
  assert.equal(wrongBody.ok, false);
  const nobody = await runCheck(env, { email: { to: "viewer" } });
  assert.equal(nobody.ok, false);
  assert.match(nobody.saw, /no email to viewer@inbox\.test/);
});

test("the contract: typed checks are validated, and refused where they can't work", () => {
  const area = `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:\n      - explore:\n          goal: g\n          expect:\n            - Prose\n            - { text: Saved, within: 10s }\n            - { email: { to: nobody, subject: "(" } }\n            - { url: "[" }\n      - api: { url: /api/x, method: POST, within: 5s }\n      - api: { url: /api/x, json: { "$.a": { matches: "ok" } } }\n`;
  const { problems } = load(project(masterYaml("http://127.0.0.1:1"), { a: area }));
  const text = problems.map((p) => `${p.where}: ${p.message}`).join("\n");
  assert.match(text, /expect\.2: an email check reads the inbox/);
  assert.match(text, /expect\.2: no account "nobody"/);
  assert.match(text, /expect\.2: subject "\(" is not a valid regular expression/);
  assert.match(text, /expect\.3: url "\[" is not a valid regular expression/);
  assert.match(text, /steps\.1\.api: within repeats the call, so it is only for GET or HEAD, not POST/);
  assert.ok(!/steps\.2/.test(text), text);
  const bad = load(project(masterYaml("http://127.0.0.1:1"), { a: `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:\n      - explore: { goal: g, expect: [{ text: x, colour: red }] }\n` }));
  assert.ok(bad.problems.length > 0);
});

test("api steps in a run: pass, fail, and record the check", async () => {
  const area = `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:\n      - api: { url: /api/doc, token: env:SC_API_TOKEN, json: { "$.id": d1 } }\n      - api: { url: /api/doc, token: env:SC_API_TOKEN, json: { "$.id": d2 } }\n      - script: { run: "true" }\n`;
  const { project: p } = load(project(masterYaml(srv.base), { a: area }));
  const r = await run(p!, { log: () => {} });
  assert.deepEqual(r.records.map((x) => `${x.kind}:${x.status}`), ["api:passed", "api:failed", "script:skipped"]);
  assert.match(r.records[1].summary, /\$\.id is "d1" \(wanted "d2"\)/);
  assert.deepEqual(r.records[0].expectations?.map((x) => `${x.kind} ${x.result} by ${x.by}`), ["api met by runner"]);
  assert.ok(fs.existsSync(path.join(r.ctx.outDir, "a", "j", "step-1-api", "check.json")));
});

const exploreArea = (expect: string) => `id: a\ntitle: A\njourneys:\n  - id: j\n    steps:\n      - explore:\n          goal: Publish the doc\n          expect:\n${expect}`;
const publishThenFinish = (outcome = "passed") =>
  scripted([
    () => [call("read_page")],
    (r) => [call("click", { ref: refOf(r, /button "Publish"/) })],
    () => [call("finish", { outcome, summary: "Clicked Publish.", expectations: [{ n: 1, result: "met", evidence: "clicked" }] })],
  ]);

test("explore: typed checks are made by the runner after finish, and the agent's word doesn't override them", async () => {
  const m = publishThenFinish();
  useModel(m.factory);
  const yaml = exploreArea(`            - The doc is published\n            - { text: Published, within: 5s }\n            - { url: "/docs/\\\\w+$", within: 5s }\n            - { role: button, name: Publish }\n            - { api: { url: /api/doc, token: env:SC_API_TOKEN, json: { "$.items[0].state": ready } } }\n            - { text: Archived }\n`);
  const { project: p, problems } = load(project(masterYaml(srv.base), { a: yaml }));
  assert.deepEqual(problems, []);
  const r = await run(p!, { log: () => {} });
  const rec = r.records[0];
  assert.equal(rec.status, "failed");
  assert.match(rec.summary, /Not met: "the page shows "Archived""/);
  assert.deepEqual(rec.expectations?.map((x) => `${x.kind} ${x.result} by ${x.by}`), [
    "prose met by fake/model",
    "text met by runner",
    "url met by runner",
    "role met by runner",
    "api met by runner",
    "text unmet by runner",
  ]);
  // The agent is told about the typed checks, and asked to report only the prose one.
  assert.match(m.seen.system[0], /1\. The doc is published/);
  assert.match(m.seen.system[0], /The runner also checks these itself[^]*- the page shows "Published" \(within 5s\)/);
});

test("explore: all typed checks met and the prose met is a pass", async () => {
  useModel(publishThenFinish().factory);
  const yaml = exploreArea(`            - The doc is published\n            - { text: Published, within: 5s }\n`);
  const { project: p } = load(project(masterYaml(srv.base), { a: yaml }));
  const r = await run(p!, { log: () => {} });
  assert.equal(r.records[0].status, "passed", r.records[0].summary);
});

test("explore: a blocked step leaves typed checks unchecked", async () => {
  useModel(publishThenFinish("blocked").factory);
  const yaml = exploreArea(`            - The doc is published\n            - { text: Archived }\n`);
  const { project: p } = load(project(masterYaml(srv.base), { a: yaml }));
  const r = await run(p!, { log: () => {} });
  assert.equal(r.records[0].status, "blocked");
  assert.equal(r.records[0].expectations?.[1].result, "unchecked");
  assert.match(r.records[0].expectations?.[1].evidence ?? "", /the step was blocked/);
});
