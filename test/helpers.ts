// Shared by the tests: a local web server, a project folder written from YAML, and a scripted
// model that plays a fixed list of turns. No test calls a real model or leaves this machine.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ModelPlugin, ToolResult, Turn } from "../src/models/types.js";

export type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

/** Serves `pages` (path to HTML, or a handler) on 127.0.0.1. */
export async function serve(pages: Record<string, string | Handler>): Promise<{ base: string; port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const p = pages[new URL(req.url ?? "/", "http://x").pathname];
      if (typeof p === "function") return p(req, res, body);
      if (p === undefined) return res.writeHead(404).end("not found");
      res.writeHead(200, { "content-type": "text/html" }).end(p);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, port, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

/** Writes a project (soundcheck.yaml and areas/*.yaml) to a new temporary folder. */
export function project(master: string, areas: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-"));
  fs.mkdirSync(path.join(dir, "areas"));
  fs.writeFileSync(path.join(dir, "soundcheck.yaml"), master);
  for (const [id, text] of Object.entries(areas)) fs.writeFileSync(path.join(dir, "areas", `${id}.yaml`), text);
  process.env.SOUNDCHECK_STATE_DIR = path.join(dir, "state");
  return dir;
}

export const turn = (calls: Turn["calls"], text = ""): Turn => ({ text, calls, stop: calls.length ? "tools" : "done", usage: { inputTokens: 100, outputTokens: 10 } });

let ids = 0;
/** A tool call. */
export const call = (name: string, input: unknown = {}) => ({ id: `c${++ids}`, name, input });

/** The ref of the first element whose line in a read_page result matches `re`. */
export function refOf(results: ToolResult[] | undefined, re: RegExp): string {
  for (const r of results ?? []) {
    for (const line of r.text.split("\n")) {
      if (!re.test(line)) continue;
      const m = line.match(/\[ref=([\w-]+)\]/) ?? line.match(/^\[(\d+)\]/);
      if (m) return m[1];
    }
  }
  throw new Error(`no element matching ${re} in:\n${results?.map((r) => r.text).join("\n")}`);
}

/**
 * A model that plays `script`, one entry per turn: each gets the results the runner sent and
 * returns the calls to make. After the last entry, it repeats the last one. `seen` collects every
 * conversation's system prompt and the text of every result.
 */
type Script = Array<(results: ToolResult[] | undefined, text: string | undefined) => Turn | Turn["calls"]>;

/** How many expectations a judge message lists. */
export const judgedCount = (text: string) => (text.split("## Expectations to judge")[1]?.split("## Evidence")[0].match(/^\d+\. /gm) ?? []).length;

/** A judge that finds every expectation met. */
export const approvingJudge: Script = [(_r, text) => [call("verdict", { expectations: Array.from({ length: judgedCount(text ?? "") }, (_, i) => ({ n: i + 1, verdict: "met", reason: "shown" })) })]];

/**
 * A model that plays `script`, one entry per turn: each gets the results the runner sent and
 * returns the calls to make. After the last entry, it repeats the last one. A judge conversation
 * (recognised by its system prompt) plays `o.judge` instead, by default one that finds everything
 * met. `seen` collects every system prompt, the text of every result, every text sent, and what
 * the judge was sent (text and image count).
 */
export function scripted(script: Script, o: { judge?: Script } = {}) {
  const seen = { system: [] as string[], results: [] as ToolResult[], texts: [] as string[], judge: [] as Array<{ text: string; images: number; model: string }> };
  const factory = (cfg?: { model: string }): ModelPlugin => ({
    start: ({ system }) => {
      seen.system.push(system);
      const isJudge = /independent judge/.test(system);
      const play = isJudge ? (o.judge ?? approvingJudge) : script;
      let n = 0;
      return {
        label: isJudge ? "fake/judge" : "fake/model",
        async send({ text, results, images }) {
          if (isJudge) seen.judge.push({ text: text ?? "", images: images?.length ?? 0, model: cfg?.model ?? "" });
          seen.results.push(...(results ?? []));
          if (text) seen.texts.push(text);
          const f = play[Math.min(n++, play.length - 1)];
          const out = f(results, text);
          return Array.isArray(out) ? turn(out) : out;
        },
      };
    },
  });
  return { factory, seen };
}

export const masterYaml = (base: string, extra = "") =>
  `version: 1\nname: Local\ntargets:\n  local: { url: "${base}" }\napp:\n  signIn: { kind: none }\nmodels:\n  explorer: { provider: anthropic, model: fake, pricePerMTok: { input: 1, output: 1 } }\n${extra}`;
