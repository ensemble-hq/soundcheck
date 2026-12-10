// The AI code audit, with stand-in models: what the auditor is sent (and never sent), what the
// verifier decides, what is filed, what is kept per file across runs, the budget; and findings
// fingerprinted across runs, so an open GitHub issue isn't opened again. No real model, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fingerprintOf } from "../src/findings.js";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import type { ModelPlugin, Turn } from "../src/models/types.js";
import { scrubSource } from "../src/runners/audit.js";
import { run } from "../src/run.js";
import { call, masterYaml, project } from "./helpers.js";

const quiet = { log: () => {} };
const usage = { inputTokens: 100, outputTokens: 10 };

/** Claims the auditor makes, per file it is shown; verdicts the verifier gives, by claim title. */
function fakeModels(o: { claims: Record<string, Array<{ line: number; title: string; severity: string; category?: string }>>; verdicts?: Record<string, "confirmed" | "rejected" | "uncertain"> }) {
  const sent = { auditor: [] as string[], verifier: [] as string[] };
  const factory = (): ModelPlugin => ({
    start: ({ system }) => {
      const isVerifier = /independent security reviewer/.test(system);
      return {
        label: isVerifier ? "fake/verifier" : "fake/auditor",
        async send({ text }): Promise<Turn> {
          if (isVerifier) {
            sent.verifier.push(text ?? "");
            const claims = (text ?? "").split("## Claims")[1].trim().split("\n");
            const verdicts = claims.map((c, i) => ({ n: i + 1, verdict: Object.entries(o.verdicts ?? {}).find(([t]) => c.includes(t))?.[1] ?? "confirmed", reason: "read the code" }));
            return { text: "", calls: [call("verdicts", { verdicts })], stop: "tools", usage };
          }
          sent.auditor.push(text ?? "");
          const files = [...(text ?? "").matchAll(/<file path="([^"]+)">/g)].map((m) => m[1]);
          const findings = files.flatMap((f) => (o.claims[f] ?? []).map((c) => ({ file: f, category: "access-control", what: `${c.title} in detail.`, fix: "Check the owner.", ...c })));
          // Claims about files it wasn't shown, or lines past the end, are dropped by the runner.
          findings.push({ file: "src/elsewhere.ts", line: 1, title: "Made up", severity: "blocker", category: "x", what: ".", fix: "." });
          if (files[0]) findings.push({ file: files[0], line: 99_999, title: "Past the end", severity: "blocker", category: "x", what: ".", fix: "." });
          return { text: "", calls: [call("report", { findings })], stop: "tools", usage };
        },
      };
    },
  });
  return { factory, sent };
}

