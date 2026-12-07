/**
 * `soundcheck setup`: signs each account in, to the app and to its integrations, and saves the
 * session for runs to start from. Sign-ins a person must do (Google, `human-once`) open a visible
 * browser with `--human`, and the session is saved when they press Enter in the terminal.
 */
import readline from "node:readline/promises";
import { openSession, saveSession } from "./browser.js";
import type { RunContext } from "./context.js";
import { signInApp, signInIntegration } from "./signin.js";

const HUMAN_START: Record<string, string> = {
  google: "https://accounts.google.com/",
};

export async function setup(ctx: RunContext, opts: { accounts?: string[]; human?: boolean; log?: (l: string) => void }): Promise<{ ok: string[]; needsHuman: string[]; failed: string[] }> {
  const log = opts.log ?? console.log;
  const m = ctx.project.master;
  const ids = opts.accounts?.length ? opts.accounts : Object.keys(m.accounts);
  const res = { ok: [] as string[], needsHuman: [] as string[], failed: [] as string[] };
  for (const id of ids) {
    if (!m.accounts[id]) {
      res.failed.push(`${id}: no such account`);
      continue;
    }
    const human: string[] = [];
    const session = await openSession(ctx, id, { headless: !opts.human });
    try {
      if (m.app.signIn.kind === "human-once") human.push(`app:${ctx.target.url}`);
      else {
        await signInApp(ctx, session.page, id);
        log(`${id}: signed in to the app`);
      }
      for (const name of m.accounts[id].integrations) {
        const integ = m.integrations[name];
        const r = await signInIntegration(ctx, session.page, id, name, integ);
        if (r === "human") human.push(`${name}:${HUMAN_START[integ.kind] ?? (integ.kind === "custom" ? `https://${integ.hosts[0]}` : "")}`);
        else log(`${id}: signed in to ${name}`);
      }
      if (human.length && opts.human) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          for (const h of human) {
            const [name, url] = [h.slice(0, h.indexOf(":")), h.slice(h.indexOf(":") + 1)];
            if (url) await session.page.goto(url).catch(() => {});
            await rl.question(`${id}: sign in to ${name} in the browser window, then press Enter here `);
          }
        } finally {
          rl.close();
        }
        human.length = 0;
      }
      const file = await saveSession(ctx, id, session.context);
      if (human.length) {
        res.needsHuman.push(`${id} (${human.map((h) => h.split(":")[0]).join(", ")})`);
        log(`${id}: saved; still needs a person for ${human.map((h) => h.split(":")[0]).join(", ")}: soundcheck setup --human ${id}`);
      } else {
        res.ok.push(id);
        log(`${id}: session saved to ${file}`);
      }
    } catch (e) {
      res.failed.push(`${id}: ${(e as Error).message.split("\n")[0]}`);
      log(`${id}: ${(e as Error).message.split("\n")[0]}`);
    } finally {
      await session.close();
    }
  }
  return res;
}
