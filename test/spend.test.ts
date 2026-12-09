import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareCachedMessages, prepareCachedRequest } from "../src/models/anthropic.js";
import { Spend } from "../src/spend.js";

test("anthropic prompt caching sets at most 3 ephemeral breakpoints and strips older user ones", () => {
  const { cachedSystem, apiTools } = prepareCachedRequest("System instructions", [
    { name: "t1", description: "first", inputSchema: { type: "object" } },
    { name: "t2", description: "second", inputSchema: { type: "object" } },
  ]);
  assert.deepEqual(cachedSystem[0].cache_control, { type: "ephemeral" });
  assert.equal(apiTools[0].cache_control, undefined);
  assert.deepEqual(apiTools[1].cache_control, { type: "ephemeral" });

  let history = prepareCachedMessages([], [{ type: "text", text: "turn 1" }]);
  assert.deepEqual((history[0].content as Array<{ cache_control?: unknown }>)[0].cache_control, { type: "ephemeral" });

  history = [
    ...history,
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
  ];
  history = prepareCachedMessages(history, [{ type: "text", text: "turn 2a" }, { type: "text", text: "turn 2b" }]);
  // First user message has its cache_control stripped
  assert.equal((history[0].content as Array<{ cache_control?: unknown }>)[0].cache_control, undefined);
  // Only the last block of the newest user message has cache_control
  const latest = history[2].content as Array<{ cache_control?: unknown }>;
  assert.equal(latest[0].cache_control, undefined);
  assert.deepEqual(latest[1].cache_control, { type: "ephemeral" });
});

test("Spend tracks per-model, cache-aware USD and diffs per-step snapshots", () => {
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
  spend.add(haiku, { inputTokens: 100_000, outputTokens: 1_000, cacheReadTokens: 1_000_000, cacheCreationTokens: 0 }, "navigator");
  spend.add(sonnet, { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 50_000, cacheCreationTokens: 20_000 }, "explorer");
  const step1 = spend.since(s0);

  // Haiku USD: (100k*0.1 + 1k*0.5 + 1M*0.01) / 1e6 = 0.01 + 0.0005 + 0.01 = 0.0205
  assert.equal(step1.byModel.navigator.usd, 0.0205);
  assert.equal(step1.byModel.navigator.cacheReadTokens, 1_000_000);
  // Sonnet USD: (10k*2 + 1k*10 + 50k*0.1 + 20k*2.5) / 1e6 = (20k + 10k + 5k + 50k)/1e6 = 0.085
  assert.equal(step1.byModel.explorer.usd, 0.085);
  assert.equal(step1.usd, 0.1055);
  assert.equal(step1.tokens, 1_182_000);

  const s1 = spend.snapshot();
  spend.add(haiku, { inputTokens: 1_000, outputTokens: 200 }, "navigator");
  const step2 = spend.since(s1);
  assert.equal(step2.tokens, 1200);
  assert.equal(step2.byModel.explorer, undefined);
  assert.equal(step2.byModel.navigator.tokens, 1200);
});
