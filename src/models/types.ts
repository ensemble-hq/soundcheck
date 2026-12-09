/**
 * What a runner needs from a model, whatever the provider: a conversation with tools that it
 * drives one turn at a time. Each provider keeps its own message history in its own shape.
 * Plugins: src/models/anthropic.ts (the Anthropic SDK) and src/models/openai-compatible.ts
 * (any server that speaks the OpenAI Chat Completions API: OpenAI, local servers, gateways).
 */
export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the input (an object). */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed from the model's output: validate before use. Null when it wasn't valid JSON. */
  input: unknown;
}

export interface ToolResult {
  id: string;
  text: string;
  /** A PNG, base64, for tools that look at the page. */
  imagePng?: string;
  isError?: boolean;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface Turn {
  text: string;
  calls: ToolCall[];
  /** Why the model stopped: "tools" (it called some), "done" (it answered), "limit" (ran out of output), "refused". */
  stop: "tools" | "done" | "limit" | "refused";
  usage: Usage;
}

export interface Conversation {
  /**
   * Sends the first user message, or the results of the last turn's tool calls (with optional
   * text). `images` (base64 PNGs) go with the text, after it.
   */
  send(input: { text?: string; results?: ToolResult[]; images?: string[] }): Promise<Turn>;
  readonly label: string;
}

export interface ModelPlugin {
  start(opts: { system: string; tools: ToolDef[] }): Conversation;
}
