/**
 * The Anthropic plugin, on the official SDK. Uses ephemeral prompt caching on system, tools, and
 * the latest user turn, adaptive thinking when `effort` is set, and server-side refusal fallbacks
 * (`fallbacks: "default"`). The key comes from `apiKey` in the contract, else ANTHROPIC_API_KEY.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Model } from "../contract.js";
import type { Vault } from "../secrets.js";
import { resolveRef } from "../secrets.js";
import type { Conversation, ModelPlugin, ToolDef, ToolResult, Turn } from "./types.js";

type Msg = Anthropic.Beta.Messages.BetaMessageParam;
type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
type TextBlock = Anthropic.Beta.Messages.BetaTextBlockParam;
type ApiTool = Anthropic.Beta.Messages.BetaTool & { cache_control?: { type: "ephemeral" } };

export function prepareCachedMessages(history: Msg[], nextContent: Block[]): Msg[] {
  const out = history.map((m) => {
    if (m.role !== "user" || !Array.isArray(m.content)) return m;
    return {
      ...m,
      content: m.content.map((b) => {
        if (b && typeof b === "object" && "cache_control" in b) {
          const { cache_control: _, ...rest } = b as Block & { cache_control?: unknown };
          return rest as Block;
        }
        return b;
      }),
    };
  });
  const tagged = nextContent.map((b, i) =>
    i === nextContent.length - 1 ? ({ ...b, cache_control: { type: "ephemeral" } } as Block) : b,
  );
  out.push({ role: "user", content: tagged });
  return out;
}

export function prepareCachedRequest(system: string, tools: ToolDef[]) {
  const cachedSystem: TextBlock[] = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
  const apiTools: ApiTool[] = tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
    ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
  return { cachedSystem, apiTools };
}

export function anthropicModel(cfg: Model, vault: Vault): ModelPlugin {
  const client = new Anthropic({
    apiKey: cfg.apiKey ? resolveRef(cfg.apiKey, vault).reveal() : undefined,
    baseURL: cfg.baseUrl ? resolveRef(cfg.baseUrl, vault).reveal() : undefined,
  });
  return {
    start({ system, tools }: { system: string; tools: ToolDef[] }): Conversation {
      let messages: Msg[] = [];
      const { cachedSystem, apiTools } = prepareCachedRequest(system, tools);
      return {
        label: `anthropic/${cfg.model}`,
        async send({ text, results, images }): Promise<Turn> {
          const content: Block[] = [];
          for (const r of results ?? []) content.push(toolResult(r));
          if (text) content.push({ type: "text", text });
          for (const data of images ?? []) content.push({ type: "image", source: { type: "base64", media_type: "image/png", data } });
          messages = prepareCachedMessages(messages, content);
          const res = await client.beta.messages.create({
            model: cfg.model,
            max_tokens: cfg.maxOutputTokens,
            system: cachedSystem,
            tools: apiTools,
            messages,
            ...(cfg.effort ? { thinking: { type: "adaptive" as const }, output_config: { effort: cfg.effort } } : {}),
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          });
          // The whole content goes back, thinking blocks included, so the next turn continues it.
          messages.push({ role: "assistant", content: res.content as Block[] });
          const calls = res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input ?? null }] : []));
          const said = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
          const stop: Turn["stop"] =
            res.stop_reason === "refusal" ? "refused" : res.stop_reason === "max_tokens" ? "limit" : calls.length ? "tools" : "done";
          return {
            text: said,
            calls: stop === "tools" ? calls : [],
            stop,
            usage: {
              inputTokens: res.usage.input_tokens,
              outputTokens: res.usage.output_tokens,
              cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
              cacheCreationTokens: res.usage.cache_creation_input_tokens ?? 0,
            },
          };
        },
      };
    },
  };
}

function toolResult(r: ToolResult): Block {
  const content: Anthropic.Beta.Messages.BetaToolResultBlockParam["content"] = [{ type: "text", text: r.text || "ok" }];
  if (r.imagePng) content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: r.imagePng } });
  return { type: "tool_result", tool_use_id: r.id, content, is_error: r.isError };
}
