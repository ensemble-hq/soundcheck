// Security checks that need no model. The scanners are stand-ins on PATH that replay real reports
// (test/fixtures, trimmed from osv-scanner 2.7, npm 10 and gitleaks 8.30) and log how they were
// called; the target checks run against local servers. No model, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "../src/load.js";
import { run } from "../src/run.js";
import { which } from "../src/runners/security.js";
import { masterYaml, project, serve } from "./helpers.js";

const quiet = { log: () => {} };
const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

/** A folder of stand-in scanners; `calls` gets each one's arguments, a line per call. */
function fakeScanners(which: Array<"osv-scanner" | "gitleaks" | "npm">) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sc-bin-"));
  const calls = path.join(bin, "calls.log");
  const scripts: Record<string, string> = {
    "osv-scanner": `[ "$1" = --version ] && { echo "osv-scanner version: 2.7.1"; exit 0; }
echo "osv-scanner $*" >> "${calls}"
while [ $# -gt 0 ]; do [ "$1" = --output-file ] && out="$2"; shift; done
cp "${fixtures}/osv-scanner.json" "$out"; exit 1`,
    gitleaks: `[ "$1" = version ] && { echo "8.30.1"; exit 0; }
echo "gitleaks $*" >> "${calls}"
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && out="$2"; [ "$1" = --config ] && cfg="$2"; shift; done
cp "$cfg" "${bin}/last-gitleaks.toml"
cp "${fixtures}/gitleaks.json" "$out"; exit 1`,
    npm: `[ "$1" = --version ] && { echo "10.9.9"; exit 0; }
echo "npm $* in $(pwd)" >> "${calls}"
cat "${fixtures}/npm-audit.json"; exit 1`,
  };
  for (const name of which) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${scripts[name]}\n`, { mode: 0o755 });
  return { bin, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : []), gitleaksConfig: () => fs.readFileSync(path.join(bin, "last-gitleaks.toml"), "utf8") };
}

/** Runs `f` with PATH set to `bin` and the system's own folders only (no real scanners). */
async function withPath<T>(bin: string | null, f: () => Promise<T>): Promise<T> {
  const before = process.env.PATH;
  process.env.PATH = [bin, "/usr/bin", "/bin"].filter(Boolean).join(path.delimiter);
  try {
    return await f();
  } finally {
    process.env.PATH = before;
  }
}

function repo(security: string, base = "http://127.0.0.1:9") {
  const dir = project(masterYaml(base, `security:\n${security}`), {});
  fs.writeFileSync(path.join(dir, "package.json"), '{ "name": "x", "dependencies": { "lodash": "4.17.15" } }\n');
  fs.writeFileSync(path.join(dir, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "config.ts"), "export const x = 1;\n");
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

test("dependencies with osv-scanner: each advisory filed, failOn decides, cached until the lockfile changes", async () => {
  const s = fakeScanners(["osv-scanner"]);
  const dir = repo("  dependencies: true\n");
  await withPath(s.bin, async () => {
    const r = await run(loaded(dir), quiet);
    const rec = r.records.find((x) => x.unit === "security:dependencies")!;
    assert.equal(rec.status, "failed");
    assert.match(rec.summary, /^2 advisor(y|ie)s: 1 major, 1 minor$/);
    assert.match(rec.recheck, /--unit security:dependencies$/);
    const f = findingsOf(r.ctx.outDir);
    assert.deepEqual(
      f.map((x) => [x.severity, x.title]),
      [
        ["minor", "lodash@4.17.15: Regular Expression Denial of Service (ReDoS) in lodash (GHSA-29mw-wpgm-hmr9)"],
        ["major", "lodash@4.17.15: Command Injection in lodash (GHSA-35jh-r3h4-6jhm)"],
      ],
    );
    assert.match(f[1].what, /CVE-2021-23337/);
    assert.equal(f[1].what, "npm package lodash 4.17.15, from package-lock.json, has GHSA-35jh-r3h4-6jhm / CVE-2021-23337 (CVSS 7.2). Fixed in 4.17.21.");
    assert.equal(f[1].area, "checks");
    assert.equal(f[1].journey, "dependencies");
    assert.match(s.calls()[0], /^osv-scanner scan source -r --format json --output-file .+ /);

    // Failures run again; nothing is cached from a failed check.
    const again = await run(loaded(dir), quiet);
    assert.equal(again.records[0].status, "failed");
  });

  // Accept the major one: what's left is minor, which doesn't fail by default. Then it's cached.
  const accepted = repo("  dependencies: { ignore: [cve-2021-23337] }\n");
  await withPath(s.bin, async () => {
    const r = await run(loaded(accepted), quiet);
    assert.equal(r.records[0].status, "passed");
    assert.match(r.records[0].summary, /^1 advisory: 1 minor \(none major or worse\)$/);
    const n = s.calls().length;
    assert.equal((await run(loaded(accepted), quiet)).records[0].status, "cached");
    assert.equal(s.calls().length, n, "cached: the scanner didn't run");
    // A source file isn't an input; the lockfile is.
    fs.writeFileSync(path.join(accepted, "src", "config.ts"), "export const x = 2;\n");
    assert.equal((await run(loaded(accepted), quiet)).records[0].status, "cached");
    fs.writeFileSync(path.join(accepted, "package-lock.json"), '{ "lockfileVersion": 3, "x": 1 }\n');
    assert.equal((await run(loaded(accepted), quiet)).records[0].status, "passed");
    assert.equal((await run(loaded(accepted), { ...quiet, fresh: true })).records[0].status, "passed");
  });
});

test("dependencies: npm audit when osv-scanner isn't installed; blocked when neither can run", async () => {
  const s = fakeScanners(["npm"]);
  const dir = repo("  dependencies: { failOn: blocker }\n");
  await withPath(s.bin, async () => {
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "failed", r.records[0].summary);
    const f = findingsOf(r.ctx.outDir);
    assert.ok(f.some((x) => x.title.startsWith("minimist:") && x.severity === "blocker"), JSON.stringify(f.map((x) => [x.severity, x.title])));
    assert.ok(f.some((x) => x.title.startsWith("lodash:") && x.severity === "major"));
    assert.match(s.calls()[0], /^npm audit --json in /);
  });

  fs.rmSync(path.join(dir, "package-lock.json"));
  await withPath(s.bin, async () => {
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "blocked");
    assert.match(r.records[0].summary, /osv-scanner isn't installed .*no package-lock\.json/);
    assert.equal(r.status, "blocked");
  });
  const asked = repo("  dependencies: { tool: osv-scanner }\n");
  await withPath(null, async () => {
    const r = await run(loaded(asked), quiet);
    assert.equal(r.records[0].status, "blocked");
    assert.match(r.records[0].summary, /osv-scanner isn't installed \(https:\/\/google\.github\.io\/osv-scanner\/\), or set tool: npm-audit/);
  });
});

test("secrets with gitleaks: redacted, the project's config extended, ignored files not filed", async () => {
  const s = fakeScanners(["gitleaks"]);
  const dir = repo("  secrets: { ignore: [\"test/fixtures/**\"] }\n");
  fs.writeFileSync(path.join(dir, ".gitleaks.toml"), "[extend]\nuseDefault = true\n");
  await withPath(s.bin, async () => {
    const r = await run(loaded(dir), quiet);
    const rec = r.records[0];
    assert.equal(rec.status, "failed");
    assert.match(rec.summary, /^1 possible secret: 1 major$/);
    const call = s.calls()[0];
    assert.match(call, /--redact/);
    assert.match(call, /--report-format json/);
    const cfg = s.gitleaksConfig();
    assert.match(cfg, new RegExp(`path = "${path.join(fs.realpathSync(dir), ".gitleaks.toml").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"|path = "${path.join(dir, ".gitleaks.toml").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"`));
    assert.match(cfg, /node_modules/);
    assert.match(cfg, /\\\.soundcheck/);
    const f = findingsOf(r.ctx.outDir);
    assert.deepEqual(f.map((x) => x.title), ["Possible secret (aws-access-token) in src/config.ts:2"]);
    assert.match(f[0].what, /redacted/);
    // Unchanged files: cached.
    assert.equal((await run(loaded(dir), quiet)).records[0].status, "failed", "a failure always runs again");
  });
  const clean = repo("  secrets: { ignore: [\"**\"] }\n");
  await withPath(s.bin, async () => {
    assert.equal((await run(loaded(clean), quiet)).records[0].status, "passed");
    assert.equal((await run(loaded(clean), quiet)).records[0].status, "cached");
    fs.writeFileSync(path.join(clean, "src", "config.ts"), "export const x = 3;\n");
    assert.equal((await run(loaded(clean), quiet)).records[0].status, "passed", "any file is an input to the secrets scan");
  });
});

test("headers: what's missing is filed once for all pages; cookie values are never kept", async () => {
  const bad = (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader("x-powered-by", "Express 4.18.2");
    res.setHeader("set-cookie", ["session_id=s3cr3t-session-value; Path=/", "theme=dark; Path=/; SameSite=Lax"]);
    res.writeHead(200, { "content-type": "text/html" }).end("<p>hi</p>");
  };
  const good = (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
    res.setHeader("set-cookie", "session_id=other-secret; Path=/; HttpOnly; SameSite=Lax");
    res.writeHead(200, { "content-type": "text/html" }).end("<p>hi</p>");
  };
  const srv = await serve({ "/": bad, "/app": bad, "/old": (_q, res) => res.writeHead(302, { location: "/app" }).end(), "/good": good });
  try {
    const dir = repo("  headers: { pages: [/, /old] }\n", srv.base);
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "failed");
    const f = findingsOf(r.ctx.outDir);
    const titles = f.map((x) => x.title).sort();
    assert.deepEqual(titles, [
      "Cookie session_id has no SameSite",
      "Cookie session_id isn't HttpOnly",
      "No Content-Security-Policy",
      "No Referrer-Policy",
      "No X-Content-Type-Options: nosniff",
      "Pages can be framed by any site (clickjacking)",
      "Responses name the server software and its version",
    ]);
    assert.match(f.find((x) => x.title.startsWith("Pages can be framed"))!.what, / on \/, \/old\.$/);
    // Plain HTTP on 127.0.0.1 is a developer's machine: no HTTPS findings.
    assert.ok(!titles.some((t) => /HTTP|Strict-Transport|isn't Secure/.test(t)));
    const evidence = fs.readFileSync(path.join(r.ctx.outDir, "checks", "headers", "headers.json"), "utf8");
    assert.ok(!evidence.includes("s3cr3t-session-value") && !fs.readFileSync(path.join(r.ctx.outDir, "findings.jsonl"), "utf8").includes("s3cr3t"));
    assert.match(evidence, /session_id=\[value hidden\]; Path=\//);
    assert.match(evidence, /"url": "http:\/\/127\.0\.0\.1:\d+\/app"/, "followed the redirect");

    const fine = repo("  headers: { pages: [/good] }\n", srv.base);
    const ok = await run(loaded(fine), quiet);
    assert.equal(ok.records[0].status, "passed");
    assert.equal(ok.records[0].summary, "no header issues");
    // Target checks always run.
    assert.equal((await run(loaded(fine), quiet)).records[0].status, "passed");
  } finally {
    await srv.close();
  }
  const down = repo("  headers: true\n", "http://127.0.0.1:9");
  const r = await run(loaded(down), quiet);
  assert.equal(r.records[0].status, "blocked");
  // Preflight finds it first, before anything runs.
  assert.match(r.records[0].summary, /^preflight: target "local" is down: http:\/\/127\.0\.0\.1:9 can't be reached/);
});

test("exposed: served files are found by their content, never kept; an app that answers every path isn't flagged", async () => {
  const srv = await serve({
    "/": "<p>home</p>",
    "/.git/HEAD": "ref: refs/heads/main\n",
    "/.env": "DATABASE_URL=postgres://u:hunter2xyz@db/app\n",
    "/.git/config": "<html>a page about git</html>",
    "/internal/metrics": "requests_total 4",
  });
  try {
    const dir = repo("  exposed: { paths: [/internal/metrics, /internal/missing] }\n", srv.base);
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "failed");
    assert.match(r.records[0].summary, /^3 exposed paths: 2 blocker, 1 major$/);
    const f = findingsOf(r.ctx.outDir);
    assert.deepEqual(f.map((x) => x.title).sort(), ["/.env is served", "/.git/HEAD is served", "/internal/metrics is served"]);
    const all = fs.readFileSync(path.join(r.ctx.outDir, "findings.jsonl"), "utf8") + fs.readFileSync(path.join(r.ctx.outDir, "checks", "exposed", "exposed.json"), "utf8");
    assert.ok(!all.includes("hunter2xyz") && !all.includes("DATABASE_URL"), "the body is never kept");
  } finally {
    await srv.close();
  }
  // A single-page app: every path answers 200 with the same index page.
  const spa = http.createServer((_q, res) => res.writeHead(200, { "content-type": "text/html" }).end("<div id=root></div>"));
  await new Promise<void>((ok) => spa.listen(0, "127.0.0.1", ok));
  try {
    const dir = repo("  exposed: { paths: [/admin] }\n", `http://127.0.0.1:${(spa.address() as { port: number }).port}`);
    const r = await run(loaded(dir), quiet);
    assert.equal(r.records[0].status, "passed", r.records[0].summary);
    assert.equal(r.records[0].summary, "no exposed paths");
  } finally {
    await new Promise<void>((ok) => spa.close(() => ok()));
  }
});

