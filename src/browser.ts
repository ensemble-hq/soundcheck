/**
 * Browsers for a journey: one context per account, started from that account's saved session,
 * held to the hosts the contract allows (the target, its `hosts`, and the hosts of the account's
 * integrations). A page that navigates anywhere else is stopped and the attempt is recorded.
 */
import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { statePath, type RunContext } from "./context.js";
import { integrationHosts } from "./signin.js";

export function allowedHosts(ctx: RunContext, account?: string): string[] {
  const hosts = new Set<string>([new URL(ctx.target.url).host, ...ctx.target.hosts]);
  const acct = account ? ctx.project.master.accounts[account] : undefined;
  for (const name of acct?.integrations ?? []) {
    const integ = ctx.project.master.integrations[name];
    if (integ) for (const h of integrationHosts(integ)) hosts.add(h);
  }
  return [...hosts];
}

export const hostAllowed = (host: string, allowed: string[]) =>
  allowed.some((a) => (a.startsWith("*.") ? host.endsWith(a.slice(1)) || host === a.slice(2) : host === a || host.endsWith(`.${a}`)));

export interface Session {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  blocked: string[];
  close(): Promise<void>;
}

/**
 * Holds a browser context to the hosts the contract allows for `account`: a main-frame navigation
 * anywhere else is aborted, and its host is added to the returned list.
 */
export async function guard(ctx: RunContext, context: BrowserContext, account?: string): Promise<string[]> {
  const allowed = allowedHosts(ctx, account);
  const blocked: string[] = [];
  await context.route("**/*", (route) => {
    const req = route.request();
    if (req.isNavigationRequest() && req.frame() === req.frame().page().mainFrame()) {
      const u = new URL(req.url());
      if (/^https?:$/.test(u.protocol) && !hostAllowed(u.host, allowed)) {
        blocked.push(u.host);
        return route.abort("blockedbyclient");
      }
    }
    return route.fallback();
  });
  return blocked;
}

/** Opens a browser as `account`, from its saved session when there is one. */
export async function openSession(ctx: RunContext, account: string | undefined, opts: { headless?: boolean; fresh?: boolean } = {}): Promise<Session> {
  const browser = await chromium.launch({ headless: opts.headless ?? process.env.SOUNDCHECK_HEADED !== "1" });
  const state = account ? statePath(ctx, account) : null;
  const context = await browser.newContext({
    baseURL: ctx.target.url,
    storageState: state && !opts.fresh && fs.existsSync(state) ? state : undefined,
    viewport: { width: 1360, height: 900 },
  });
  const blocked = await guard(ctx, context, account);
  const page = await context.newPage();
  return {
    browser,
    context,
    page,
    blocked,
    async close() {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}

/** Saves the account's signed-in session, readable only by this user. */
export async function saveSession(ctx: RunContext, account: string, context: BrowserContext): Promise<string> {
  const file = statePath(ctx, account);
  await context.storageState({ path: file });
  fs.chmodSync(file, 0o600);
  return file;
}