// Built at runtime so the fixtures don't read as real keys to secret scanners.
const FAKE_LIVE = ["sk", "live", ""].join("_");
function repo(audit: string, extra = "") {
  const dir = project(masterYaml("http://127.0.0.1:9", `${extra}security:\n  audit: ${audit}\n`).replace("app:\n  signIn: { kind: none }", 'app:\n  signIn: { kind: none }\n  notes: "A project tracker; each project belongs to one team."'), {});
  const w = (f: string, t: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  };
  w("src/api/projects.ts", "export async function getProject(req) {\n  const id = req.params.id;\n  return db.projects.find(id); // no team check\n}\nexport const x = 1;\n");
  w("src/util.ts", "export const add = (a, b) => a + b;\n");
  w("src/config.ts", 'export const cfg = {\n  password: "hunter2hunter2",\n  aws: "AKIAZ7Q3XJ5MPLT4WNRB",\n  db: "postgres://app:s3cretpw@db/app",\n};\n');
  w(".env", `STRIPE_KEY=${FAKE_LIVE}abcdefghijklmnopqrstuvwx\n`);
  w("certs/server.key", "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\n");
  w("README.md", "# notes\n");
  return dir;
}
function loaded(dir: string) {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}
const findingsOf = (outDir: string) => {
  const f = path.join(outDir, "findings.jsonl");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

test("the audit: secrets never sent, claims verified, only what holds up filed", async () => {
  const m = fakeModels({
    claims: {
      "src/api/projects.ts": [
        { line: 3, title: "Any user can read any team's project", severity: "major" },
        { line: 5, title: "Exported constant is mutable", severity: "minor" },
        { line: 2, title: "Id may be a path", severity: "major" },
      ],
    },
    verdicts: { "Exported constant": "rejected", "Id may be a path": "uncertain" },
  });
  useModel(m.factory);
  try {
    const dir = repo("true");
    const r = await run(loaded(dir), quiet);
    const rec = r.records[0];
    assert.equal(rec.unit, "security:audit");
    assert.equal(rec.status, "failed");
    assert.match(rec.summary, /^2 vulnerabilities: 1 major, 1 note$/);
    assert.equal(rec.tokens?.total, 220, "the auditor's call and the verifier's");

    const all = m.sent.auditor.join("\n");
    for (const secret of ["sk_live_", "STRIPE_KEY", "MIIabc", "hunter2hunter2", "AKIAZ7Q3XJ5MPLT4WNRB", "s3cretpw"]) assert.ok(!all.includes(secret) && !m.sent.verifier.join("").includes(secret), `${secret} was sent`);
    assert.match(all, /password: "\[redacted\]"/);
    assert.match(all, /<file path="src\/config\.ts">/);
    assert.ok(!/<file path="(\.env|certs\/server\.key|README\.md)">/.test(all), "only source files, never secret files");
    assert.match(all, /^\s+3\| {3}return db\.projects\.find\(id\); \/\/ no team check$/m, "numbered lines");
    assert.equal(m.sent.verifier.length, 1, "one verifier call for the file with claims");

    const f = findingsOf(r.ctx.outDir);
    assert.deepEqual(
      f.map((x) => [x.severity, x.title]),
      [
        ["major", "Any user can read any team's project (src/api/projects.ts)"],
        ["note", "Unconfirmed: Id may be a path (src/api/projects.ts)"],
      ],
    );
    assert.match(f[0].what, /^src\/api\/projects\.ts:3 \(access-control\)\. .* Verifier: confirmed, read the code$/);
    assert.equal(f[0].expected, "Check the owner.");
    const ev = JSON.parse(fs.readFileSync(path.join(r.ctx.outDir, "checks", "audit", "audit.json"), "utf8"));
    assert.deepEqual(ev.candidates.map((c: { verdict: string }) => c.verdict), ["confirmed", "rejected", "uncertain"]);
    assert.equal(ev.audited, 3);

    // Nothing changed: no model call; the findings come back from the ledger.
    const calls = m.sent.auditor.length;
    const again = await run(loaded(dir), quiet);
    assert.equal(m.sent.auditor.length, calls);
    assert.equal(again.records[0].status, "failed");
    assert.match(findingsOf(again.ctx.outDir)[0].what, /Found in run sc-.*; the file hasn't changed since\./);
    assert.equal(findingsOf(again.ctx.outDir)[0].fingerprint, f[0].fingerprint, "the same finding, the same fingerprint");

    // One file changed: only it is read again.
    fs.writeFileSync(path.join(dir, "src", "util.ts"), "export const add = (a, b) => a + b + 0;\n");
    await run(loaded(dir), quiet);
    assert.equal(m.sent.auditor.length, calls + 1);
    const last = m.sent.auditor.at(-1)!;
    assert.deepEqual([...last.matchAll(/<file path="([^"]+)">/g)].map((x) => x[1]), ["src/util.ts"]);
  } finally {
    useModel(null);
  }
});

test("the audit passes when nothing holds up, and is then cached whole", async () => {
  const m = fakeModels({ claims: { "src/util.ts": [{ line: 1, title: "Addition overflows", severity: "major" }] }, verdicts: { Addition: "rejected" } });
  useModel(m.factory);
  try {
    const dir = repo("{ exclude: [\"src/config.ts\"] }");
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "passed");
    assert.equal(r.records[0].summary, "no vulnerabilities");
    assert.ok(!m.sent.auditor.join("").includes("src/config.ts\n"), "excluded");
    const again = await run(loaded(dir), quiet);
    assert.equal(again.records[0].status, "cached");
  } finally {
    useModel(null);
  }
});

test("verify: false files claims unchecked; a git checkout's ignored files aren't read", async () => {
  const m = fakeModels({ claims: { "src/api/projects.ts": [{ line: 3, title: "Any user can read any team's project", severity: "minor" }] } });
  useModel(m.factory);
  try {
    const dir = repo("{ verify: false }");
    fs.writeFileSync(path.join(dir, ".gitignore"), "src/generated/\n");
    fs.mkdirSync(path.join(dir, "src", "generated"));
    fs.writeFileSync(path.join(dir, "src", "generated", "client.ts"), "export const gen = 1;\n");
    execFileSync("git", ["init", "-q", dir]);
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "passed", r.records[0].summary);
    assert.equal(m.sent.verifier.length, 0);
    assert.equal(findingsOf(r.ctx.outDir)[0].severity, "minor");
    assert.ok(!m.sent.auditor.join("").includes("src/generated/client.ts"));
  } finally {
    useModel(null);
  }
});

test("the budget: the audit stops, keeps what it finished, and carries on next run", async () => {
  const m = fakeModels({ claims: {} });
  useModel(m.factory);
  try {
    // Two files of ~40 KB: two calls. The budget allows one.
    const dir = repo("{ paths: [\"big/**\"] }", "budgets: { modelTokens: 150, stopAt: 0.5 }\n");
    fs.mkdirSync(path.join(dir, "big"));
    for (const n of ["a", "b"]) fs.writeFileSync(path.join(dir, "big", `${n}.ts`), `export const ${n} = 1;\n${"// filler\n".repeat(4000)}`);
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "blocked", `${r.records[0].summary} / ${m.sent.auditor.length} calls / ${JSON.stringify(r.records[0].tokens)}`);
    assert.match(r.records[0].summary, /^no vulnerabilities; audited 1 files, 0 unchanged; model tokens 110 reached 50% of 150: audited 1 of 2 changed files; the rest go on next run$/);
    assert.equal(m.sent.auditor.length, 1);
    const next = await run(loaded(dir), quiet);
    assert.equal(m.sent.auditor.length, 2);
    assert.deepEqual([...m.sent.auditor[1].matchAll(/<file path="([^"]+)">/g)].map((x) => x[1]), ["big/b.ts"]);
    assert.equal(next.records[0].status, "passed", "the last file fit in this run's budget");
    assert.match(next.records[0].summary, /^no vulnerabilities$/);
    const third = await run(loaded(dir), quiet);
    assert.equal(third.records[0].status, "cached");
    assert.equal(m.sent.auditor.length, 2, "both files audited: nothing left to send");
  } finally {
    useModel(null);
  }
});

test("the loader wants the audit's model", () => {
  const dir = project(masterYaml("http://127.0.0.1:9", "security:\n  audit: { model: nope, verify: { model: nor } }\n"), {});
  const { problems } = load(dir);
  assert.deepEqual(problems.map((x) => `${x.where}: ${x.message}`), ['security.audit.model: no model "nope" in `models`', 'security.audit.verify.model: no model "nor" in `models`']);
});

test("scrubSource replaces what is shaped like a secret", () => {
  const src = [
    'const k = "AKIAZ7Q3XJ5MPLT4WNRB";',
    `const gh = '${["ghp", ""].join("_")}abcdefghijklmnopqrstuvwxyz0123456789';`,
    `const stripe = "${FAKE_LIVE}abcdefghij1234567890";`,
    'apiKey: "abcdef123456",',
    "url = 'https://user:pa55word@example.com/x'",
    "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    "const n = 12345; // not a secret",
  ].join("\n");
  const out = scrubSource(src);
  for (const s of ["AKIAZ7Q3", "ghp_", "sk_live_", "abcdef123456", "pa55word", "\nabc\n"]) assert.ok(!out.includes(s), s);
  assert.match(out, /const n = 12345;/);
});

test("fingerprints: a finding with an open issue links to it instead of opening another", async () => {
  const fp = fingerprintOf({ title: "/.env is served", severity: "blocker", what: "", area: "checks", journey: "exposed" });
  const opened: Array<{ title: string; body: string }> = [];
  const gh = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.startsWith("/repos/o/r/issues?state=open&labels=soundcheck")) {
        const page = new URL(req.url, "http://x").searchParams.get("page");
        const issues = page === "1" ? [{ html_url: "https://gh/o/r/issues/7", body: `old\n<!-- soundcheck:fingerprint=${fp} -->` }, ...opened.map((o, i) => ({ html_url: `https://gh/o/r/issues/${100 + i}`, body: o.body }))] : [];
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(issues));
      }
      if (req.method === "POST" && req.url === "/repos/o/r/issues") {
        opened.push(JSON.parse(body));
        return res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ html_url: `https://gh/o/r/issues/${100 + opened.length - 1}` }));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((ok) => gh.listen(0, "127.0.0.1", ok));
  const site = http.createServer((req, res) => {
    if (req.url === "/.env") return res.writeHead(200).end("A=1\n");
    if (req.url === "/.git/HEAD") return res.writeHead(200).end("ref: refs/heads/main\n");
    res.writeHead(404).end("no");
  });
  await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
  const before = { api: process.env.SOUNDCHECK_GITHUB_API, token: process.env.GITHUB_TOKEN };
  process.env.SOUNDCHECK_GITHUB_API = `http://127.0.0.1:${(gh.address() as { port: number }).port}`;
  process.env.GITHUB_TOKEN = "test-token";
  try {
    const dir = project(masterYaml(`http://127.0.0.1:${(site.address() as { port: number }).port}`, "findings: { kind: github-issues, repo: o/r }\nsecurity:\n  exposed: true\n"), {});
    const r = await run(loaded(dir), quiet);
    const f = findingsOf(r.ctx.outDir);
    const env = f.find((x) => x.title === "/.env is served");
    const git = f.find((x) => x.title === "/.git/HEAD is served");
    assert.deepEqual([env.issue, env.known], ["https://gh/o/r/issues/7", true]);
    assert.equal(git.issue, "https://gh/o/r/issues/100");
    assert.equal(opened.length, 1);
    assert.match(opened[0].body, new RegExp(`<!-- soundcheck:fingerprint=${git.fingerprint} -->`));
    // Next run: both are known.
    const r2 = await run(loaded(dir), quiet);
    assert.equal(opened.length, 1, "nothing opened again");
    assert.ok(findingsOf(r2.ctx.outDir).every((x) => x.known));
  } finally {
    process.env.SOUNDCHECK_GITHUB_API = before.api;
    if (before.api === undefined) delete process.env.SOUNDCHECK_GITHUB_API;
    process.env.GITHUB_TOKEN = before.token;
    if (before.token === undefined) delete process.env.GITHUB_TOKEN;
    await new Promise<void>((ok) => gh.close(() => ok()));
    await new Promise<void>((ok) => site.close(() => ok()));
  }
});
