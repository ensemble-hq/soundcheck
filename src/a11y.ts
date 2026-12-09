/**
 * Accessibility: axe-core on the app's pages as explore and spec steps visit them. It costs a
 * second or so per page and no model tokens.
 *
 * - Only the target's own pages (its host and `hosts`), never an integration's.
 * - Explore steps check after each action, so every page an agent sees is checked. Specs aren't
 *   driven by Soundcheck: a page is checked once it settles after a navigation, so one a test
 *   leaves at once may be missed, and the page a test ends on always is.
 * - Each page once per run, across every step and every spec process: pages are told apart by
 *   their path with ids taken out (`/projects/42/edit` is `/projects/:id/edit`), and a page is
 *   claimed with a folder under the run's a11y/ once it has been checked.
 * - Each problem (an axe rule on a page) is a finding, named across runs by the rule and the page,
 *   so it is filed once and a GitHub issue isn't opened twice.
 * - What is kept: the rule, how many elements, the first few elements' selectors and axe's summary.
 *   Never the page's HTML. Values in password fields and anything shaped like a secret are taken
 *   out first.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { RunContext } from "./context.js";
import type { Accessibility } from "./contract.js";
import { fileFinding, type Severity } from "./findings.js";
import { passwordValues, scrub } from "./pageview.js";
import { redact } from "./secrets.js";

export interface A11yWhere {
  area?: string;
  journey?: string;
  step?: number;
  account?: string;
  /** Where the evidence goes: the step's folder. */
  dir: string;
}

export interface A11yViolation {
  rule: string;
  impact: "minor" | "moderate" | "serious" | "critical" | null;
  help: string;
  description: string;
  helpUrl: string;
  /** How many elements break it. */
  count: number;
  /** The first few: a selector for each, and what axe says is wrong. */
  nodes: Array<{ target: string; summary: string }>;
}

export interface A11yResult {
  /** Pages checked by this step. */
  pages: number;
  /** Problems found (rule × page). */
  violations: number;
  /** The worst finding's severity. */
  worst?: Severity;
  /** The step should fail: something at or above `failOn`. */
  failed: boolean;
  /** One line for the step's summary, when there is something to say. */
  summary?: string;
  /** Why pages couldn't be checked, when they couldn't. */
  error?: string;
}

const RANK: Record<Severity, number> = { blocker: 4, major: 3, minor: 2, note: 1 };

/** axe's impact as a finding's severity. */
export const severityOf = (impact: A11yViolation["impact"]): Severity => (impact === "critical" || impact === "serious" ? "major" : impact === "moderate" ? "minor" : "note");

/**
 * A page's path with its ids taken out: numbers, UUIDs, long hex, and slugs carrying the run tag.
 * The query and fragment are dropped.
 */
export function pageKey(url: string, run?: string): string {
  const u = new URL(url);
  const tag = run?.toLowerCase();
  const segs = u.pathname.split("/").map((s) => {
    const d = decodeURIComponent(s).toLowerCase();
    if (!d) return s;
    if (/^\d+$/.test(d)) return ":id";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(d)) return ":id";
    if (/^[0-9a-f]{12,}$/.test(d)) return ":id";
    if (tag && d.includes(tag)) return ":tagged";
    // Long tokens mixing letters and digits (cuid, nanoid, ulid).
    if (d.length >= 16 && /\d/.test(d) && /[a-z]/.test(d) && /^[a-z0-9_-]+$/.test(d) && !d.includes("-")) return ":id";
    return s;
  });
  return segs.join("/") || "/";
}

let source: string | null = null;
let sourceError: string | null = null;
/** axe-core's browser script, from the project's (or Soundcheck's) node_modules. */
export function axeSource(from = process.cwd()): string {
  if (source) return source;
  if (sourceError) throw new Error(sourceError);
  for (const base of [path.join(from, "noop.js"), import.meta.url]) {
    try {
      const file = createRequire(base).resolve("axe-core/axe.min.js");
      source = fs.readFileSync(file, "utf8");
      return source;
    } catch {}
  }
  sourceError = 'accessibility checks need the "axe-core" package: npm i -D axe-core';
  throw new Error(sourceError);
}

const onTarget = (ctx: RunContext, url: string) => {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    const hosts = [new URL(ctx.target.url).host, ...ctx.target.hosts];
    return hosts.some((h) => (h.startsWith("*.") ? u.host.endsWith(h.slice(1)) : u.host === h));
  } catch {
    return false;
  }
};

const claimDir = (ctx: RunContext) => path.join(ctx.outDir, "a11y");
const claimOf = (ctx: RunContext, key: string) => path.join(claimDir(ctx), crypto.createHash("sha256").update(key).digest("hex").slice(0, 16));
const claimed = (ctx: RunContext) => {
  try {
    return fs.readdirSync(claimDir(ctx)).length;
  } catch {
    return 0;
  }
};

/** Runs axe on the page as it is now. Throws when the page goes away in the middle. */
export async function axeRun(page: Page, cfg: Accessibility, src: string): Promise<{ version: string; violations: A11yViolation[] }> {
  const has = await page.evaluate("typeof window.axe === 'object' && typeof window.axe.run === 'function'");
  if (!has) await page.evaluate(src);
  const context = cfg.exclude.length ? { exclude: cfg.exclude.map((s) => [s]) } : "document";
  const options = {
    runOnly: { type: "tag", values: cfg.tags },
    rules: Object.fromEntries(cfg.disable.map((r) => [r, { enabled: false }])),
    resultTypes: ["violations"],
    iframes: false,
  };
  // A string, not a function, so no bundler helper finds its way into the page.
  const expr = `window.axe.run(${context === "document" ? "document" : JSON.stringify(context)}, ${JSON.stringify(options)}).then((r) => ({
    version: window.axe.version,
    violations: r.violations.map((v) => ({
      rule: v.id, impact: v.impact || null, help: v.help, description: v.description, helpUrl: v.helpUrl, count: v.nodes.length,
      nodes: v.nodes.slice(0, 5).map((n) => ({ target: [].concat(n.target).flat().join(" "), summary: String(n.failureSummary || "").slice(0, 500) })),
    })),
  }))`;
  return (await page.evaluate(expr)) as { version: string; violations: A11yViolation[] };
}

