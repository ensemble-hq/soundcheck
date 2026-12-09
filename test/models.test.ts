// The AI SDK plugin against fake Anthropic and Chat Completions servers: what goes over the wire
// (thinking, effort, fallbacks, cache breakpoints, tool results with images, the history) and
// what comes back (tool calls, stop reasons, usage with the cache split out).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Model } from "../src/contract.js";
import { aiSdkModel } from "../src/models/ai-sdk.js";
import type { Vault } from "../src/secrets.js";
import { Spend, shortCount } from "../src/spend.js";
import { serve } from "./helpers.js";

const vault = {} as Vault;
const tools = [{ name: "click", description: "Click something", inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] } }];
const png = Buffer.from("not really a png").toString("base64");

test("anthropic: thinking, effort, fallbacks, cache breakpoints, images in tool results, usage", async () => {
  const bodies: any[] = [];
  const replies = [
    {
      content: [
        { type: "thinking", thinking: "look first", signature: "sig" },
        { type: "text", text: "Clicking." },
        { type: "tool_use", id: "tu_1", name: "click", input: { ref: "e1" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 50, output_tokens: 20, cache_creation_input_tokens: 900, cache_read_input_tokens: 0 },
    },
    { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn", usage: { input_tokens: 30, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 950 } },
    { content: [], stop_reason: "refusal", usage: { input_tokens: 1, output_tokens: 0 } },
  ];
  const srv = await serve({
    "/v1/messages": (_req, res, body) => {
      bodies.push(JSON.parse(body));
      const r = replies[bodies.length - 1];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: `m${bodies.length}`, type: "message", role: "assistant", model: "fake", stop_sequence: null, ...r }));
    },
  });
  try {
    const cfg = Model.parse({ provider: "anthropic", model: "fake", apiKey: "k", baseUrl: srv.base, effort: "high", pricePerMTok: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 } });
    const convo = aiSdkModel(cfg, vault).start({ system: "You test apps.", tools });
    assert.equal(convo.label, "anthropic/fake");

    const t1 = await convo.send({ text: "Begin." });
    assert.equal(t1.stop, "tools");
    assert.deepEqual(t1.calls, [{ id: "tu_1", name: "click", input: { ref: "e1" } }]);
    assert.equal(t1.text, "Clicking.");
    assert.deepEqual(t1.usage, { inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 900, outputTokens: 20 });

    const b1 = bodies[0];
    assert.equal(b1.model, "fake");
    assert.deepEqual(b1.thinking, { type: "adaptive" });
    assert.equal(b1.output_config?.effort, "high");
    assert.equal(b1.fallbacks, "default");
    assert.deepEqual(b1.tools.map((t: any) => t.name), ["click"]);
    assert.deepEqual(b1.system.at(-1).cache_control, { type: "ephemeral" });
    assert.deepEqual(b1.messages.at(-1).content.at(-1).cache_control, { type: "ephemeral" });

    const t2 = await convo.send({ results: [{ id: "tu_1", text: "clicked", imagePng: png }], images: [png] });
    assert.equal(t2.stop, "done");
    assert.equal(t2.text, "Done.");
    const b2 = bodies[1];
    // The first turn goes back whole, thinking included, and carries no breakpoint now.
    const assistant = b2.messages[1];
    assert.equal(assistant.role, "assistant");
    assert.deepEqual(assistant.content.map((c: any) => c.type), ["thinking", "text", "tool_use"]);
    assert.ok(!JSON.stringify(b2.messages.slice(0, -1)).includes("cache_control"), "only the newest message is a breakpoint");
    const last = b2.messages.at(-1);
    assert.equal(last.role, "user");
    const result = last.content.find((c: any) => c.type === "tool_result");
    assert.equal(result.tool_use_id, "tu_1");
    assert.deepEqual(result.content.map((c: any) => c.type), ["text", "image"]);
    assert.ok(last.content.some((c: any) => c.type === "image"), "the extra screenshot goes with the user message");
    assert.deepEqual(last.content.at(-1).cache_control, { type: "ephemeral" });

    const t3 = await convo.send({ text: "Go on." });
    assert.equal(t3.stop, "refused");

    const spend = new Spend({ exploreMinutes: 15, exploreActions: 120, pageChars: 24000, stopAt: 0.8 });
    spend.add(cfg, t2.usage);
    assert.equal(spend.tokens, 30 + 950 + 100 + 5);
    assert.equal(Number(spend.usd.toFixed(6)), (30 * 10 + 950 * 1 + 100 * 12.5 + 5 * 50) / 1e6);
  } finally {
    await srv.close();
  }
});

