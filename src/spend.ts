/** The run's model spend, with cache-aware cost accounting and per-model/per-step breakdowns. */
import type { Master, Model } from "./contract.js";
import type { Usage } from "./models/types.js";

export interface ModelSpend {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  usd: number;
}

export interface SpendSummary extends ModelSpend {
  byModel: Record<string, ModelSpend>;
}

const zeroSpend = (): ModelSpend => ({ tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, usd: 0 });
const roundUsd = (n: number) => Number(n.toFixed(6));

export class Spend {
  tokens = 0;
  inputTokens = 0;
  outputTokens = 0;
  cacheReadTokens = 0;
  cacheCreationTokens = 0;
  usd = 0;
  byModel: Record<string, ModelSpend> = {};
  constructor(private readonly budgets: Master["budgets"]) {}

  add(model: Model, u: Usage, modelKey = model.model): void {
    const cacheRead = u.cacheReadTokens ?? 0;
    const cacheWrite = u.cacheCreationTokens ?? 0;
    const total = u.inputTokens + u.outputTokens + cacheRead + cacheWrite;
    let cost = 0;
    if (model.pricePerMTok) {
      const p = model.pricePerMTok;
      cost =
        (u.inputTokens * p.input +
          u.outputTokens * p.output +
          cacheRead * (p.cacheRead ?? p.input) +
          cacheWrite * (p.cacheWrite ?? p.input)) /
        1e6;
    }
    this.tokens += total;
    this.inputTokens += u.inputTokens;
    this.outputTokens += u.outputTokens;
    this.cacheReadTokens += cacheRead;
    this.cacheCreationTokens += cacheWrite;
    this.usd += cost;
    const cur = (this.byModel[modelKey] ??= zeroSpend());
    cur.tokens += total;
    cur.inputTokens += u.inputTokens;
    cur.outputTokens += u.outputTokens;
    cur.cacheReadTokens += cacheRead;
    cur.cacheCreationTokens += cacheWrite;
    cur.usd += cost;
  }

  summary(): SpendSummary {
    return {
      tokens: this.tokens,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheCreationTokens: this.cacheCreationTokens,
      usd: Number(this.usd.toFixed(4)),
      byModel: Object.fromEntries(
        Object.entries(this.byModel).map(([k, v]) => [k, { ...v, usd: roundUsd(v.usd) }]),
      ),
    };
  }

  snapshot(): SpendSummary {
    return {
      tokens: this.tokens,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheCreationTokens: this.cacheCreationTokens,
      usd: this.usd,
      byModel: Object.fromEntries(Object.entries(this.byModel).map(([k, v]) => [k, { ...v }])),
    };
  }

  since(before: SpendSummary): SpendSummary {
    const byModel: Record<string, ModelSpend> = {};
    for (const [k, v] of Object.entries(this.byModel)) {
      const b = before.byModel[k] ?? zeroSpend();
      const dt = v.tokens - b.tokens;
      if (dt > 0) {
        byModel[k] = {
          tokens: dt,
          inputTokens: v.inputTokens - b.inputTokens,
          outputTokens: v.outputTokens - b.outputTokens,
          cacheReadTokens: v.cacheReadTokens - b.cacheReadTokens,
          cacheCreationTokens: v.cacheCreationTokens - b.cacheCreationTokens,
          usd: roundUsd(v.usd - b.usd),
        };
      }
    }
    return {
      tokens: this.tokens - before.tokens,
      inputTokens: this.inputTokens - before.inputTokens,
      outputTokens: this.outputTokens - before.outputTokens,
      cacheReadTokens: this.cacheReadTokens - before.cacheReadTokens,
      cacheCreationTokens: this.cacheCreationTokens - before.cacheCreationTokens,
      usd: roundUsd(this.usd - before.usd),
      byModel,
    };
  }

  /** Why the run should pause, or null. */
  over(): string | null {
    const b = this.budgets;
    if (b.modelUsd && this.usd >= b.modelUsd * b.stopAt) return `model spend $${this.usd.toFixed(2)} reached ${Math.round(b.stopAt * 100)}% of $${b.modelUsd}`;
    if (b.modelTokens && this.tokens >= b.modelTokens * b.stopAt) return `model tokens ${this.tokens} reached ${Math.round(b.stopAt * 100)}% of ${b.modelTokens}`;
    return null;
  }
}
