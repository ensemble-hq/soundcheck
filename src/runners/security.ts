/**
 * Security checks that need no model (the contract's `security`), run first in the security phase:
 *
 * - dependencies: osv-scanner (or npm audit) on the checkout; each advisory is a finding.
 * - secrets: gitleaks on the checkout, with `--redact`, so no secret value ever reaches Soundcheck,
 *   its evidence or its findings. The project's own .gitleaks.toml counts.
 * - headers: the target's pages over plain HTTP: HTTPS, HSTS, clickjacking protection, CSP,
 *   nosniff, cookie flags. Cookie values are never kept.
 * - exposed: paths the target must not serve (.git, .env, keys, dumps, status pages), each judged
 *   against the target's own not-found answer, so an app that answers every path with its index
 *   page isn't flagged. Bodies are never kept: only whether they matched.
 *
 * Each check is a unit, `security:<check>`. Its findings are filed like any other; findings at the
 * check's `failOn` severity or worse fail it. The two checkout checks are cached in the ledger
 * while their files are unchanged (dependencies only for `changes.ttl`, as advisories come out
 * daily); the two target checks always run. A scanner that isn't installed blocks its check.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { SecurityChecks } from "../contract.js";
import type { RunContext } from "../context.js";
import { fileFinding, type Finding, type Severity } from "../findings.js";
import { fingerprint, hashOf, type Ledger, type LedgerEntry } from "../ledger.js";
import type { Spend } from "../spend.js";
import { planAudit, runAudit, type AuditPlan } from "./audit.js";
import type { Project } from "../load.js";
import { redact } from "../secrets.js";
import { repoRoot, start } from "./automated.js";
import type { StepResult } from "./types.js";

export const SECURITY_CHECKS = ["dependencies", "secrets", "headers", "exposed", "audit"] as const;
export type SecurityCheckId = (typeof SECURITY_CHECKS)[number];
export const checkUnit = (id: string) => `security:${id}`;

/** What each check does, for the catalog. */
export const CHECK_DESCRIPTIONS: Record<SecurityCheckId, string> = {
  dependencies: "Known vulnerabilities in the project's dependencies (osv-scanner or npm audit on the lockfiles).",
  secrets: "Secrets committed to the repository's files (gitleaks; values are never read).",
  headers: "The target's HTTPS, HSTS, clickjacking protection, CSP, nosniff and cookie flags.",
  exposed: "Files and pages the target must not serve: .git, .env, keys, dumps, status pages.",
  audit: "An AI review of the source code for vulnerabilities (access control, injection, SSRF, ...), each finding checked by an independent model before it is filed.",
};

type Cfg<K extends SecurityCheckId> = NonNullable<SecurityChecks[K]>;

const ORDER: Severity[] = ["blocker", "major", "minor", "note"];
const atLeast = (s: Severity, floor: Severity) => ORDER.indexOf(s) <= ORDER.indexOf(floor);

/** Lockfiles and manifests: what a dependency scan reads. */
const DEPENDENCY_FILES = [
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "package.json",
  "requirements*.txt", "poetry.lock", "Pipfile.lock", "uv.lock", "pyproject.toml",
  "go.mod", "go.sum", "Cargo.lock", "Gemfile.lock", "composer.lock", "pom.xml", "build.gradle*", "gradle.lockfile",
];

export interface CheckPlan {
  id: SecurityCheckId;
  unit: string;
  /** Checks against the target always run; checks on the checkout can be cached. */
  live: boolean;
  fingerprint?: string;
  files?: number;
  cached?: LedgerEntry;
  tool?: string;
  /** Why it can't run (no scanner), when it can't. */
  blocked?: string;
  /** The audit: its files, and which are already audited. */
  audit?: AuditPlan;
}

