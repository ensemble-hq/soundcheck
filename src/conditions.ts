/**
 * Conditions on a page that the runner checks itself, without a model: for `wait_until` in
 * explore steps. Text is looked for in every frame (iframes included) and open shadow root, the
 * way Playwright's getByText finds it: visible, case ignored, whitespace normalised, substring.
 * A URL is a regular expression tested against the page's whole URL.
 */
import type { Page } from "@playwright/test";
import { z } from "zod";

export const PageCondition = z.union([
  z.object({ text: z.string().min(1).describe("Visible text on the page, in any frame (case ignored, part of a line is enough)") }).strict(),
  z.object({ gone: z.string().min(1).describe("Text that must no longer be visible anywhere on the page") }).strict(),
  z.object({ url: z.string().min(1).describe("A regular expression the page's URL must match") }).strict(),
]);
export type PageCondition = z.infer<typeof PageCondition>;

export interface Check {
  ok: boolean;
  /** What was seen, in words, for the agent, the results and the judge. */
  saw: string;
  /** An API check's answer, parsed, for step outputs. Never shown to a model. */
  doc?: unknown;
}

/** Whether visible text containing `text` is on the page, in any frame. */
export async function pageShows(page: Page, text: string): Promise<boolean> {
  for (const frame of page.frames()) {
    const n = await frame
      .getByText(text)
      .filter({ visible: true })
      .count()
      .catch(() => 0);
    if (n > 0) return true;
  }
  return false;
}

export async function checkPage(page: Page, c: PageCondition): Promise<Check> {
  if ("url" in c) {
    let re: RegExp;
    try {
      re = new RegExp(c.url);
    } catch {
      return { ok: false, saw: `"${c.url}" is not a valid regular expression` };
    }
    const u = page.url();
    return { ok: re.test(u), saw: `the URL is ${u}` };
  }
  if ("text" in c) {
    const ok = await pageShows(page, c.text);
    return { ok, saw: ok ? `the page shows "${c.text}"` : `the page does not show "${c.text}"` };
  }
  const shown = await pageShows(page, c.gone);
  return { ok: !shown, saw: shown ? `the page still shows "${c.gone}"` : `the page no longer shows "${c.gone}"` };
}

export const describe = (c: PageCondition) => ("url" in c ? `the URL matches /${c.url}/` : "text" in c ? `the page shows "${c.text}"` : `the page no longer shows "${c.gone}"`);

/**
 * Checks `check` until it passes or `timeoutMs` is up, every `everyMs`. Always checks at least
 * once. Never retries anything else: it only looks.
 */
export async function poll(check: () => Promise<Check>, timeoutMs: number, everyMs = 1000): Promise<Check & { ms: number }> {
  const t0 = Date.now();
  for (;;) {
    const r = await check().catch((e) => ({ ok: false, saw: `could not check: ${(e as Error).message.split("\n")[0]}` }));
    const ms = Date.now() - t0;
    if (r.ok || ms + everyMs > timeoutMs) return { ...r, ms };
    await new Promise((ok) => setTimeout(ok, everyMs));
  }
}
