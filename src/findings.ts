/**
 * Findings: what a run reports for people to look at. Soundcheck files findings; it never fixes
 * anything. Each goes to the run's findings.jsonl, and also to GitHub issues when the contract
 * says so (labelled, carrying the run tag).
 *
 * Every finding has a fingerprint that names it across runs (its own, like the audit's, or one
 * from its area, journey and title). Within a run, a finding is filed once. With GitHub issues,
 * one that already has an open issue (its fingerprint is in the issue's body) isn't opened again:
 * the finding links to it, marked `known`. SOUNDCHECK_GITHUB_API points at GitHub Enterprise.
 *
 * A finding for a step that carries `cases` (IDs from the project's own test plan) has a title
 * that starts with them (`D-01, D-02: …`), and its issue lists them.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { RunContext } from "./context.js";
import type { Severity as SeverityEnum } from "./contract.js";
import { redact, resolveRef } from "./secrets.js";

export type Severity = z.infer<typeof SeverityEnum>;

/** Worst first. */
export const SEVERITIES: readonly Severity[] = ["blocker", "major", "minor", "note"];
/** Whether `s` is `floor` or worse. */
export const atLeast = (s: Severity, floor: Severity) => SEVERITIES.indexOf(s) <= SEVERITIES.indexOf(floor);
/** `s`, raised to `floor` when it is lower. */
export const raise = (s: Severity, floor?: Severity): Severity => (floor && !atLeast(s, floor) ? floor : s);

export interface Finding {
  title: string;
  severity: Severity;
  what: string;
  expected?: string;
  steps?: string[];
  area?: string;
  journey?: string;
  step?: number;
  account?: string;
  url?: string;
  evidence?: string[];
  by?: string;
  /** IDs of the cases (from the project's own test plan) the step carries: the title starts with them. */
  cases?: string[];
  /**
   * Names the finding across runs: the same problem found again has the same fingerprint, so it
   * isn't filed twice. Default: from its area, journey and title.
   */
  fingerprint?: string;
}

export interface Filed extends Finding {
  run: string;
  at: string;
  fingerprint: string;
  issue?: string;
  /** It already had an open issue, from an earlier run. */
  known?: boolean;
}

const seen = new Map<string, Set<string>>();

const clean = (v: unknown): unknown => (typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map(clean) : v);

export async function fileFinding(ctx: RunContext, finding: Finding): Promise<Filed> {
  const f = withCases(finding);
  const out = Object.fromEntries(Object.entries({ ...f, run: ctx.run, at: new Date().toISOString(), fingerprint: fingerprintOf(f) }).map(([k, v]) => [k, clean(v)])) as unknown as Filed;
  const runSeen = seen.get(ctx.run) ?? new Set<string>();
  seen.set(ctx.run, runSeen);
  const dup = runSeen.has(out.fingerprint);
  runSeen.add(out.fingerprint);
  const cfg = ctx.project.master.findings;
  if (cfg.kind === "github-issues" && !dup) {
    try {
      const open = await openIssues(ctx, cfg);
      const had = open.get(out.fingerprint);
      if (had) Object.assign(out, { issue: had, known: true });
      else {
        out.issue = await openIssue(ctx, cfg, out);
        open.set(out.fingerprint, out.issue);
      }
    } catch (e) {
      out.issue = `not filed: ${(e as Error).message}`;
    }
  }
  fs.appendFileSync(path.join(ctx.outDir, "findings.jsonl"), JSON.stringify(out) + "\n");
  try {
    ctx.onFinding?.(out);
  } catch {}
  return out;
}

/** The finding with its title starting with its cases, once. */
function withCases(f: Finding): Finding {
  const cases = f.cases?.filter(Boolean);
  if (!cases?.length) {
    const { cases: _, ...rest } = f;
    return rest;
  }
  const prefix = `${cases.join(", ")}: `;
  return { ...f, cases, title: f.title.startsWith(prefix) ? f.title : `${prefix}${f.title}` };
}

