/**
 * The run's model use, against the contract's budgets: tokens by kind and by model, for the run
 * and (through snapshot and since) for each step. Dollars only when a model has `pricePerMTok`.
 */
import type { Master, Model } from "./contract.js";
import type { Usage } from "./models/types.js";

export interface TokenCount {
  /** Everything below, added up. */
  total: number;
  /** Input not read from or written to the prompt cache. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Dollars, when the model has `pricePerMTok`. */
  usd?: number;
}

export interface TokenUse extends TokenCount {
  /** The same, for each model (`<provider>/<model>`). */
  byModel: Record<string, TokenCount>;
}

const zero = (): TokenCount => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const KINDS = ["total", "input", "output", "cacheRead", "cacheWrite"] as const;
const usdOf = (n: number) => Number(n.toFixed(6));
/** Adds `usd` to a count, kept only when there is some. */
function addUsd(c: TokenCount, usd: number): void {
  const v = usdOf((c.usd ?? 0) + usd);
  if (v) c.usd = v;
  else delete c.usd;
}

export class Spend {
  usd = 0;
  private use: TokenUse = { ...zero(), byModel: {} };
  constructor(private readonly budgets: Master["budgets"]) {}

  get tokens(): number {
    return this.use.total;
  }

  add(model: Model, u: Usage): void {
    const c: TokenCount = { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0, total: 0 };
    c.total = c.input + c.output + c.cacheRead + c.cacheWrite;
    const key = `${model.provider}/${model.model}`;
    const m = (this.use.byModel[key] ??= zero());
    for (const k of KINDS) {
      this.use[k] += c[k];
      m[k] += c[k];
    }
    const p = model.pricePerMTok;
    if (p) {
      const usd = (c.input * p.input + c.cacheRead * (p.cacheRead ?? p.input) + c.cacheWrite * (p.cacheWrite ?? p.input) + c.output * p.output) / 1e6;
      this.usd += usd;
      addUsd(this.use, usd);
      addUsd(m, usd);
    }
  }

  /** The run's use so far: a copy, to compare with later (since). */
  snapshot(): TokenUse {
    return structuredClone(this.use);
  }

  /** What was used after `before`, or undefined when nothing was. */
  since(before: TokenUse): TokenUse | undefined {
    if (this.use.total === before.total) return undefined;
    const out: TokenUse = { ...zero(), byModel: {} };
    for (const k of KINDS) out[k] = this.use[k] - before[k];
    addUsd(out, (this.use.usd ?? 0) - (before.usd ?? 0));
    for (const [key, m] of Object.entries(this.use.byModel)) {
      const b = before.byModel[key] ?? zero();
      if (m.total === b.total) continue;
      out.byModel[key] = zero();
      for (const k of KINDS) out.byModel[key][k] = m[k] - b[k];
      addUsd(out.byModel[key], (m.usd ?? 0) - (b.usd ?? 0));
    }
    return out;
  }

  /** Why the run should pause, or null. */
  over(): string | null {
    const b = this.budgets;
    if (b.modelUsd && this.usd >= b.modelUsd * b.stopAt) return `model spend $${this.usd.toFixed(2)} reached ${Math.round(b.stopAt * 100)}% of $${b.modelUsd}`;
    if (b.modelTokens && this.tokens >= b.modelTokens * b.stopAt) return `model tokens ${this.tokens} reached ${Math.round(b.stopAt * 100)}% of ${b.modelTokens}`;
    return null;
  }
}

/** 950, 12.3k, 1.2M. */
export const shortCount = (n: number) => (n < 1000 ? String(n) : n < 999_500 ? `${(n / 1000).toFixed(n < 9_950 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`);
