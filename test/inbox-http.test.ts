// The http inbox (docs/HTTP-INBOX.md): one GET that lists an address's mail with a bearer token
// from the vault, its answer checked and capped, and the email check reading it. Against a local
// stub server.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { needs } from "../src/check.js";
import { runCheck } from "../src/checks.js";
import { makeContext } from "../src/context.js";
import { httpMessage, Inbox } from "../src/inbox.js";
import { load } from "../src/load.js";
import { Vault } from "../src/secrets.js";
import { masterYaml, project, serve, type Handler } from "./helpers.js";

const TOKEN = "inbox-test-token-123";
let srv: Awaited<ReturnType<typeof serve>>;
const asked: Array<{ auth?: string; to: string | null; since: string | null; extra: string | null }> = [];
let answer: Handler;
const now = Date.now();
const MAIL = [
  { id: "m1", to: "owner@e2e.test", from: "App <no-reply@app.test>", subject: "Your code is 123456", receivedAt: new Date(now - 1_000).toISOString(), text: "Use 123456, or open https://app.test/verify?c=1.", html: '<a href="https://app.test/verify?c=1&amp;x=2">Verify</a>' },
  { id: "m2", to: "Viewer <viewer@e2e.test>", from: "app", subject: "Invited", receivedAt: now - 2_000, text: "Join", links: ["https://app.test/join"] },
  { id: "old", to: "owner@e2e.test", from: "app", subject: "Old", receivedAt: now - 3_600_000 },
  { to: "owner@e2e.test", subject: "no id" },
  { id: "notime", to: "owner@e2e.test", subject: "no time" },
];

before(async () => {
  srv = await serve({
    "/inbox/messages": (req, res, body) => {
      const u = new URL(req.url!, "http://x");
      asked.push({ auth: req.headers.authorization, to: u.searchParams.get("to"), since: u.searchParams.get("since"), extra: u.searchParams.get("box") });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end("{}");
      answer(req, res, body);
    },
  });
});
after(() => srv.close());

const master = (inbox: string) => masterYaml(srv.base, `vault: { kind: env, prefix: SC_INBOX_TEST }\ninbox: ${inbox}\naccounts:\n  owner: {}\n`);
const area = { web: `id: web\ntitle: Web\njourneys:\n  - id: j\n    steps: [{ script: { run: "true" } }]\n` };
const httpInbox = () => `{ kind: http, domain: e2e.test, url: "${srv.base}/inbox/messages?box=e2e", token: "vault:inbox/token" }`;

function setup() {
  process.env.SC_INBOX_TEST_INBOX_TOKEN = TOKEN;
  const { project: p, problems } = load(project(master(httpInbox()), area));
  assert.deepEqual(problems, []);
  return p!;
}

test("list: GET <url>?to=&since= with the bearer token; the answer filtered by address and time, bodies kept for read", async () => {
  answer = (_q, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: MAIL }));
  const p = setup();
  const inbox = new Inbox(p.master.inbox!, new Vault(p.master.vault));
  asked.length = 0;
  const list = await inbox.list("Owner@E2E.test", now - 60_000);
  assert.deepEqual(asked, [{ auth: `Bearer ${TOKEN}`, to: "owner@e2e.test", since: String(now - 60_000), extra: "e2e" }], "the URL's own query is kept");
  assert.deepEqual(list.map((m) => m.key), ["m1"], "another address, an old message, and entries without an id or a time are dropped");
  const m = await inbox.read("m1");
  assert.equal(m.subject, "Your code is 123456");
  assert.equal(m.receivedAt, now - 1_000);
  assert.deepEqual(m.links, ["https://app.test/verify?c=1&x=2", "https://app.test/verify?c=1"], "links from the html and the text when the service gives none");
  const viewer = await inbox.list("viewer@e2e.test", 0);
  assert.deepEqual(viewer.map((x) => x.key), ["m2"], "a display name around the address still matches");
  assert.deepEqual((await inbox.read("m2")).links, ["https://app.test/join"]);
  await assert.rejects(inbox.read("nope"), /no message nope/);
});

test("an answer that isn't the shape, or a refusal, is an error that names no secret", async () => {
  const p = setup();
  const inbox = new Inbox(p.master.inbox!, new Vault(p.master.vault));
  answer = (_q, res) => res.writeHead(200).end("not json");
  await assert.rejects(inbox.list("owner@e2e.test"), /didn't answer JSON/);
  answer = (_q, res) => res.writeHead(200).end(JSON.stringify({ items: [] }));
  await assert.rejects(inbox.list("owner@e2e.test"), /without a "messages" list/);
  answer = (_q, res) => res.writeHead(302, { location: "http://elsewhere.test/" }).end();
  await assert.rejects(inbox.list("owner@e2e.test"), /answered 302/, "redirects aren't followed with the token");
  process.env.SC_INBOX_TEST_INBOX_TOKEN = "wrong";
  const bad = new Inbox(p.master.inbox!, new Vault(p.master.vault));
  await assert.rejects(bad.list("owner@e2e.test"), (e: Error) => /answered 401/.test(e.message) && !e.message.includes("wrong"));
});

test("the email check reads an http inbox", async () => {
  answer = (_q, res) => res.writeHead(200).end(JSON.stringify({ messages: MAIL }));
  const p = setup();
  const ctx = makeContext(p, { run: "inbox-http" });
  const hit = await runCheck({ ctx, account: "owner", since: now - 10_000 }, { email: { subject: "code", body: "verify\\?c=1" } });
  assert.equal(hit.ok, true, hit.saw);
  const miss = await runCheck({ ctx, account: "owner", since: now - 10_000 }, { email: { subject: "invoice" } });
  assert.equal(miss.ok, false);
});

test("the token is a reference, never a value; check --setup says what to set up", () => {
  const inline = load(project(masterYaml("http://127.0.0.1:9", `inbox: { kind: http, domain: e2e.test, url: "https://mail.test/list", token: abc123 }\n`), area));
  assert.ok(inline.problems.some((x) => x.where === "inbox.token" && /a reference/.test(x.message)), JSON.stringify(inline.problems));
  const ns = needs(setup()).map((n) => n.what);
  assert.ok(ns.some((w) => /An inbox for \*@e2e\.test: a service that lists each address's mail/.test(w)));
  assert.ok(ns.includes("Inbox token (vault:inbox/token)"));
});

test("httpMessage: ids may be numbers, times epoch ms, ISO or digits; text is capped", () => {
  assert.equal(httpMessage({ id: 7, receivedAt: "1700000000000" })?.key, "7");
  assert.equal(httpMessage({ id: "a", receivedAt: "2026-01-01T00:00:00Z" })?.receivedAt, Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(httpMessage({ id: "a", receivedAt: "yesterday" }), null);
  assert.equal(httpMessage("x"), null);
  assert.equal(httpMessage({ id: "a", receivedAt: 1, text: "x".repeat(300_000) })!.text.length, 200_000);
});