test("phases: checks run before the security journeys; --check picks them; area options leave them out", async () => {
  const s = fakeScanners(["osv-scanner", "gitleaks"]);
  const srv = await serve({ "/": "<p>home</p>" });
  try {
    const area = "id: sec\ntitle: Sec\nphase: security\njourneys:\n  - id: j\n    steps:\n      - script: { run: \"true\" }\n";
    const dir = project(masterYaml(srv.base, "security:\n  exposed: true\n  secrets: { ignore: [\"**\"] }\n"), { sec: area });
    const p = loaded(dir);
    await withPath(s.bin, async () => {
      const all = await run(p, quiet);
      assert.deepEqual(
        all.records.map((r) => `${r.phase}:${r.unit}:${r.status}`),
        ["security:security:secrets:passed", "security:security:exposed:passed", "security:security:sec/j:passed"],
      );
      const one = await run(p, { ...quiet, checks: ["exposed"] });
      assert.deepEqual(one.records.map((r) => r.unit), ["security:exposed"]);
      const journeys = await run(p, { ...quiet, areas: ["sec"] });
      assert.deepEqual(journeys.records.map((r) => r.unit), ["security:sec/j"]);
      await assert.rejects(run(p, { ...quiet, checks: ["headers"] }), /no security check "headers" in the contract \(it has secrets, exposed\)/);
    });
  } finally {
    await srv.close();
  }
  // A project with only security checks needs no areas.
  const only = repo("  exposed: true\n");
  assert.deepEqual(loaded(only).areas, []);
});

test("which finds executables on PATH", async () => {
  const s = fakeScanners(["gitleaks"]);
  await withPath(s.bin, async () => {
    assert.equal(which("gitleaks"), path.join(s.bin, "gitleaks"));
    assert.equal(which("osv-scanner"), null);
  });
});