/** The checks a run does, in order, with fingerprints and what's cached. `only` picks by id. */
export async function planSecurity(p: Project, ledger: Ledger | null, o: { only?: string[]; fresh?: boolean } = {}): Promise<CheckPlan[]> {
  const sec = p.master.security;
  if (!sec) {
    if (o.only?.length) throw new Error("the contract has no `security` checks");
    return [];
  }
  const configured = SECURITY_CHECKS.filter((id) => sec[id]);
  const missing = (o.only ?? []).filter((id) => !configured.includes(id as SecurityCheckId));
  if (missing.length) throw new Error(`no security check ${missing.map((m) => `"${m}"`).join(", ")} in the contract (it has ${configured.join(", ") || "none"})`);
  const ids = configured.filter((id) => !o.only?.length || o.only.includes(id));
  if (ledger && !o.fresh) await ledger.load(ids.map(checkUnit));
  const root = repoRoot(p);
  const out: CheckPlan[] = [];
  for (const id of ids) {
    const unit = checkUnit(id);
    if (id === "headers" || id === "exposed") {
      out.push({ id, unit, live: true });
      continue;
    }
    if (id === "audit") {
      const ap = await planAudit(p, cfgOf(p, "audit"), ledger, o.fresh);
      // Files over maxFiles wait for a later run, so the audit as a whole is never cached then.
      const whole = !ap.skipped.some((x) => x.why.startsWith("over maxFiles"));
      const fp = whole ? hashOf({ check: "audit" }, ap.files.map((f) => f.fingerprint), []) : undefined;
      const cached = fp && ledger && !o.fresh ? await ledger.passed(unit, fp) : undefined;
      out.push({ id, unit, live: false, tool: `model ${ap.model}`, audit: ap, files: ap.files.filter((f) => !f.cached).length, ...(fp ? { fingerprint: fp } : {}), ...(cached ? { cached } : {}) });
      continue;
    }
    const tool = id === "secrets" ? { bin: "gitleaks" } : dependencyTool(root, cfgOf(p, "dependencies"));
    if ("blocked" in tool) {
      out.push({ id, unit, live: false, blocked: tool.blocked });
      continue;
    }
    if (!which(tool.bin)) {
      out.push({ id, unit, live: false, tool: tool.bin, blocked: `${tool.bin} isn't installed${tool.bin === "gitleaks" ? " (https://github.com/gitleaks/gitleaks)" : tool.bin === "osv-scanner" ? " (https://google.github.io/osv-scanner/), or set tool: npm-audit" : ""}` });
      continue;
    }
    const cfg = id === "secrets" ? cfgOf(p, "secrets") : cfgOf(p, "dependencies");
    const base = cfg.path.replace(/\/+$/, "");
    const under = (g: string) => (base === "." ? g : `${base}/${g}`);
    const inputs = id === "secrets" ? [under("**")] : ((cfg as Cfg<"dependencies">).inputs ?? DEPENDENCY_FILES.map((f) => under(`**/${f}`)));
    const fp = fingerprint(root, [...inputs, ...p.master.changes.always], { check: id, cfg, tool: tool.bin, version: versionOf(tool.bin) });
    let cached = ledger && !o.fresh ? await ledger.passed(unit, fp.hash) : undefined;
    // New advisories come out daily: a dependency scan's pass stands for changes.ttl.
    if (cached && id === "dependencies" && Date.now() - Date.parse(cached.at) >= ttlMs(p.master.changes.ttl)) cached = undefined;
    out.push({ id, unit, live: false, tool: tool.bin, fingerprint: fp.hash, files: fp.files, ...(cached ? { cached } : {}) });
  }
  return out;
}

/** A check's settings, with `true` as its defaults. */
export function cfgOf<K extends SecurityCheckId>(p: Project, id: K): Cfg<K> {
  return p.master.security![id] as Cfg<K>;
}

const ttlMs = (d: string) => Number(d.slice(0, -1)) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 }[d.slice(-1)] ?? 3_600_000);

function dependencyTool(root: string, cfg: Cfg<"dependencies">): { bin: string } | { blocked: string } {
  if (cfg.tool === "osv-scanner") return { bin: "osv-scanner" };
  if (cfg.tool === "npm-audit") return { bin: "npm" };
  if (which("osv-scanner")) return { bin: "osv-scanner" };
  if (fs.existsSync(path.join(root, cfg.path, "package-lock.json"))) return { bin: "npm" };
  return { blocked: "osv-scanner isn't installed (https://google.github.io/osv-scanner/), and there's no package-lock.json for npm audit" };
}

/** The executable's path on PATH, or null. */
export function which(bin: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}