export interface A11yWatch {
  /** Checks the page as it is now, if it is a page not yet checked this run. */
  check(): Promise<void>;
  /** Stops watching (checking the last page) and says what was found. */
  done(): Promise<A11yResult>;
}

/**
 * Checks each new page `page` shows until `done()`. With `follow` (a spec, which Soundcheck doesn't
 * drive), it checks after each navigation, if the page is still there once loaded; without (an
 * explore step), the runner calls `check()` after each action. Null when the contract has no
 * `accessibility`.
 */
export function watchA11y(ctx: RunContext, page: Page, where: A11yWhere, o: { follow?: boolean } = {}): A11yWatch | null {
  const cfg = ctx.project.master.accessibility;
  if (!cfg) return null;
  let src: string;
  try {
    src = axeSource(ctx.project.dir);
  } catch (e) {
    const error = (e as Error).message;
    return { check: async () => {}, done: async () => ({ pages: 0, violations: 0, failed: false, summary: `Accessibility not checked: ${error}.`, error }) };
  }
  let pages = 0;
  let violations = 0;
  let worst: Severity | undefined;
  let error: string | undefined;
  let n = 0;
  let chain = Promise.resolve();
  let closed = false;

  /** A page of the app not yet checked this run, with room left for it. */
  const due = (url: string) => onTarget(ctx, url) && !fs.existsSync(claimOf(ctx, pageKey(url, ctx.run))) && claimed(ctx) < cfg.pages;
  const check = async (seen?: string) => {
    if (closed || page.isClosed() || !due(seen ?? page.url())) return;
    await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(300);
    const url = page.url();
    // Following navigations: the page moved on before it settled; its own event checks the next one.
    if (seen && url !== seen) return;
    if (!due(url)) return;
    const key = pageKey(url, ctx.run);
    const claim = claimOf(ctx, key);
    let r: Awaited<ReturnType<typeof axeRun>>;
    let secrets: string[];
    try {
      r = await axeRun(page, cfg, src);
      secrets = await passwordValues(page);
    } catch (e) {
      // The page went on before axe finished: it is checked when it comes back.
      if (!page.isClosed() && !/context was destroyed|navigat|Target closed|has been closed/i.test((e as Error).message)) error = (e as Error).message.split("\n")[0];
      return;
    }
    try {
      fs.mkdirSync(claimDir(ctx), { recursive: true });
      fs.mkdirSync(claim);
    } catch {
      return; // Another step (or spec process) checked it first.
    }
    const clean = (t: string) => redact(scrub(t, secrets));
    const found = r.violations.map((v) => ({ ...v, help: clean(v.help), nodes: v.nodes.map((x) => ({ target: clean(x.target), summary: clean(x.summary) })) }));
    pages++;
    const file = path.join(where.dir, `a11y-${String(++n).padStart(2, "0")}.json`);
    fs.mkdirSync(where.dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ url: clean(url), page: key, axe: r.version, tags: cfg.tags, violations: found }, null, 2));
    fs.writeFileSync(path.join(claim, "page.json"), JSON.stringify({ page: key, violations: found.length, evidence: file }));
    for (const v of found) {
      const severity = severityOf(v.impact);
      violations++;
      if (!worst || RANK[severity] > RANK[worst]) worst = severity;
      const eg = v.nodes[0];
      await fileFinding(ctx, {
        title: `Accessibility: ${v.help} (${key})`,
        severity,
        what: `${v.count} element${v.count === 1 ? "" : "s"} on ${key} fail axe rule ${v.rule} (${v.impact ?? "no impact given"}).${eg ? ` For example \`${eg.target}\`: ${eg.summary.split("\n").slice(0, 3).join(" ")}` : ""}`,
        expected: `${v.description} ${v.helpUrl}`,
        area: where.area,
        journey: where.journey,
        step: where.step,
        account: where.account,
        url: clean(url),
        evidence: [file],
        by: `axe-core ${r.version}`,
        fingerprint: `a11y:${v.rule}:${key}`,
      });
    }
  };
  const queue = (seen?: string) => {
    const next = () => check(seen);
    chain = chain.then(next, next).catch(() => {});
    return chain;
  };
  const onNav = (frame: { parentFrame(): unknown; url(): string }) => {
    if (!frame.parentFrame()) void queue(frame.url());
  };
  if (o.follow ?? true) {
    page.on("framenavigated", onNav);
    // The page the test starts on, if it is already showing one.
    if (onTarget(ctx, page.url())) void queue(page.url());
  }

  return {
    check: () => queue(),
    async done() {
      if (!closed) {
        page.off("framenavigated", onNav);
        void queue();
        await chain;
        closed = true;
      }
      const failed = cfg.failOn !== "never" && !!worst && RANK[worst] >= RANK[cfg.failOn];
      const summary = violations
        ? `Accessibility: ${violations} issue${violations === 1 ? "" : "s"} on ${pages} page${pages === 1 ? "" : "s"}${failed ? `, at ${cfg.failOn} or worse` : ""}.`
        : error
          ? `Accessibility not fully checked: ${error}.`
          : undefined;
      return { pages, violations, ...(worst ? { worst } : {}), failed, ...(summary ? { summary } : {}), ...(error ? { error } : {}) };
    },
  };
}
