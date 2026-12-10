/**
 * For a project's own Playwright specs, run by a `spec:` step:
 *
 *   import { test, expect } from "@ensemble-hq/soundcheck/test";
 *
 *   test("creates a project", async ({ page, sc, finding }) => {
 *     await page.goto("/projects/new");
 *     await page.getByLabel("Name").fill(sc.tag("project"));
 *     ...
 *   });
 *
 * `page` starts signed in as the journey's account and is held to the hosts the contract allows.
 * `as(account)` opens a second page as another account (for sharing, invites, permissions).
 * `sc` gives the run: its tag, the account's email, the inbox, the vault (secrets stay wrapped).
 * `finding()` files a finding without failing the test, for things worth a look that aren't bugs.
 *
 * Outside a Soundcheck run (no SOUNDCHECK_PROJECT), the fixtures load the project from the current
 * directory, so a spec can also be run on its own with `npx playwright test`.
 */
import fs from "node:fs";
import { test as base, expect, type Page } from "@playwright/test";
import { watchA11y } from "./a11y.js";
import { guard } from "./browser.js";
import { makeContext, statePath, tagged, type RunContext } from "./context.js";
import { Severity as Severities } from "./contract.js";
import { fileFinding, maxSeverity, type Finding, type Severity } from "./findings.js";
import { load, emailOf } from "./load.js";

export { expect };

export interface SoundcheckRun {
  ctx: RunContext;
  account: string | undefined;
  /** The account's email address. */
  email(account?: string): string;
  /** A name carrying the run tag, for anything the test creates. */
  tag(what: string): string;
}

let cached: RunContext | null = null;
/** The run this spec belongs to (or, outside a run, one loaded from the current directory). */
export function runContext(): RunContext {
  return context();
}
function context(): RunContext {
  if (cached) return cached;
  const { project, problems } = load(process.env.SOUNDCHECK_PROJECT ?? process.cwd());
  if (!project) throw new Error(`soundcheck: the contract does not load:\n${problems.map((p) => `${p.file} ${p.where}: ${p.message}`).join("\n")}`);
  cached = makeContext(project, { target: process.env.SOUNDCHECK_TARGET, run: process.env.SOUNDCHECK_RUN });
  return cached;
}

export const test = base.extend<{
  sc: SoundcheckRun;
  as: (account: string) => Promise<Page>;
  finding: (f: Omit<Finding, "area" | "journey" | "step" | "account">) => Promise<void>;
}>({
  baseURL: async ({}, use) => use(process.env.SOUNDCHECK_BASE_URL ?? context().target.url),
  storageState: async ({}, use) => {
    const acct = process.env.SOUNDCHECK_ACCOUNT;
    const f = acct ? statePath(context(), acct) : null;
    await use(f && fs.existsSync(f) ? f : undefined);
  },
  context: async ({ context: c }, use) => {
    await guard(context(), c, process.env.SOUNDCHECK_ACCOUNT);
    await use(c);
  },
  sc: async ({}, use) => {
    const ctx = context();
    const account = process.env.SOUNDCHECK_ACCOUNT;
    await use({
      ctx,
      account,
      email: (a = account) => {
        if (!a) throw new Error("no account: pass one");
        return emailOf(ctx.project, a);
      },
      tag: (what) => tagged(ctx, what),
    });
  },
  as: async ({ browser }, use) => {
    const ctx = context();
    const opened: Array<{ close(): Promise<void> }> = [];
    await use(async (account) => {
      if (!ctx.project.master.accounts[account]) throw new Error(`no account "${account}"`);
      const f = statePath(ctx, account);
      const c = await browser.newContext({ baseURL: ctx.target.url, storageState: fs.existsSync(f) ? f : undefined });
      await guard(ctx, c, account);
      opened.push(c);
      return c.newPage();
    });
    for (const c of opened) await c.close().catch(() => {});
  },
  // With `accessibility` in the contract, each page the test shows is checked (only tests that use `page`).
  page: async ({ page }, use, info) => {
    const w = watchA11y(context(), page, {
      area: process.env.SOUNDCHECK_AREA,
      journey: process.env.SOUNDCHECK_JOURNEY,
      step: process.env.SOUNDCHECK_STEP ? Number(process.env.SOUNDCHECK_STEP) : undefined,
      account: process.env.SOUNDCHECK_ACCOUNT,
      dir: process.env.SOUNDCHECK_STEP_DIR ?? info.outputDir,
    });
    await use(page);
    const r = await w?.done();
    if (r?.summary) info.annotations.push({ type: "accessibility", description: r.summary });
    if (r?.failed) throw new Error(`${r.summary} See the findings.`);
  },
  finding: async ({ page }, use, info) => {
    const ctx = context();
    await use(async (f) => {
      const shot = `${info.outputPath(`finding-${Date.now()}.png`)}`;
      await page.screenshot({ path: shot }).catch(() => {});
      const floor = process.env.SOUNDCHECK_SEVERITY as Severity | undefined;
      await fileFinding(ctx, {
        ...f,
        severity: maxSeverity(f.severity, Severities.options.includes(floor!) ? floor : undefined),
        ...(process.env.SOUNDCHECK_CASES ? { cases: process.env.SOUNDCHECK_CASES.split(",") } : {}),
        area: process.env.SOUNDCHECK_AREA,
        journey: process.env.SOUNDCHECK_JOURNEY,
        step: process.env.SOUNDCHECK_STEP ? Number(process.env.SOUNDCHECK_STEP) : undefined,
        account: process.env.SOUNDCHECK_ACCOUNT,
        url: page.url(),
        evidence: [shot, ...(f.evidence ?? [])],
        by: `spec ${info.titlePath.join(" › ")}`,
      });
    });
  },
});
