/**
 * Preflight: what a run can find out for nothing before it spends anything (model tokens, browser
 * minutes, emails). It runs once, before the first phase that needs the target, and checks only
 * what the selected journeys and checks need:
 *
 * - each target their browser steps open answers (its `health` path, or its URL; any answer below
 *   500), and which commit it runs (its `version`); the headers and exposed checks need the default
 *   target to answer too;
 * - the key of each model they use can be read (values never leave the vault);
 * - a browser starts, when a journey has explore or spec steps;
 * - axe-core is there, when the contract has `accessibility` (a warning: nothing is blocked);
 * - each account's saved session still works: with `sessions: renew` (the default) one that
 *   doesn't is signed in again, when its sign-in needs no person.
 *
 * A problem blocks only what depends on it: a target that is down blocks the browser journeys and
 * the checks on it; an unreadable key, the steps that use that model; an expired session, that account's
 * journeys. Each says why, so the fix is plain (`soundcheck setup <account>`, a key to set).
 */
import fs from "node:fs";
import { chromium } from "@playwright/test";
import { axeSource } from "./a11y.js";
import { allowedHosts, hostAllowed, openSession, saveSession } from "./browser.js";
import { deployedVersion, type Deployed } from "./changes.js";
import { statePath, type RunContext } from "./context.js";
import type { Area, Journey, Master, PhaseId, Step, StepKind } from "./contract.js";
import type { Project } from "./load.js";
import { modelOverridden } from "./models/index.js";
import { auditModel } from "./runners/audit.js";
import { resolveRef } from "./secrets.js";
import { signInApp } from "./signin.js";

/** What a run is about to do: the journeys and the security checks it selected. */
export interface Work {
  journeys: Array<{ phase: PhaseId; area: Area; journey: Journey }>;
  checks: string[];
  /** Only these kinds of step run (`--only`). Default: all. */
  kinds?: StepKind[];
}

export interface PreflightCheck {
  /** target:<key>, model:<key>, browser, accessibility, session:<account>. */
  id: string;
  /** renewed: the session had expired and was signed in again. warning: worth knowing, blocks nothing. */
  status: "ok" | "renewed" | "warning" | "failed";
  summary: string;
}

export interface PreflightResult {
  checks: PreflightCheck[];
  ms: number;
  /** What each target runs, as found. */
  deployed: Record<string, Deployed>;
  /** Why a journey on target `target` can't run, or null. */
  blockJourney(target: string, journey: Journey): string | null;
  /** Why a security check can't run, or null. */
  blockCheck(check: string): string | null;
}

const kindOf = (s: Step): StepKind => ("spec" in s ? "spec" : "explore" in s ? "explore" : "script" in s ? "script" : "api" in s ? "api" : "suite" in s ? "suite" : "manual");
/** The steps of `j` that will run. */
const stepsOf = (j: Journey, kinds?: StepKind[]) => (kinds ? j.steps.filter((s) => kinds.includes(kindOf(s))) : j.steps);
const usesBrowser = (j: Journey, kinds?: StepKind[]) => stepsOf(j, kinds).some((s) => "explore" in s || "spec" in s);

/** The models a journey's steps use: each explore step's, and its judge's when it has prose to judge. */
export function journeyModels(m: Master, j: Journey, kinds?: StepKind[]): string[] {
  const out = new Set<string>();
  for (const s of stepsOf(j, kinds)) {
    if (!("explore" in s)) continue;
    const e = s.explore;
    out.add(e.model);
    const prose = e.expect.some((x) => typeof x === "string");
    const judge = e.judge === false || (m.judge === false && !e.judge) ? null : (e.judge?.model ?? (m.judge ? m.judge.model : undefined) ?? e.model);
    if (prose && judge) out.add(judge);
  }
  return [...out];
}

/** Whether a model's key (and base URL, when it is a reference) can be read. Null when it can. */
export function modelKeyProblem(ctx: RunContext, key: string): string | null {
  const model = ctx.project.master.models[key];
  if (!model) return `no model "${key}"`;
  // Models given in code (useModel: tests, an embedding app) bring their own keys.
  if (modelOverridden()) return null;
  try {
    if (model.baseUrl) resolveRef(model.baseUrl, ctx.vault);
    if (model.apiKey) resolveRef(model.apiKey, ctx.vault);
    else if (model.provider === "anthropic" && !process.env.ANTHROPIC_API_KEY) return "ANTHROPIC_API_KEY is not set (or give the model an `apiKey`)";
    return null;
  } catch (e) {
    return (e as Error).message.split("\n")[0];
  }
}

