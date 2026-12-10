/**
 * Everything a run needs, built once from a loaded project: the vault, the inbox, the target,
 * where state and evidence go, and the run's tag.
 *
 * - State (signed-in browser sessions) goes in SOUNDCHECK_STATE_DIR, default ~/.soundcheck/<project>,
 *   made 0700: it is as good as a password, so keep it on an encrypted disk.
 * - Evidence goes in <project>/.soundcheck/runs/<run>, or SOUNDCHECK_OUT.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Filed } from "./findings.js";
import { Inbox } from "./inbox.js";
import { targetOf, type Project } from "./load.js";
import { Vault } from "./secrets.js";

export interface RunContext {
  project: Project;
  vault: Vault;
  inbox: Inbox | null;
  run: string;
  stateDir: string;
  outDir: string;
  target: ReturnType<typeof targetOf>;
  /** Called after each finding is filed in this process (a run uses it for its `finding` events). */
  onFinding?: (f: Filed) => void;
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "").replace(/^(\d{8})/, "$1-");

const cleanPrefix = (raw?: string) => {
  const s = raw?.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return s ? s.slice(0, 24) : "sc";
};

export function makeContext(project: Project, opts: { target?: string; run?: string; prefix?: string } = {}): RunContext {
  const vault = new Vault(project.master.vault);
  const pre = cleanPrefix(opts.prefix);
  const run = opts.run ?? process.env.SOUNDCHECK_RUN ?? `${pre}-${stamp()}-${Math.random().toString(36).slice(2, 6)}`;
  const slug = project.master.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const stateDir = process.env.SOUNDCHECK_STATE_DIR ?? path.join(os.homedir(), ".soundcheck", slug);
  fs.mkdirSync(path.join(stateDir, "accounts"), { recursive: true, mode: 0o700 });
  const outDir = process.env.SOUNDCHECK_OUT ?? path.join(project.dir, ".soundcheck", "runs", run);
  fs.mkdirSync(outDir, { recursive: true });
  return {
    project,
    vault,
    inbox: project.master.inbox ? new Inbox(project.master.inbox, vault) : null,
    run,
    stateDir,
    outDir,
    target: targetOf(project, opts.target),
  };
}

export const statePath = (ctx: RunContext, account: string) => path.join(ctx.stateDir, "accounts", `${account}.json`);

/** A name for something a run creates, carrying the run tag, so stray records are easy to spot. */
export const tagged = (ctx: RunContext, what: string) => `${ctx.run}-${what}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 48);
