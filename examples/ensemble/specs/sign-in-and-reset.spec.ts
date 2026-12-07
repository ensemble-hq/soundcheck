/**
 * A. Sign in and out; a wrong password; a password reset by email, then the vault's password set
 * back (the vault is read-only to Soundcheck, so a run never changes a stored password).
 * Runs as viewer-c (journey `as`), from a fresh browser so it signs in itself.
 */
import { test, expect } from "@ensemble-hq/soundcheck/test";
import { codeIn, linksTo, signInApp } from "@ensemble-hq/soundcheck";
import type { Page } from "@playwright/test";

test.use({ storageState: undefined });

async function resetTo(page: Page, sc: { ctx: any; email(): string }, password: string) {
  const since = Date.now();
  await page.goto("/login");
  await page.getByTestId("forgot-password").click();
  await page.locator("#email").fill(sc.email());
  await page.locator('form button[type="submit"]').click();
  const m = await sc.ctx.inbox.waitFor({ to: sc.email(), sinceMs: since, subject: /password|reset/i });
  const link = linksTo(m, [new URL(sc.ctx.target.url).host]).find((l) => /reset/.test(l));
  expect(link, "the reset mail links to our reset page").toBeTruthy();
  await page.goto(link!);
  await page.locator('input[type="password"]').first().fill(password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/reset-password"), { timeout: 30_000 });
}

const signOut = (page: Page) =>
  page.evaluate(async () => (await fetch("/api/auth/logout", { method: "POST", headers: { "x-ensemble-csrf": "1" } })).status);

test("sign in, sign out, wrong password, reset", async ({ page, sc }) => {
  const account = sc.account!;
  await test.step("sign in with the password", () => signInApp(sc.ctx, page, account));
  await test.step("sign out", async () => {
    await signOut(page);
    await page.goto("/");
    await expect(page).toHaveURL(/\/login/);
  });
  await test.step("a wrong password is refused with a message", async () => {
    await page.locator("#email").fill(sc.email());
    await page.locator("#password").fill("not-the-password-0000");
    await page.locator('form button[type="submit"]').click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole("alert").first()).toBeVisible();
  });
  const temp = `Tmp-${Math.random().toString(36).slice(2)}-${Date.now() % 10000}!`;
  await test.step("reset the password by email", () => resetTo(page, sc, temp));
  await test.step("set the vault's password back", async () => {
    await signOut(page).catch(() => {});
    await resetTo(page, sc, sc.ctx.vault.read(`ensemble-${account}`, "password").reveal());
  });
  await test.step("sign in with the vault's password again", async () => {
    await signOut(page).catch(() => {});
    await signInApp(sc.ctx, page, account);
  });
  void codeIn;
});
