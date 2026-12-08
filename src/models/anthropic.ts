/**
 * The Anthropic plugin, on the official SDK. Adaptive thinking, the effort the contract sets
 * (medium by default), and server-side refusal fallbacks (`fallbacks: "default"`), so a declined
 * turn is retried on the platform's fallback model inside the same call instead of ending the run.
 * The key comes from `apiKey` in the contract, else ANTHROPIC_API_KEY.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Model } from "../contract.js";
import type { Vault } from "../secrets.js";
import { resolveRef } from "../secrets.js";
import type { Conversation, ModelPlugin, ToolDef, ToolResult, Turn } from "./types.js";

type Msg = Anthropic.Beta.Messages.BetaMessageParam;
type Block = Anthropic.Beta.Messages.BetaContentBlockParam;

export function anthropicModel(cfg: Model, vault: Vault): ModelPlugin {
  const client = new Anthropic({
    apiKey: cfg.apiKey ? resolveRef(cfg.apiKey, vault).reveal() : undefined,
    baseURL: cfg.baseUrl ? resolveRef(cfg.baseUrl, vault).reveal() : undefined,
  });
  return {
    start({ system, tools }: { system: string; tools: ToolDef[] }): Conversation {
      const messages: Msg[] = [];
      const apiTools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema }));
      return {
        label: `anthropic/${cfg.model}`,
        async send({ text, results, images }): Promise<Turn> {
          const content: Block[] = [];
          for (const r of results ?? []) content.push(toolResult(r));
          if (text) content.push({ type: "text", text });
          for (const data of images ?? []) content.push({ type: "image", source: { type: "base64", media_type: "image/png", data } });
          messages.push({ role: "user", content });
          const res = await client.beta.messages.create({
            model: cfg.model,
            max_tokens: cfg.maxOutputTokens,
            system,
            tools: apiTools,
            messages,
            thinking: { type: "adaptive" },
            output_config: { effort: cfg.effort ?? "medium" },
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          });
          // The whole content goes back, thinking blocks included, so the next turn continues it.
          messages.push({ role: "assistant", content: res.content as Block[] });
          const calls = res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input ?? null }] : []));
          const said = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
          const stop: Turn["stop"] =
            res.stop_reason === "refusal" ? "refused" : res.stop_reason === "max_tokens" ? "limit" : calls.length ? "tools" : "done";
          return { text: said, calls: stop === "tools" ? calls : [], stop, usage: { inputTokens: res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0), outputTokens: res.usage.output_tokens } };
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