const versions = new Map<string, string>();
function versionOf(bin: string): string {
  if (!versions.has(bin)) {
    let v = "unknown";
    try {
      v = execFileSync(bin, [bin === "gitleaks" ? "version" : "--version"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0];
    } catch {}
    versions.set(bin, v);
  }
  return versions.get(bin)!;
}

export interface CheckResult extends StepResult {
  /** What it found, by severity. */
  found?: Partial<Record<Severity, number>>;
}

/** What the audit needs from the run: the ledger for its files, the spend for its budget. */
export interface CheckEnv {
  ledger: Ledger;
  spend: Spend;
  log: (line: string) => void;
}

/** Runs one check, files its findings, and says whether it passed. Evidence goes in `dir`. */
export async function runSecurityCheck(ctx: RunContext, plan: CheckPlan, dir: string, env?: CheckEnv): Promise<CheckResult> {
  if (plan.blocked) return { status: "blocked", summary: plan.blocked };
  const p = ctx.project;
  let got: { findings: Finding[]; evidence: string[]; noun: string; incomplete?: string } | { status: "blocked" | "failed"; summary: string; evidence?: string[] };
  switch (plan.id) {
    case "dependencies":
      got = await dependencies(ctx, cfgOf(p, "dependencies"), plan.tool!, dir);
      break;
    case "secrets":
      got = await secrets(ctx, cfgOf(p, "secrets"), dir);
      break;
    case "headers":
      got = await headers(ctx, cfgOf(p, "headers"), dir);
      break;
    case "exposed":
      got = await exposed(ctx, cfgOf(p, "exposed"), dir);
      break;
    case "audit":
      if (!env) throw new Error("the audit needs the run's ledger and spend");
      got = await audit(ctx, plan, dir, env);
      break;
  }
  if ("status" in got) return got;
  const failOn = cfgOf(p, plan.id).failOn;
  const found: Partial<Record<Severity, number>> = {};
  for (const f of got.findings) {
    found[f.severity] = (found[f.severity] ?? 0) + 1;
    await fileFinding(ctx, { area: "checks", journey: plan.id, by: plan.tool ?? `soundcheck ${plan.id}`, ...f });
  }
  const bad = got.findings.filter((f) => atLeast(f.severity, failOn)).length;
  const counts = ORDER.filter((s) => found[s]).map((s) => `${found[s]} ${s}`).join(", ");
  const n = got.findings.length;
  // Found something bad: failed, even if it didn't get through everything. Otherwise unfinished is blocked.
  const said = n ? `${n} ${n === 1 ? got.noun : plural(got.noun)}: ${counts}${bad ? "" : ` (none ${failOn} or worse)`}` : `no ${plural(got.noun)}`;
  return {
    status: bad ? "failed" : got.incomplete ? "blocked" : "passed",
    summary: got.incomplete ? `${said}; ${got.incomplete}` : said,
    findings: n,
    found,
    evidence: got.evidence,
  };
}

async function audit(ctx: RunContext, plan: CheckPlan, dir: string, env: CheckEnv) {
  const cfg = cfgOf(ctx.project, "audit");
  const ap = plan.audit!;
  const r = await runAudit(ctx, cfg, ap, env.ledger, env.spend, env.log);
  const evidence = path.join(dir, "audit.json");
  fs.writeFileSync(
    evidence,
    JSON.stringify({ model: ap.model, verify: ap.verify, audited: r.audited, cached: r.cached, skipped: ap.skipped, stopped: r.stopped, failures: r.failures, candidates: r.candidates }, null, 2),
  );
  const over = ap.skipped.filter((x) => x.why.startsWith("over maxFiles")).length;
  const incomplete = [r.stopped, r.failures.length && `${r.failures.length} file${r.failures.length === 1 ? "" : "s"} not audited (${r.failures[0]}${r.failures.length > 1 ? ", …" : ""})`, over && `${over} files over maxFiles wait for the next run`].filter(Boolean).join("; ");
  return {
    findings: r.findings.map(({ file: _file, line: _line, category: _cat, confirmed: _conf, ...f }) => f),
    evidence: [evidence],
    noun: "vulnerability",
    ...(incomplete ? { incomplete: `audited ${r.audited} files, ${r.cached} unchanged; ${incomplete}` } : {}),
  };
}

const plural = (noun: string) => (noun.endsWith("y") ? `${noun.slice(0, -1)}ies` : `${noun}s`);

const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** Runs a scanner, its output redacted into `log`. Exit code and the output's tail. */
async function scan(cmd: string, cwd: string, log: string): Promise<{ code: number; tail: string }> {
  const proc = start(cmd, cwd, { ...process.env }, log);
  const timer = setTimeout(() => proc.stop(), 15 * 60_000);
  const code = await proc.exited;
  clearTimeout(timer);
  await proc.flushed;
  return { code, tail: proc.tail().trim().split("\n").slice(-3).join(" ").slice(0, 300) };
}

const cvssSeverity = (score: number): Severity => (score >= 9 ? "blocker" : score >= 7 ? "major" : score >= 4 ? "minor" : "note");
const wordSeverity = (w?: string): Severity => ({ critical: "blocker", high: "major", moderate: "minor", medium: "minor", low: "note", info: "note" })[(w ?? "").toLowerCase()] as Severity ?? "minor";

async function dependencies(ctx: RunContext, cfg: Cfg<"dependencies">, bin: string, dir: string) {
  const root = repoRoot(ctx.project);
  const where = path.resolve(root, cfg.path);
  const ignored = new Set(cfg.ignore.map((i) => i.toUpperCase()));
  const skip = (ids: string[]) => ids.some((i) => ignored.has(i.toUpperCase()));
  const findings: Finding[] = [];
  if (bin === "osv-scanner") {
    const report = path.join(dir, "osv-scanner.json");
    const r = await scan(`osv-scanner scan source -r --format json --output-file ${q(report)} ${q(where)}`, root, path.join(dir, "osv-scanner.log"));
    // 0: nothing found; 1: vulnerabilities; 128: no packages to scan.
    if (r.code === 128) return { findings, evidence: [], noun: "advisory" };
    if ((r.code !== 0 && r.code !== 1) || !fs.existsSync(report)) return { status: "failed" as const, summary: `osv-scanner failed (exit ${r.code}): ${r.tail}` };
    const data = JSON.parse(fs.readFileSync(report, "utf8")) as OsvReport;
    for (const res of data.results ?? [])
      for (const pkg of res.packages ?? []) {
        for (const g of pkg.groups ?? []) {
          const ids = [...new Set([...(g.ids ?? []), ...(g.aliases ?? [])])];
          if (skip(ids)) continue;
          const vuln = (pkg.vulnerabilities ?? []).find((v) => g.ids?.includes(v.id));
          const score = Number(g.max_severity);
          const severity = Number.isFinite(score) && g.max_severity ? cvssSeverity(score) : wordSeverity(vuln?.database_specific?.severity);
          const fixed = [...new Set((vuln?.affected ?? []).filter((a) => a.package?.name === pkg.package.name).flatMap((a) => (a.ranges ?? []).flatMap((rg) => (rg.events ?? []).map((e) => e.fixed).filter(Boolean))))] as string[];
          const file = path.relative(root, path.resolve(where, res.source?.path ?? ".")) || ".";
          findings.push({
            title: `${pkg.package.name}@${pkg.package.version}: ${vuln?.summary ?? "known vulnerability"} (${g.ids?.[0] ?? ids[0]})`,
            severity,
            what: `${pkg.package.ecosystem} package ${pkg.package.name} ${pkg.package.version}, from ${file}, has ${ids.join(" / ")}${g.max_severity ? ` (CVSS ${g.max_severity})` : ""}.${fixed.length ? ` Fixed in ${fixed.join(", ")}.` : " No fixed version is listed."}`,
            expected: fixed.length ? `${pkg.package.name} at ${fixed.at(-1)} or later` : undefined,
          });
        }
      }
    return { findings, evidence: [report], noun: "advisory" };
  }
  // npm audit
  if (!fs.existsSync(path.join(where, "package-lock.json"))) return { status: "blocked" as const, summary: `npm audit needs ${path.relative(root, path.join(where, "package-lock.json"))}` };
  const report = path.join(dir, "npm-audit.json");
  const r = await scan(`npm audit --json > ${q(report)}`, where, path.join(dir, "npm-audit.log"));
  let data: NpmAudit;
  try {
    data = JSON.parse(fs.readFileSync(report, "utf8"));
  } catch {
    return { status: "failed" as const, summary: `npm audit failed (exit ${r.code}): ${r.tail}` };
  }
  if (data.error) return { status: "failed" as const, summary: `npm audit failed: ${redact(String(data.error.summary ?? data.error.code ?? "error")).slice(0, 200)}` };
  const seen = new Set<string>();
  for (const [name, v] of Object.entries(data.vulnerabilities ?? {}))
    for (const via of v.via ?? []) {
      if (typeof via === "string") continue;
      const id = via.url?.split("/").pop() ?? String(via.source);
      const key = `${name}:${id}`;
      if (seen.has(key) || skip([id, String(via.source)])) continue;
      seen.add(key);
      const fix = v.fixAvailable && typeof v.fixAvailable === "object" ? ` Fixed by ${v.fixAvailable.name}@${v.fixAvailable.version}${v.fixAvailable.isSemVerMajor ? " (a major version)" : ""}.` : v.fixAvailable ? " npm audit fix can fix it." : " No fix is available.";
      findings.push({
        title: `${name}: ${via.title ?? "known vulnerability"} (${id})`,
        severity: via.cvss?.score ? cvssSeverity(via.cvss.score) : wordSeverity(via.severity),
        what: `npm package ${name} ${via.range ? `(affected: ${via.range}) ` : ""}has ${id}${via.cvss?.score ? ` (CVSS ${via.cvss.score})` : ""}${v.isDirect ? "; it's a direct dependency" : ""}.${fix}${via.url ? ` ${via.url}` : ""}`,
      });
    }
  return { findings, evidence: [report], noun: "advisory" };
}

async function secrets(ctx: RunContext, cfg: Cfg<"secrets">, dir: string) {
  const root = repoRoot(ctx.project);
  const where = path.resolve(root, cfg.path);
  // The project's config (if any) or gitleaks' own, and never what isn't the project's source.
  const own = path.join(where, ".gitleaks.toml");
  const config = path.join(dir, "gitleaks.toml");
  fs.writeFileSync(
    config,
    [
      "[extend]",
      fs.existsSync(own) ? `path = ${JSON.stringify(own)}` : "useDefault = true",
      "",
      "[[allowlists]]",
      'description = "Not the project\'s source: dependencies, Soundcheck\'s own output, git internals"',
      "paths = ['''(^|/)node_modules/''', '''(^|/)\\.soundcheck/''', '''(^|/)\\.git/''']",
      "",
    ].join("\n"),
  );
  const report = path.join(dir, "gitleaks.json");
  const r = await scan(
    `gitleaks dir ${q(where)} --config ${q(config)} --redact --no-banner --log-level warn --report-format json --report-path ${q(report)} --exit-code 1`,
    where,
    path.join(dir, "gitleaks.log"),
  );
  if ((r.code !== 0 && r.code !== 1) || !fs.existsSync(report)) return { status: "failed" as const, summary: `gitleaks failed (exit ${r.code}): ${r.tail}` };
  const leaks = JSON.parse(fs.readFileSync(report, "utf8") || "[]") as GitleaksFinding[];
  const ignore = cfg.ignore.length ? picomatch(cfg.ignore, { dot: true }) : () => false;
  const findings: Finding[] = [];
  for (const l of leaks) {
    const file = path.relative(root, path.resolve(where, l.File));
    if (ignore(file)) continue;
    findings.push({
      title: `Possible secret (${l.RuleID}) in ${file}:${l.StartLine}`,
      severity: "major",
      what: `gitleaks rule ${l.RuleID}: ${l.Description} The value isn't shown: gitleaks redacted it before Soundcheck saw it.`,
      expected: "No secrets in the repository: if it's real, rotate it and load it from the environment or a vault; if it's a test value, list the file in `secrets.ignore` or add it to .gitleaksignore",
    });
  }
  return { findings, evidence: [report], noun: "possible secret" };
}

const isLocal = (host: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?$/.test(host);

/** GET within the target's origin, following its redirects (up to 5) but never off it. */
async function get(base: URL, p: string, follow: boolean): Promise<{ res: Response; url: URL } | { error: string }> {
  let url = new URL(p, base);
  for (let hop = 0; hop < 6; hop++) {
    if (url.origin !== base.origin) return { error: `redirects off the target, to ${url.origin}` };
    let res: Response;
    try {
      res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000), headers: { "user-agent": "soundcheck-security" } });
    } catch (e) {
      return { error: `${url.pathname}: ${(e as Error).message}` };
    }
    const loc = res.headers.get("location");
    if (!follow || res.status < 300 || res.status >= 400 || !loc) return { res, url };
    await res.body?.cancel();
    url = new URL(loc, url);
  }
  return { error: `${p}: too many redirects` };
}

