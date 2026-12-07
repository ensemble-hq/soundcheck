/**
 * Signing an account in: to the app (the contract's `app.signIn`) and to each integration it uses.
 * Each signs in like a person, at human speed, in a real browser. Sessions are saved per account
 * (`soundcheck setup`) so steps start signed in and only meet consent screens.
 *
 * Selectors on other companies' pages are best effort: they change without notice, and a failed
 * sign-in says which page it stopped on.
 */
import type { Page } from "@playwright/test";
import type { Integration, SignIn } from "./contract.js";
import type { RunContext } from "./context.js";
import { codeIn } from "./inbox.js";
import { credentialsItem, emailOf } from "./load.js";

const human = (page: Page) => page.waitForTimeout(300 + Math.random() * 500);
const where = (page: Page) => {
  const u = new URL(page.url());
  return `${u.host}${u.pathname}`;
};

async function waitSignedIn(page: Page, s: { url: string; signedIn?: string }, origin: string) {
  const login = new URL(s.url, origin).pathname;
  const re = s.signedIn ? new RegExp(s.signedIn) : null;
  await page.waitForURL((u) => (re ? re.test(u.toString()) : !u.pathname.startsWith(login)), { timeout: 60_000 });
}

/** Signs `account` in to the app on the run's target. */
export async function signInApp(ctx: RunContext, page: Page, account: string, s: SignIn = ctx.project.master.app.signIn): Promise<void> {
  if (s.kind === "none") return;
  if (s.kind === "human-once") throw new Error(`${account}: the app's sign-in is human-once: run \`soundcheck setup --human ${account}\``);
  const email = emailOf(ctx.project, account);
  const since = Date.now();
  await page.goto(new URL(s.url, ctx.target.origin).toString());
  await page.locator(s.fields.email).first().fill(email);
  await human(page);
  if (s.kind === "password-form") {
    await page.locator(s.fields.password).first().fill(ctx.vault.read(credentialsItem(ctx.project, account), "password").reveal());
    await human(page);
    await page.locator(s.fields.submit).first().click();
    if (s.emailCode && ctx.inbox) {
      const code = page.locator(s.fields.code).first();
      const asked = await code.waitFor({ timeout: 15_000 }).then(() => true, () => false);
      if (asked) {
        const m = await ctx.inbox.waitFor({ to: email, sinceMs: since, subject: new RegExp(s.emailCode.subject, "i") });
        await code.fill(codeIn(m));
        await page.locator(s.fields.submit).first().click();
      }
    }
  } else {
    await page.locator(s.fields.submit).first().click();
    if (!ctx.inbox) throw new Error("email-code sign-in needs an inbox");
    const m = await ctx.inbox.waitFor({ to: email, sinceMs: since, subject: new RegExp(s.subject, "i") });
    const link = m.links.find((l) => l.startsWith(ctx.target.origin) && /token|code|magic|verify|callback/i.test(l));
    if (link) await page.goto(link);
    else {
      await page.locator(s.fields.code).first().fill(codeIn(m));
      await page.locator(s.fields.submit).first().click();
    }
  }
  await waitSignedIn(page, s, ctx.target.origin).catch(() => {
    throw new Error(`${account}: sign-in to the app did not finish (stopped on ${where(page)})`);
  });
}

/** Signs `account` in to one integration. Google and other human-once sign-ins are skipped here. */
export async function signInIntegration(ctx: RunContext, page: Page, account: string, name: string, integ: Integration): Promise<"done" | "human"> {
  const email = emailOf(ctx.project, account);
  const since = Date.now();
  switch (integ.kind) {
    case "github": {
      const item = integ.account.replace("{account}", account);
      await page.goto("https://github.com/login");
      if (!page.url().includes("/login")) return "done";
      await page.locator("#login_field").fill(ctx.vault.read(item, "username").reveal());
      await human(page);
      await page.locator("#password").fill(ctx.vault.read(item, "password").reveal());
      await human(page);
      await page.locator('input[type="submit"][name="commit"]').click();
      await page.waitForLoadState("domcontentloaded");
      if (/\/sessions\/two-factor/.test(page.url())) {
        if (!/\/app$/.test(new URL(page.url()).pathname)) await page.goto("https://github.com/sessions/two-factor/app");
        await page.locator("#app_totp").fill((await ctx.vault.freshTotp(item)).reveal());
        await page.waitForURL((u) => !u.pathname.startsWith("/sessions/two-factor"), { timeout: 30_000 });
      }
      if (/\/sessions\/verified-device/.test(page.url()) && ctx.inbox) {
        const m = await ctx.inbox.waitFor({ to: email, sinceMs: since, subject: /verify|device|code/i });
        await page.locator("#otp").fill(codeIn(m));
        await page.waitForURL((u) => !u.pathname.startsWith("/sessions/verified-device"), { timeout: 30_000 });
      }
      if (page.url().includes("/login")) throw new Error(`${account}: GitHub sign-in did not finish (${where(page)})`);
      return "done";
    }
    case "linear": {
      await page.goto("https://linear.app/login");
      if (!/\/login/.test(page.url())) return "done";
      await page.getByRole("button", { name: /continue with email/i }).click();
      await page.getByRole("textbox", { name: /email/i }).fill(email);
      await page.getByRole("button", { name: /continue with email/i }).click();
      const m = await ctx.inbox!.waitFor({ to: email, sinceMs: since, subject: /linear/i });
      const link = m.links.find((l) => /linear\.app\/.*(auth|magic|login)/.test(l));
      if (link) await page.goto(link);
      else {
        await page.getByRole("textbox").first().fill(codeIn(m, /\b([A-Z0-9]{6})\b/));
        await page.keyboard.press("Enter");
      }
      await page.waitForURL((u) => !/\/login/.test(u.pathname), { timeout: 30_000 });
      return "done";
    }
    case "slack": {
      await page.goto(`https://${integ.workspace}.slack.com/`);
      if (!/signin|sign_in/.test(page.url())) return "done";
      await page.getByRole("textbox", { name: /email/i }).fill(email);
      await page.getByRole("button", { name: /sign in with email/i }).click();
      const m = await ctx.inbox!.waitFor({ to: email, sinceMs: since, subject: /slack|confirmation code/i });
      await page.keyboard.type(codeIn(m, /\b([A-Z0-9]{3}-?[A-Z0-9]{3})\b/).replace("-", ""), { delay: 120 });
      await page.waitForURL((u) => !/signin|sign_in|confirm/.test(u.pathname), { timeout: 30_000 });
      return "done";
    }
    case "custom":
      if (integ.signIn.kind === "human-once") return "human";
      if (integ.signIn.kind === "none") return "done";
      await signInApp({ ...ctx, target: { ...ctx.target, url: `https://${integ.hosts[0]}`, origin: `https://${integ.hosts[0]}` } }, page, account, integ.signIn);
      return "done";
    case "google":
      return "human";
    case "stripe-test":
      return "done";
  }
  void name;
}

/** Hosts an integration's pages live on: agents may visit these during a journey that uses it. */
export function integrationHosts(integ: Integration): string[] {
  switch (integ.kind) {
    case "github": return ["github.com"];
    case "google": return ["accounts.google.com", "google.com"];
    case "linear": return ["linear.app"];
    case "slack": return [`${integ.workspace}.slack.com`, "slack.com"];
    case "stripe-test": return ["checkout.stripe.com", "js.stripe.com", "hooks.stripe.com", "stripe.com"];
    case "custom": return integ.hosts;
  }
}
