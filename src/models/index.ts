import type { RunContext } from "../context.js";
import type { Model } from "../contract.js";
import type { Vault } from "../secrets.js";
import { anthropicModel } from "./anthropic.js";
import { openaiCompatibleModel } from "./openai-compatible.js";
import type { ModelPlugin } from "./types.js";

export type * from "./types.js";

type Factory = (cfg: Model, vault: Vault) => ModelPlugin | Promise<ModelPlugin>;
let override: Factory | null = null;

/** Replaces every model with `f` (for tests and for embedding Soundcheck); null restores them. */
export function useModel(f: Factory | null): void {
  override = f;
}

/** The plugin for a key of the contract's `models`. */
export async function modelFor(ctx: RunContext, key: string): Promise<ModelPlugin> {
  const cfg = ctx.project.master.models[key];
  if (!cfg) throw new Error(`no model "${key}" in soundcheck.yaml`);
  if (override) return override(cfg, ctx.vault);
  return cfg.provider === "anthropic" ? anthropicModel(cfg, ctx.vault) : openaiCompatibleModel(cfg, ctx.vault);
}
