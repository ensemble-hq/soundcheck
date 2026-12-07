/** The run's model spend, against the contract's budgets. */
import type { Master, Model } from "./contract.js";
import type { Usage } from "./models/types.js";

export class Spend {
  tokens = 0;
  usd = 0;
  constructor(private readonly budgets: Master["budgets"]) {}

  add(model: Model, u: Usage): void {
    this.tokens += u.inputTokens + u.outputTokens;
    if (model.pricePerMTok) this.usd += (u.inputTokens * model.pricePerMTok.input + u.outputTokens * model.pricePerMTok.output) / 1e6;
  }

  /** Why the run should pause, or null. */
  over(): string | null {
    const b = this.budgets;
    if (b.modelUsd && this.usd >= b.modelUsd * b.stopAt) return `model spend $${this.usd.toFixed(2)} reached ${Math.round(b.stopAt * 100)}% of $${b.modelUsd}`;
    if (b.modelTokens && this.tokens >= b.modelTokens * b.stopAt) return `model tokens ${this.tokens} reached ${Math.round(b.stopAt * 100)}% of ${b.modelTokens}`;
    return null;
  }
}