/** Whether the target answers. Null when it does. */
async function reach(ctx: RunContext): Promise<{ problem: string | null; said: string }> {
  const h = ctx.target.health;
  let url: URL;
  try {
    url = new URL(h ?? ctx.target.url, ctx.target.url);
  } catch {
    return { problem: `\`health\` isn't a URL or a path: ${h}`, said: "" };
  }
  if (!hostAllowed(url.host, allowedHosts(ctx))) return { problem: `\`health\` is on ${url.host}, which isn't an allowed host`, said: "" };
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 500) return { problem: `${url.origin}${url.pathname} answered ${res.status}`, said: String(res.status) };
    return { problem: null, said: String(res.status) };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    const why = err.name === "TimeoutError" ? "no answer in 15s" : (err.cause?.code ?? err.cause?.message ?? err.message);
    return { problem: `${url.origin} can't be reached: ${why}`, said: "" };
  }
}

/** Whether `account`'s saved session is still signed in on `ctx`'s target. */
async function sessionWorks(ctx: RunContext, account: string, path_: string | undefined): Promise<boolean> {
  const s = ctx.project.master.app.signIn;
  if (s.kind === "none" || s.kind === "human-once") return true;
  const session = await openSession(ctx, account);
  try {
    const page = session.page;
    await page.goto(new URL(path_ ?? "/", ctx.target.url).toString(), { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    const login = new URL(s.url, ctx.target.origin).pathname;
    if (new URL(page.url()).pathname.startsWith(login)) return false;
    if (s.kind === "password-form" && (await page.locator(s.fields.password).first().isVisible().catch(() => false))) return false;
    return true;
  } finally {
    await session.close();
  }
}

export async function preflight(project: Project, work: Work, contextFor: (target?: string) => RunContext, log: (l: string) => void): Promise<PreflightResult | null> {
  const cfg = project.master.preflight;
  if (cfg === false) return null;
  const m = project.master;
  const t0 = Date.now();
  const base = contextFor();
  const checks: PreflightCheck[] = [];
  const add = (c: PreflightCheck) => {
    checks.push(c);
    log(`    ${{ ok: "✓", renewed: "↻", warning: "!", failed: "✗" }[c.status]} ${c.id}: ${c.summary}`);
  };

  // What the work needs.
  const targets = new Map<string, RunContext>();
  const models = new Set<string>();
  const accounts = new Map<string, RunContext>();
  let browser = false;
  for (const { journey } of work.journeys) {
    for (const k of journeyModels(m, journey, work.kinds)) models.add(k);
    // Journeys that open the target in a browser. Script and api steps find out for themselves.
    if (!usesBrowser(journey, work.kinds)) continue;
    const ctx = contextFor(journey.target);
    targets.set(ctx.target.key, ctx);
    browser = true;
    if (journey.as && !accounts.has(journey.as)) accounts.set(journey.as, ctx);
  }
  if (work.checks.some((c) => c === "headers" || c === "exposed")) targets.set(base.target.key, base);
  const audit = work.checks.includes("audit") ? m.security?.audit : undefined;
  if (audit) {
    models.add(auditModel(project, audit));
    if (audit.verify) models.add(audit.verify.model);
  }
  if (!targets.size && !models.size) return null;
  log("  Preflight");

  const down = new Map<string, string>();
  const deployed: Record<string, Deployed> = {};
  for (const [key, ctx] of targets) {
    const r = await reach(ctx);
    if (r.problem) {
      down.set(key, `target "${key}" is down: ${r.problem}`);
      add({ id: `target:${key}`, status: "failed", summary: r.problem });
      continue;
    }
    const d = await deployedVersion(ctx);
    deployed[key] = d;
    const runs = d.mode === "git" ? `, runs ${d.commit!.slice(0, 9)}${d.head && d.head !== d.commit ? ` (the checkout is at ${d.head.slice(0, 9)})` : ""}` : d.mode === "checkout" ? ", runs the checkout" : ctx.target.version ? `; can't tell what it runs: ${d.why}` : "";
    add({ id: `target:${key}`, status: "ok", summary: `${ctx.target.url} answered ${r.said}${runs}` });
  }

  const badModel = new Map<string, string>();
  for (const key of models) {
    const p = modelKeyProblem(base, key);
    if (p) {
      badModel.set(key, `model "${key}": ${p}`);
      add({ id: `model:${key}`, status: "failed", summary: p });
    } else add({ id: `model:${key}`, status: "ok", summary: `${m.models[key].provider} ${m.models[key].model}: key readable` });
  }

  let noBrowser: string | null = null;
  if (browser) {
    try {
      const b = await chromium.launch({ headless: true });
      await b.close();
      add({ id: "browser", status: "ok", summary: "Chromium starts" });
    } catch (e) {
      noBrowser = `the browser doesn't start: ${(e as Error).message.split("\n")[0]} (npx playwright install chromium)`;
      add({ id: "browser", status: "failed", summary: noBrowser });
    }
    if (m.accessibility) {
      try {
        axeSource(project.dir);
        add({ id: "accessibility", status: "ok", summary: "axe-core is installed" });
      } catch (e) {
        add({ id: "accessibility", status: "warning", summary: `${(e as Error).message}; pages won't be checked` });
      }
    }
  }

  const badSession = new Map<string, string>();
  const s = m.app.signIn;
  if (cfg.sessions !== "off" && s.kind !== "none" && !noBrowser) {
    for (const [account, ctx] of accounts) {
      if (down.has(ctx.target.key)) continue;
      const file = statePath(ctx, account);
      const saved = fs.existsSync(file);
      if (s.kind === "human-once") {
        if (saved) add({ id: `session:${account}`, status: "ok", summary: "saved (a person's sign-in: not tested)" });
        else {
          badSession.set(account, `no saved session for ${account}: soundcheck setup --human ${account}`);
          add({ id: `session:${account}`, status: "failed", summary: `no saved session: soundcheck setup --human ${account}` });
        }
        continue;
      }
      let works = false;
      let why = saved ? "the saved session is signed out" : "no saved session";
      try {
        works = saved && (await sessionWorks(ctx, account, cfg.sessionPath));
      } catch (e) {
        why = `the session couldn't be tested: ${(e as Error).message.split("\n")[0]}`;
      }
      if (works) {
        add({ id: `session:${account}`, status: "ok", summary: "signed in" });
        continue;
      }
      if (cfg.sessions === "check") {
        badSession.set(account, `${account}: ${why}: soundcheck setup ${account}`);
        add({ id: `session:${account}`, status: "failed", summary: `${why}: soundcheck setup ${account}` });
        continue;
      }
      // Renew: sign in again from the saved state, so the integrations' sessions in it are kept.
      const session = await openSession(ctx, account).catch((e: Error) => e);
      if (session instanceof Error) {
        badSession.set(account, `${account}: ${why}, and the browser didn't start: ${session.message.split("\n")[0]}`);
        add({ id: `session:${account}`, status: "failed", summary: badSession.get(account)! });
        continue;
      }
      try {
        await signInApp(ctx, session.page, account);
        await saveSession(ctx, account, session.context);
        add({ id: `session:${account}`, status: "renewed", summary: `${why}; signed in again and saved` });
      } catch (e) {
        const msg = `${why}, and signing in again failed: ${(e as Error).message.split("\n")[0]}`;
        badSession.set(account, `${account}: ${msg}`);
        add({ id: `session:${account}`, status: "failed", summary: msg });
      } finally {
        await session.close();
      }
    }
  }

  return {
    checks,
    ms: Date.now() - t0,
    deployed,
    blockJourney(target, journey) {
      for (const k of journeyModels(m, journey, work.kinds)) if (badModel.has(k)) return badModel.get(k)!;
      if (usesBrowser(journey, work.kinds)) {
        if (down.has(target)) return down.get(target)!;
        if (noBrowser) return noBrowser;
        if (journey.as && badSession.has(journey.as)) return badSession.get(journey.as)!;
      }
      return null;
    },
    blockCheck(check) {
      if ((check === "headers" || check === "exposed") && down.has(base.target.key)) return down.get(base.target.key)!;
      if (check === "audit" && audit) for (const k of [auditModel(project, audit), ...(audit.verify ? [audit.verify.model] : [])]) if (badModel.has(k)) return badModel.get(k)!;
      return null;
    },
  };
}