test("openai-compatible: tool results as text, their screenshots after them, reasoning effort", async () => {
  const bodies: any[] = [];
  const replies = [
    { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "click", arguments: '{"ref":"e2"}' } }] }, finish_reason: "tool_calls" },
    { message: { role: "assistant", content: "All good." }, finish_reason: "stop" },
    { message: { role: "assistant", content: "cut" }, finish_reason: "length" },
  ];
  const srv = await serve({
    "/v1/chat/completions": (_req, res, body) => {
      bodies.push(JSON.parse(body));
      const r = replies[bodies.length - 1];
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ id: `c${bodies.length}`, object: "chat.completion", created: 0, model: "local", choices: [{ index: 0, ...r }], usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 } }));
    },
  });
  try {
    const cfg = Model.parse({ provider: "openai-compatible", model: "local", baseUrl: `${srv.base}/v1`, effort: "max" });
    const convo = aiSdkModel(cfg, vault).start({ system: "You test apps.", tools });
    const t1 = await convo.send({ text: "Begin." });
    assert.deepEqual(t1.calls, [{ id: "c1", name: "click", input: { ref: "e2" } }]);
    assert.deepEqual(t1.usage, { inputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 8 });
    assert.equal(bodies[0].reasoning_effort, "high");
    assert.equal(bodies[0].messages[0].role, "system");
    assert.ok(!JSON.stringify(bodies[0]).includes("cache_control"));

    const t2 = await convo.send({ results: [{ id: "c1", text: "no such ref", imagePng: png, isError: true }] });
    assert.equal(t2.text, "All good.");
    const msgs = bodies[1].messages;
    const tool = msgs.find((m: any) => m.role === "tool");
    assert.equal(tool.tool_call_id, "c1");
    assert.ok(!JSON.stringify(tool).includes(png), "no base64 image inside the tool message");
    const user = msgs.at(-1);
    assert.equal(user.role, "user");
    assert.ok(user.content.some((c: any) => c.type === "image_url" && c.image_url.url.startsWith("data:image/png;base64,")));

    const t3 = await convo.send({ text: "More." });
    assert.equal(t3.stop, "limit");
  } finally {
    await srv.close();
  }
});

test("spend: what a step used is the difference, by kind and by model", () => {
  const spend = new Spend({ exploreMinutes: 15, exploreActions: 120, pageChars: 24000, stopAt: 0.8 });
  const a = Model.parse({ provider: "anthropic", model: "a" });
  const b = Model.parse({ provider: "openai-compatible", model: "b" });
  spend.add(a, { inputTokens: 10, outputTokens: 1 });
  const before = spend.snapshot();
  assert.equal(spend.since(before), undefined);
  spend.add(a, { inputTokens: 5, outputTokens: 2, cacheReadTokens: 100, cacheWriteTokens: 7 });
  spend.add(b, { inputTokens: 3, outputTokens: 4 });
  assert.deepEqual(spend.since(before), {
    total: 121,
    input: 8,
    output: 6,
    cacheRead: 100,
    cacheWrite: 7,
    byModel: { "anthropic/a": { total: 114, input: 5, output: 2, cacheRead: 100, cacheWrite: 7 }, "openai-compatible/b": { total: 7, input: 3, output: 4, cacheRead: 0, cacheWrite: 0 } },
  });
  assert.equal(spend.tokens, 132);
  assert.deepEqual([950, 1234, 12_345, 999_499, 1_234_567].map(shortCount), ["950", "1.2k", "12k", "999k", "1.2M"]);
});
