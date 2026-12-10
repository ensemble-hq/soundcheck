import assert from "node:assert/strict";
import { test } from "node:test";
import { Spend } from "../src/spend.js";

test("Spend prices each model's tokens, the cache split out, per run and per step", () => {
  const spend = new Spend({ exploreMinutes: 10, exploreActions: 20, pageChars: 10000, modelUsd: 10, stopAt: 0.9 });
  const sonnet = {
    provider: "anthropic" as const,
    model: "claude-sonnet-5-5",
    maxOutputTokens: 16000,
    pricePerMTok: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  };
  const haiku = {
    provider: "anthropic" as const,
    model: "claude-haiku-5-5",
    maxOutputTokens: 16000,
    pricePerMTok: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  };

  const s0 = spend.snapshot();
  // Step 1 uses 1M cacheRead + 100k input on Haiku, plus 10k input + 1k output on Sonnet
  spend.add(haiku, { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 });
  spend.add(sonnet, { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 50_000, cacheWriteTokens: 20_000 });
  const step1 = spend.since(s0)!;

  // Haiku USD: (100k*0.1 + 1k*0.5 + 1M*0.01) / 1e6 = 0.01 + 0.0005 + 0.01 = 0.0205
  assert.equal(step1.byModel["anthropic/claude-haiku-5-5"].usd, 0.0205);
  assert.equal(step1.byModel["anthropic/claude-haiku-5-5"].cacheRead, 1_000_000);
  // Sonnet USD: (10k*2 + 1k*10 + 50k*0.1 + 20k*2.5) / 1e6 = (20k + 10k + 5k + 50k)/1e6 = 0.085
  assert.equal(step1.byModel["anthropic/claude-sonnet-5-5"].usd, 0.085);
  assert.equal(step1.usd, 0.1055);
  assert.equal(step1.total, 1_182_000);

  const s1 = spend.snapshot();
  spend.add(haiku, { inputTokens: 1_000, outputTokens: 200 });
  const step2 = spend.since(s1)!;
  assert.equal(step2.total, 1200);
  assert.equal(step2.byModel["anthropic/claude-sonnet-5-5"], undefined);
  assert.equal(step2.byModel["anthropic/claude-haiku-5-5"].total, 1200);
  assert.equal(spend.tokens, 1_183_200);
});

test("Spend leaves usd out when no model is priced", () => {
  const spend = new Spend({ exploreMinutes: 10, exploreActions: 20, pageChars: 10000, stopAt: 0.9 });
  const s0 = spend.snapshot();
  spend.add({ provider: "anthropic", model: "m", maxOutputTokens: 1000 }, { inputTokens: 5, outputTokens: 5 });
  const used = spend.since(s0)!;
  assert.equal("usd" in used, false);
  assert.equal("usd" in used.byModel["anthropic/m"], false);
});