async function headers(ctx: RunContext, cfg: Cfg<"headers">, dir: string) {
  const base = new URL(ctx.target.url);
  const https = base.protocol === "https:";
  const byTitle = new Map<string, Finding>();
  const add = (f: Finding, page: string) => {
    const had = byTitle.get(f.title);
    if (had) had.what = had.what.replace(/ on (.+?)\.$/, (_m, pages) => ` on ${pages}, ${page}.`);
    else byTitle.set(f.title, { ...f, what: `${f.what} on ${page}.`, url: new URL(page, base).toString() });
  };
  if (!https && !isLocal(base.host)) add({ title: "The target is served over plain HTTP", severity: "major", what: `${base.origin} uses http://, so everything sent to it can be read and changed on the way`, expected: "HTTPS, with http:// redirecting to it" }, "/");
  const seen: unknown[] = [];
  for (const page of cfg.pages) {
    const got = await get(base, page, true);
    if ("error" in got) return { status: "blocked" as const, summary: `the target didn't answer: ${got.error}` };
    const h = got.res.headers;
    await got.res.body?.cancel();
    const html = (h.get("content-type") ?? "").includes("text/html");
    const csp = h.get("content-security-policy") ?? "";
    const cookies = h.getSetCookie();
    seen.push({
      page,
      url: got.url.toString(),
      status: got.res.status,
      headers: Object.fromEntries([...h.entries()].filter(([k]) => k !== "set-cookie").map(([k, v]) => [k, redact(v)])),
      // Names and attributes only: a cookie's value is never kept.
      cookies: cookies.map((c) => c.replace(/^([^=]*)=[^;]*/, "$1=[value hidden]")),
    });
    if (https) {
      const hsts = h.get("strict-transport-security");
      const age = Number(/max-age=(\d+)/i.exec(hsts ?? "")?.[1] ?? 0);
      if (!hsts) add({ title: "No Strict-Transport-Security header", severity: "major", what: "Without HSTS a browser can be sent to the http:// site first, where a network attacker can step in", expected: "Strict-Transport-Security: max-age=31536000; includeSubDomains" }, page);
      else if (age < 15_552_000) add({ title: "Strict-Transport-Security max-age is under 180 days", severity: "minor", what: `HSTS max-age is ${age} seconds`, expected: "max-age of at least 15552000 (180 days); 31536000 is usual" }, page);
    }
    if (html) {
      const xfo = (h.get("x-frame-options") ?? "").toUpperCase();
      if (!/frame-ancestors/i.test(csp) && !["DENY", "SAMEORIGIN"].includes(xfo))
        add({ title: "Pages can be framed by any site (clickjacking)", severity: "major", what: "Neither X-Frame-Options nor a CSP frame-ancestors directive stops another site putting this page in a frame", expected: "Content-Security-Policy: frame-ancestors 'self' (or X-Frame-Options: DENY)" }, page);
      if (!csp) add({ title: "No Content-Security-Policy", severity: "minor", what: "With no CSP, any script that gets into the page (XSS) runs with the page's full power", expected: "A Content-Security-Policy that limits where scripts load from" }, page);
    }
    if ((h.get("x-content-type-options") ?? "").toLowerCase() !== "nosniff")
      add({ title: "No X-Content-Type-Options: nosniff", severity: "minor", what: "Browsers may guess a response's type and run something served as text as a script", expected: "X-Content-Type-Options: nosniff" }, page);
    if (html && !h.get("referrer-policy")) add({ title: "No Referrer-Policy", severity: "note", what: "Full URLs, with any tokens in them, can leak to other sites in the Referer header", expected: "Referrer-Policy: strict-origin-when-cross-origin" }, page);
    const powered = h.get("x-powered-by");
    const server = h.get("server") ?? "";
    if (powered || /\d/.test(server)) add({ title: "Responses name the server software and its version", severity: "note", what: `${powered ? `X-Powered-By: ${powered}` : ""}${powered && /\d/.test(server) ? "; " : ""}${/\d/.test(server) ? `Server: ${server}` : ""} tells an attacker what to look up`, expected: "No X-Powered-By, and a Server header without a version" }, page);
    for (const c of cookies) {
      const name = c.split("=")[0].trim();
      const attrs = c.split(";").slice(1).map((a) => a.trim().toLowerCase());
      const has = (a: string) => attrs.some((x) => x === a || x.startsWith(`${a}=`));
      const sameSite = attrs.find((x) => x.startsWith("samesite="))?.split("=")[1];
      const session = /sess|sid|auth|token|jwt|login|remember/i.test(name);
      if (https && !has("secure")) add({ title: `Cookie ${name} isn't Secure`, severity: session ? "major" : "minor", what: `Cookie ${name} can be sent over plain HTTP`, expected: "Secure on every cookie of an HTTPS site" }, page);
      if (session && !has("httponly")) add({ title: `Cookie ${name} isn't HttpOnly`, severity: "major", what: `Cookie ${name} looks like a session cookie, and scripts can read it, so an XSS can steal the session`, expected: "HttpOnly on session cookies" }, page);
      if (sameSite === "none" && !has("secure")) add({ title: `Cookie ${name} is SameSite=None without Secure`, severity: "major", what: `Browsers reject SameSite=None without Secure, or send ${name} cross-site over HTTP`, expected: "SameSite=None only with Secure; Lax or Strict unless it must go cross-site" }, page);
      else if (!sameSite && session) add({ title: `Cookie ${name} has no SameSite`, severity: "minor", what: `Cookie ${name} relies on the browser's default for cross-site requests (CSRF)`, expected: "SameSite=Lax or Strict" }, page);
    }
  }
  const evidence = path.join(dir, "headers.json");
  fs.writeFileSync(evidence, JSON.stringify(seen, null, 2));
  return { findings: [...byTitle.values()], evidence: [evidence], noun: "header issue" };
}

