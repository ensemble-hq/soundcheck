/**
 * Findings: what a run reports for people to look at. Soundcheck files findings; it never fixes
 * anything. Each goes to the run's findings.jsonl, and also to GitHub issues when the contract
 * says so (one issue per distinct title per journey per run, labelled, carrying the run tag).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RunContext } from "./context.js";
import { redact, resolveRef } from "./secrets.js";

export type Severity = "blocker" | "major" | "minor" | "note";

const SEVERITY_RANK: Record<Severity, number> = { blocker: 4, major: 3, minor: 2, note: 1 };

export function maxSeverity(a: Severity, b?: Severity): Severity {
  if (!b) return a;
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

export interface Finding {
  title: string;
  severity: Severity;
  cases?: string[];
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
}

export interface Filed extends Finding {
  run: string;
  at: string;
  issue?: string;
}

const seen = new Map<string, Set<string>>();

const clean = (v: unknown): unknown => (typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map(clean) : v);

export async function fileFinding(ctx: RunContext, f: Finding): Promise<Filed> {
  const out = Object.fromEntries(Object.entries({ ...f, run: ctx.run, at: new Date().toISOString() }).map(([k, v]) => [k, clean(v)])) as unknown as Filed;
  const runSeen = seen.get(ctx.run) ?? new Set<string>();
  seen.set(ctx.run, runSeen);
  const key = `${out.area}/${out.journey}/${out.title}`.toLowerCase();
  const dup = runSeen.has(key);
  runSeen.add(key);
  const cfg = ctx.project.master.findings;
  if (cfg.kind === "github-issues" && !dup) {
    try {
      out.issue = await openIssue(ctx, cfg, out);
    } catch (e) {
      out.issue = `not filed: ${(e as Error).message}`;
    }
  }
  fs.appendFileSync(path.join(ctx.outDir, "findings.jsonl"), JSON.stringify(out) + "\n");
  return out;
}

export function readFindings(outDir: string): Filed[] {
  const f = path.join(outDir, "findings.jsonl");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Filed);
}

async function openIssue(ctx: RunContext, cfg: { repo: string; label: string; token?: string }, f: Filed): Promise<string> {
  const casesLine = f.cases?.length ? ` · cases ${f.cases.join(", ")}` : "";
  const titlePrefix = f.cases?.length ? `[${f.cases.join(", ")}] ` : "";
  const body = [
    `**${f.severity}** · ${[f.area, f.journey].filter(Boolean).join(" / ")}${f.step !== undefined ? ` · step ${f.step + 1}` : ""}${f.account ? ` · as ${f.account}` : ""}${casesLine}`,
    "",
    f.what,
    f.expected ? `\n**Expected:** ${f.expected}` : "",
    f.steps?.length ? `\n**Steps**\n${f.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}` : "",
    f.url ? `\n**Page:** ${f.url}` : "",
    f.evidence?.length ? `\n**Evidence** (on the machine that ran it)\n${f.evidence.map((e) => `- \`${path.relative(ctx.project.dir, e)}\``).join("\n")}` : "",
    `\nRun \`${f.run}\`${f.by ? `, reported by ${f.by}` : ""}. Filed by Soundcheck.`,
  ].join("\n");
  const payload = { title: `[${f.severity}] ${titlePrefix}${f.title}`, body, labels: [cfg.label, `severity:${f.severity}`] };
  const token = cfg.token ? resolveRef(cfg.token, ctx.vault).reveal() : process.env.GITHUB_TOKEN;
  if (token) {
    const res = await fetch(`https://api.github.com/repos/${cfg.repo}/issues`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return ((await res.json()) as { html_url: string }).html_url;
  }
  return execFileSync("gh", ["api", `repos/${cfg.repo}/issues`, "--input", "-", "--jq", ".html_url"], { input: JSON.stringify(payload), encoding: "utf8" }).trim();
}
