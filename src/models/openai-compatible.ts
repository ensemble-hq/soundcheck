/**
 * The OpenAI-compatible plugin: any server that speaks the Chat Completions API (OpenAI itself,
 * local model servers, gateways). `baseUrl` points at the server; the key comes from `apiKey`,
 * else OPENAI_API_KEY. The `openai` package is an optional peer dependency, loaded only here.
 */
import type { Model } from "../contract.js";
import type { Vault } from "../secrets.js";
import { resolveRef } from "../secrets.js";
import type { Conversation, ModelPlugin, ToolDef, Turn } from "./types.js";

export async function openaiCompatibleModel(cfg: Model, vault: Vault): Promise<ModelPlugin> {
  let OpenAI: typeof import("openai").default;
  try {
    OpenAI = (await import("openai")).default;
  } catch {
    throw new Error(`model ${cfg.model}: the openai-compatible provider needs the "openai" package (npm i openai)`);
  }
  const client = new OpenAI({
    apiKey: cfg.apiKey ? resolveRef(cfg.apiKey, vault).reveal() : process.env.OPENAI_API_KEY ?? "none",
    baseURL: cfg.baseUrl ? resolveRef(cfg.baseUrl, vault).reveal() : undefined,
  });
  return {
    start({ system, tools }: { system: string; tools: ToolDef[] }): Conversation {
      // Kept loose: the shapes are the Chat Completions wire format.
      const messages: any[] = [{ role: "system", content: system }];
      const apiTools = tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
      return {
        label: `openai-compatible/${cfg.model}`,
        async send({ text, results, images: extra }): Promise<Turn> {
          const images: string[] = [];
          for (const r of results ?? []) {
            messages.push({ role: "tool", tool_call_id: r.id, content: (r.isError ? "ERROR: " : "") + (r.text || "ok") });
            if (r.imagePng) images.push(r.imagePng);
          }
          // Tool messages can't carry images in this API: they follow as one user message.
          images.push(...(extra ?? []));
          if (text || images.length) {
            messages.push({
              role: "user",
              content: [
                ...(text ? [{ type: "text", text }] : [{ type: "text", text: "Screenshots from the last tool calls." }]),
                ...images.map((b64) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } })),
              ],
            });
          }
          const res = await client.chat.completions.create({
            model: cfg.model,
            messages,
            tools: apiTools,
            max_completion_tokens: cfg.maxOutputTokens,
            ...(cfg.effort ? { reasoning_effort: cfg.effort === "xhigh" || cfg.effort === "max" ? "high" : cfg.effort } : {}),
          } as any);
          const choice = res.choices[0];
          const msg = choice?.message;
          messages.push(msg);
          const calls = (msg?.tool_calls ?? []).flatMap((c: any) => {
            if (c.type !== "function") return [];
            let input: unknown = null;
            try {
              input = JSON.parse(c.function.arguments || "{}");
            } catch {}
            return [{ id: c.id, name: c.function.name, input }];
          });
          const stop: Turn["stop"] =
            msg?.refusal ? "refused" : choice?.finish_reason === "length" ? "limit" : calls.length ? "tools" : "done";
          const promptTokens = res.usage?.prompt_tokens ?? 0;
          const cachedTokens = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
          return {
            text: msg?.content ?? msg?.refusal ?? "",
            calls,
            stop,
            usage: {
              inputTokens: Math.max(0, promptTokens - cachedTokens),
              outputTokens: res.usage?.completion_tokens ?? 0,
              ...(cachedTokens ? { cacheReadTokens: cachedTokens } : {}),
            },
          };
        },
      };
    },
  };
}
