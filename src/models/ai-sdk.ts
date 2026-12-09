/**
 * Every provider, through the Vercel AI SDK (`ai`): one conversation loop, and a provider package
 * per `provider` in the contract. Soundcheck drives the loop itself, one turn at a time: the tools
 * have no `execute`, so each call to generateText is a single model turn, and the runner decides
 * what to run, what to show the model, and when the budget is spent.
 *
 * anthropic: adaptive thinking, the contract's effort (medium by default), server-side refusal
 *   fallbacks, and prompt caching (the system prompt and tools, and the conversation so far), so a
 *   long explore step doesn't pay full price for its history every turn. Key: `apiKey`, else
 *   ANTHROPIC_API_KEY.
 * openai-compatible: any server that speaks the Chat Completions API (OpenAI itself when no
 *   `baseUrl` is given, local servers, gateways). Key: `apiKey`, else OPENAI_API_KEY.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, jsonSchema, tool, type LanguageModel, type LanguageModelUsage, type ModelMessage, type ToolSet } from "ai";
import type { Model } from "../contract.js";
import type { Vault } from "../secrets.js";
import { resolveRef } from "../secrets.js";
import type { Conversation, ModelPlugin, ToolDef, ToolResult, Turn, Usage } from "./types.js";

type ProviderOptions = NonNullable<Parameters<typeof generateText>[0]["providerOptions"]>;

interface Provider {
  model: LanguageModel;
  options: ProviderOptions;
  /** Whether a tool result can carry an image. Where it can't, the images follow as a user message. */
  imagesInResults: boolean;
  /** Marks a message as a prompt-cache breakpoint, where the provider has them. */
  cache?: ProviderOptions;
}

function provider(cfg: Model, vault: Vault): Provider {
  const reveal = (r: Model["apiKey"]) => (r ? resolveRef(r, vault).reveal() : undefined);
  if (cfg.provider === "anthropic") {
    // `baseUrl` is the server's root, as in Anthropic's own SDK; the AI SDK wants the /v1 under it.
    const root = reveal(cfg.baseUrl)?.replace(/\/+$/, "");
    const anthropic = createAnthropic({ apiKey: reveal(cfg.apiKey), baseURL: root ? (root.endsWith("/v1") ? root : `${root}/v1`) : undefined });
    return {
      model: anthropic(cfg.model),
      options: { anthropic: { thinking: { type: "adaptive" }, effort: cfg.effort ?? "medium", fallbacks: "default" } },
      imagesInResults: true,
      cache: { anthropic: { cacheControl: { type: "ephemeral" } } },
    };
  }
  const compatible = createOpenAICompatible({
    name: "openaiCompatible",
    baseURL: reveal(cfg.baseUrl) ?? "https://api.openai.com/v1",
    apiKey: reveal(cfg.apiKey) ?? process.env.OPENAI_API_KEY ?? "none",
  });
  // Chat Completions knows low, medium and high.
  const effort = cfg.effort === "xhigh" || cfg.effort === "max" ? "high" : cfg.effort;
  return { model: compatible(cfg.model), options: effort ? { openaiCompatible: { reasoningEffort: effort } } : {}, imagesInResults: false };
}

export function aiSdkModel(cfg: Model, vault: Vault): ModelPlugin {
  const p = provider(cfg, vault);
  return {
    start({ system, tools }: { system: string; tools: ToolDef[] }): Conversation {
      const toolSet: ToolSet = Object.fromEntries(tools.map((t) => [t.name, tool({ description: t.description, inputSchema: jsonSchema(t.inputSchema as any) })]));
      const history: ModelMessage[] = [];
      const names = new Map<string, string>();
      return {
        label: `${cfg.provider}/${cfg.model}`,
        async send({ text, results, images }): Promise<Turn> {
          history.push(...turnInput(p, names, { text, results, images }));
          // Two cache breakpoints: the system prompt (with the tools before it), and the newest message,
          // so the next turn reads everything up to here from the cache.
          const instructions = { role: "system" as const, content: system, ...(p.cache ? { providerOptions: p.cache } : {}) };
          const messages: ModelMessage[] = [
            ...history.slice(0, -1),
            ...history.slice(-1).map((m) => (p.cache ? ({ ...m, providerOptions: p.cache } as ModelMessage) : m)),
          ];
          const res = await generateText({ model: p.model, instructions, messages, tools: toolSet, maxOutputTokens: cfg.maxOutputTokens, providerOptions: p.options, maxRetries: 2 });
          // The whole response goes back, reasoning included, so the next turn continues it.
          history.push(...res.responseMessages);
          const calls = res.toolCalls.map((c) => {
            names.set(c.toolCallId, c.toolName);
            return { id: c.toolCallId, name: c.toolName, input: c.input ?? null };
          });
          const stop: Turn["stop"] =
            res.finishReason === "content-filter" ? "refused" : res.finishReason === "length" ? "limit" : calls.length ? "tools" : "done";
          return { text: res.text, calls: stop === "tools" ? calls : [], stop, usage: usageOf(res.usage) };
        },
      };
    },
  };
}

/** The messages one `send` adds: tool results, then the text and images, as the provider takes them. */
function turnInput(p: Provider, names: Map<string, string>, { text, results, images }: Parameters<Conversation["send"]>[0]): ModelMessage[] {
  const out: ModelMessage[] = [];
  const fromResults: string[] = [];
  if (results?.length) {
    out.push({
      role: "tool",
      content: results.map((r) => ({ type: "tool-result" as const, toolCallId: r.id, toolName: names.get(r.id) ?? "unknown", output: outputOf(p, r, fromResults) })),
    });
  }
  const extra = [...fromResults, ...(images ?? [])];
  if (text || extra.length) {
    out.push({
      role: "user",
      content: [
        { type: "text" as const, text: text || "Screenshots from the last tool calls." },
        ...extra.map((data) => ({ type: "file" as const, data, mediaType: "image/png" })),
      ],
    });
  }
  return out;
}

/** A tool result's output. An image the provider can't take in a result goes to `moved`. */
function outputOf(p: Provider, r: ToolResult, moved: string[]) {
  const said = r.text || "ok";
  if (r.imagePng && !p.imagesInResults) moved.push(r.imagePng);
  if (r.imagePng && p.imagesInResults) {
    // Errors with a picture keep the picture: the text says it failed.
    return { type: "content" as const, value: [{ type: "text" as const, text: r.isError ? `ERROR: ${said}` : said }, { type: "file-data" as const, data: r.imagePng, mediaType: "image/png" }] };
  }
  return r.isError ? { type: "error-text" as const, value: said } : { type: "text" as const, value: said };
}

function usageOf(u: LanguageModelUsage): Usage {
  const read = u.inputTokenDetails?.cacheReadTokens ?? 0;
  const write = u.inputTokenDetails?.cacheWriteTokens ?? 0;
  const fresh = u.inputTokenDetails?.noCacheTokens ?? Math.max(0, (u.inputTokens ?? 0) - read - write);
  return { inputTokens: fresh, cacheReadTokens: read, cacheWriteTokens: write, outputTokens: u.outputTokens ?? 0 };
}
