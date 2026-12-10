/**
 * What changed on a target since a journey last passed there, so a journey that covers none of
 * it is not run again.
 *
 * - A target's `version` says which commit it runs: a URL on the target that answers with it
 *   (`{ url, json }`), or `checkout` (it runs the repository as checked out).
 * - A journey's `covers` (its area's and its own) are globs of the source files it exercises.
 * - Its fingerprint hashes its definition, the target, and those files as the target runs them:
 *   at the deployed commit (from git, whatever is checked out), or in the working tree for
 *   `checkout`. A pass on the same fingerprint, younger than `changes.ttl`, makes it `cached`.
 *
 * Soundcheck doesn't guess: a target without `version`, a journey without `covers`, a deployed
 * commit the local repository doesn't have, or a version URL that doesn't answer all mean the
 * journey runs.
 */
import { execFileSync } from "node:child_process";
import picomatch from "picomatch";
import { allowedHosts, hostAllowed } from "./browser.js";
import { jsonPath } from "./checks.js";
import type { Area, Journey } from "./contract.js";
import type { RunContext } from "./context.js";
import { hashOf, treeFiles, type Ledger, type LedgerEntry } from "./ledger.js";
import { repoRoot } from "./runners/automated.js";
import { resolveRef } from "./secrets.js";

export interface Deployed {
  /** git: a commit the local repository has; checkout: the working tree; none: can't tell. */
  mode: "git" | "checkout" | "none";
  /** The full commit, for git. */
  commit?: string;
  /** Why it can't tell, for none. */
  why?: string;
  /** The checkout's HEAD, to compare. */
  head?: string;
}

const git = (root: string, args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });

function headOf(root: string): string | undefined {
  try {
    return git(root, ["rev-parse", "HEAD"]).trim();
  } catch {
    return undefined;
  }
}

/** Which commit the context's target runs. Never throws: a problem means `none`, with why. */
export async function deployedVersion(ctx: RunContext): Promise<Deployed> {
  const v = ctx.target.version;
  const root = repoRoot(ctx.project);
  const head = headOf(root);
  if (!v) return { mode: "none", why: `target "${ctx.target.key}" has no \`version\``, head };
  if (v === "checkout") return { mode: "checkout", head };
  let text: string;
  try {
    const url = new URL(v.url, ctx.target.url);
    if (!/^https?:$/.test(url.protocol) || !hostAllowed(url.host, allowedHosts(ctx))) return { mode: "none", why: `${url.host} is not an allowed host`, head };
    const headers: Record<string, string> = {};
    if (v.token) {
      const t = resolveRef(v.token, ctx.vault).reveal();
      if (v.tokenHeader) headers[v.tokenHeader.toLowerCase()] = t;
      else headers.authorization = `Bearer ${t}`;
    }
    const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { mode: "none", why: `${url.pathname} answered ${res.status}`, head };
    text = await res.text();
  } catch (e) {
    return { mode: "none", why: `the version URL: ${(e as Error).message}`, head };
  }
  let got: unknown = text.trim();
  if (v.json) {
    try {
      const r = jsonPath(JSON.parse(text), v.json);
      if (!r.found) return { mode: "none", why: `the version answer has no ${v.json}`, head };
      got = r.value;
    } catch (e) {
      return { mode: "none", why: `the version answer: ${(e as Error).message}`, head };
    }
  }
  const commit = typeof got === "string" ? got.trim() : "";
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) return { mode: "none", why: `the version answer is not a commit: ${JSON.stringify(got).slice(0, 60)}`, head };
  try {
    return { mode: "git", commit: git(root, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]).trim(), head };
  } catch {
    return { mode: "none", why: `the deployed commit ${commit.slice(0, 12)} isn't in the local repository (git fetch)`, head };
  }
}

/** The files `globs` match at `commit` (paths from `root`), each with its git blob id. */
export function filesAt(root: string, commit: string, globs: string[]): Array<[string, string]> {
  const include = globs.filter((g) => !g.startsWith("!"));
  if (!include.length) return [];
  const match = picomatch(include, { dot: true, ignore: globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1)) });
  const out: Array<[string, string]> = [];
  // From root, ls-tree lists the subtree there, with paths relative to it.
  for (const entry of git(root, ["ls-tree", "-r", "-z", commit]).split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, type, blob] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    if (type === "blob" && match(file)) out.push([file, blob]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * A change's files, from a list with one path per line (as `git diff --name-only` prints them):
 * trimmed, without blank lines or lines starting with #, `./` dropped, each once.
 */
export function readChanged(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.replace(/\\/g, "/").replace(/^\.\//, "")))];
}

export const journeyUnit = (phase: string, area: Area, journey: Journey) => `${phase}:${area.id}/${journey.id}`;

export const coversOf = (area: Area, journey: Journey) => [...(area.covers ?? []), ...(journey.covers ?? [])];

export interface JourneyPlan {
  fingerprint?: string;
  files?: number;
  /** Its last pass on this fingerprint, within the ttl. */
  cached?: LedgerEntry;
  /** Why it isn't cacheable at all. */
  why?: string;
}

const ttlMs = (d: string) => Number(d.slice(0, -1)) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 }[d.slice(-1)] ?? 3_600_000);

/** Whether a journey can be skipped on this target. */
export async function planJourney(ctx: RunContext, phase: string, area: Area, journey: Journey, deployed: Deployed, ledger: Ledger | null, fresh = false): Promise<JourneyPlan> {
  const covers = coversOf(area, journey);
  if (!covers.length) return { why: "no `covers`" };
  if (deployed.mode === "none") return { why: deployed.why };
  const m = ctx.project.master;
  const root = repoRoot(ctx.project);
  const globs = [...covers, ...m.changes.always];
  let files: Array<[string, string]>;
  try {
    files = deployed.mode === "git" ? filesAt(root, deployed.commit!, globs) : treeFiles(root, globs);
  } catch (e) {
    return { why: `reading the covered files: ${(e as Error).message.split("\n")[0]}` };
  }
  const definition = { journey, areaCovers: area.covers ?? [], phase, target: { key: ctx.target.key, url: ctx.target.url }, app: m.app, mode: deployed.mode };
  const fingerprint = hashOf(definition, [], files);
  const unit = journeyUnit(phase, area, journey);
  const last = ledger && !fresh ? await ledger.passed(unit, fingerprint) : undefined;
  const fresh_ = last && Date.now() - Date.parse(last.at) < ttlMs(m.changes.ttl) ? last : undefined;
  return { fingerprint, files: files.length, ...(fresh_ ? { cached: fresh_ } : {}) };
}

/** "3h", "2d": how long ago. */
export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
}