/** The finding's fingerprint: a short hash of its own, or of its area, journey and title. */
export function fingerprintOf(f: Finding): string {
  const basis = f.fingerprint ?? `${f.area ?? ""}/${f.journey ?? ""}/${f.title.toLowerCase().replace(/\s+/g, " ").trim()}`;
  return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

const MARK = /<!-- soundcheck:fingerprint=([0-9a-f]{16}) -->/;
const api = () => (process.env.SOUNDCHECK_GITHUB_API ?? "https://api.github.com").replace(/\/+$/, "");
const openByRun = new Map<string, Promise<Map<string, string>>>();

/** Open issues with the findings label, by fingerprint: read once per run. */
function openIssues(ctx: RunContext, cfg: { repo: string; label: string; token?: string }): Promise<Map<string, string>> {
  const key = `${ctx.run}:${cfg.repo}`;
  if (!openByRun.has(key))
    openByRun.set(
      key,
      (async () => {
        const out = new Map<string, string>();
        const token = cfg.token ? resolveRef(cfg.token, ctx.vault).reveal() : process.env.GITHUB_TOKEN;
        const q = `state=open&labels=${encodeURIComponent(cfg.label)}&per_page=100`;
        let issues: Array<{ html_url: string; body?: string | null }> = [];
        if (token) {
          for (let page = 1; page <= 10; page++) {
            const res = await fetch(`${api()}/repos/${cfg.repo}/issues?${q}&page=${page}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
            if (!res.ok) throw new Error(`GitHub answered ${res.status} listing issues`);
            const got = (await res.json()) as typeof issues;
            issues.push(...got);
            if (got.length < 100) break;
          }
        } else
          issues = execFileSync("gh", ["api", "--paginate", `repos/${cfg.repo}/issues?${q}`, "--jq", ".[] | {html_url, body}"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l));
        for (const i of issues) {
          const m = MARK.exec(i.body ?? "");
          if (m && !out.has(m[1])) out.set(m[1], i.html_url);
        }
        return out;
      })(),
    );
  return openByRun.get(key)!;
}

export function readFindings(outDir: string): Filed[] {
  const f = path.join(outDir, "findings.jsonl");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Filed);
}

async function openIssue(ctx: RunContext, cfg: { repo: string; label: string; token?: string }, f: Filed): Promise<string> {
  const body = [
    `**${f.severity}** · ${[f.area, f.journey].filter(Boolean).join(" / ")}${f.step !== undefined ? ` · step ${f.step + 1}` : ""}${f.account ? ` · as ${f.account}` : ""}`,
    f.cases?.length ? `\n**Cases:** ${f.cases.join(", ")}` : "",
    "",
    f.what,
    f.expected ? `\n**Expected:** ${f.expected}` : "",
    f.steps?.length ? `\n**Steps**\n${f.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}` : "",
    f.url ? `\n**Page:** ${f.url}` : "",
    f.evidence?.length ? `\n**Evidence** (on the machine that ran it)\n${f.evidence.map((e) => `- \`${path.relative(ctx.project.dir, e)}\``).join("\n")}` : "",
    `\nRun \`${f.run}\`${f.by ? `, reported by ${f.by}` : ""}. Filed by Soundcheck.`,
    `<!-- soundcheck:fingerprint=${f.fingerprint} -->`,
  ].join("\n");
  const payload = { title: `[${f.severity}] ${f.title}`, body, labels: [cfg.label, `severity:${f.severity}`] };
  const token = cfg.token ? resolveRef(cfg.token, ctx.vault).reveal() : process.env.GITHUB_TOKEN;
  if (token) {
    const res = await fetch(`${api()}/repos/${cfg.repo}/issues`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return ((await res.json()) as { html_url: string }).html_url;
  }
  return execFileSync("gh", ["api", `repos/${cfg.repo}/issues`, "--input", "-", "--jq", ".html_url"], { input: JSON.stringify(payload), encoding: "utf8" }).trim();
}