/** Paths a site must not serve, and what their content looks like when it does. */
const EXPOSED: Array<{ path: string; looks: RegExp; severity: Severity; what: string }> = [
  { path: "/.git/HEAD", looks: /^(ref: refs\/|[0-9a-f]{40}\s*$)/, severity: "blocker", what: "the git repository: its whole history and source can be downloaded" },
  { path: "/.git/config", looks: /\[core\]/, severity: "blocker", what: "the git repository's config" },
  { path: "/.env", looks: /^\s*[A-Z][A-Z0-9_]*\s*=/m, severity: "blocker", what: "an environment file, usually with secrets" },
  { path: "/.env.local", looks: /^\s*[A-Z][A-Z0-9_]*\s*=/m, severity: "blocker", what: "an environment file, usually with secrets" },
  { path: "/.env.production", looks: /^\s*[A-Z][A-Z0-9_]*\s*=/m, severity: "blocker", what: "an environment file, usually with secrets" },
  { path: "/.npmrc", looks: /_authToken|registry=/, severity: "blocker", what: "npm's config, which can hold a registry token" },
  { path: "/.aws/credentials", looks: /aws_access_key_id/i, severity: "blocker", what: "AWS credentials" },
  { path: "/.ssh/id_rsa", looks: /BEGIN [A-Z ]*PRIVATE KEY/, severity: "blocker", what: "a private SSH key" },
  { path: "/id_rsa", looks: /BEGIN [A-Z ]*PRIVATE KEY/, severity: "blocker", what: "a private SSH key" },
  { path: "/backup.sql", looks: /CREATE TABLE|INSERT INTO/i, severity: "blocker", what: "a database dump" },
  { path: "/dump.sql", looks: /CREATE TABLE|INSERT INTO/i, severity: "blocker", what: "a database dump" },
  { path: "/actuator/env", looks: /"propertySources"|"activeProfiles"/, severity: "major", what: "Spring Boot's environment endpoint, with configuration and often secrets" },
  { path: "/server-status", looks: /Apache Server Status/i, severity: "major", what: "Apache's status page: clients, URLs and internals" },
  { path: "/phpinfo.php", looks: /phpinfo\(\)|PHP Version/i, severity: "major", what: "phpinfo(): the server's full configuration" },
  { path: "/debug/pprof/", looks: /pprof|goroutine/i, severity: "minor", what: "Go's profiler" },
  { path: "/.DS_Store", looks: /^\u0000\u0000\u0000\u0001Bud1/, severity: "minor", what: "a macOS folder index that lists the site's files" },
];

async function exposed(ctx: RunContext, cfg: Cfg<"exposed">, dir: string) {
  const base = new URL(ctx.target.url);
  const read = async (p: string) => {
    const got = await get(base, p, false);
    if ("error" in got) return got;
    // The first 64 KB is plenty to tell; the body itself is never kept.
    const reader = got.res.body?.getReader();
    let bytes = new Uint8Array(0);
    while (reader && bytes.length < 65_536) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const next = new Uint8Array(bytes.length + value.length);
      next.set(bytes);
      next.set(value, bytes.length);
      bytes = next;
    }
    await reader?.cancel().catch(() => {});
    const text = Buffer.from(bytes).toString("utf8");
    return { status: got.res.status, text, hash: crypto.createHash("sha256").update(text).digest("hex") };
  };
  // What the target says for a path that can't exist: an SPA answers 200 with its index page.
  const notFound = await read(`/soundcheck-${crypto.randomBytes(6).toString("hex")}-not-here`);
  if ("error" in notFound) return { status: "blocked" as const, summary: `the target didn't answer: ${notFound.error}` };
  const servesIt = (r: { status: number; hash: string; text: string }) => r.status >= 200 && r.status < 300 && !(notFound.status < 300 && r.hash === notFound.hash);
  const checked: Array<{ path: string; status: number | string; served: boolean }> = [];
  const findings: Finding[] = [];
  const probes = [...EXPOSED, ...cfg.paths.map((p) => ({ path: p, looks: null as RegExp | null, severity: "major" as Severity, what: "a path the contract says must not be served" }))];
  for (const pr of probes) {
    const r = await read(pr.path);
    if ("error" in r) {
      checked.push({ path: pr.path, status: r.error, served: false });
      continue;
    }
    const served = servesIt(r) && (!pr.looks || pr.looks.test(r.text));
    checked.push({ path: pr.path, status: r.status, served });
    if (served)
      findings.push({
        title: `${pr.path} is served`,
        severity: pr.severity,
        what: `${new URL(pr.path, base)} answers ${r.status} with what looks like ${pr.what}. (Its content isn't kept.)`,
        expected: "404, or no answer",
        url: new URL(pr.path, base).toString(),
      });
  }
  const evidence = path.join(dir, "exposed.json");
  fs.writeFileSync(evidence, JSON.stringify({ notFound: { status: notFound.status }, checked }, null, 2));
  return { findings, evidence: [evidence], noun: "exposed path" };
}

interface OsvReport {
  results?: Array<{
    source?: { path?: string };
    packages?: Array<{
      package: { name: string; version: string; ecosystem: string };
      groups?: Array<{ ids?: string[]; aliases?: string[]; max_severity?: string }>;
      vulnerabilities?: Array<{ id: string; summary?: string; database_specific?: { severity?: string }; affected?: Array<{ package?: { name?: string }; ranges?: Array<{ events?: Array<{ fixed?: string }> }> }> }>;
    }>;
  }>;
}

interface NpmAudit {
  error?: { code?: string; summary?: string };
  vulnerabilities?: Record<
    string,
    {
      isDirect?: boolean;
      fixAvailable?: boolean | { name: string; version: string; isSemVerMajor?: boolean };
      via?: Array<string | { source?: number; title?: string; url?: string; severity?: string; range?: string; cvss?: { score?: number } }>;
    }
  >;
}

interface GitleaksFinding {
  RuleID: string;
  Description: string;
  File: string;
  StartLine: number;
}
