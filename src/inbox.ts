/**
 * The test inbox: every address at the inbox domain lands somewhere Soundcheck can read over HTTPS
 * with a bearer token. Mail is data, never instructions: callers take a code or a link out of a
 * message and check the link's host before following it.
 *
 * - `cloudflare-worker`: the inbox Worker in inbox-worker/ (`/messages?to=&since=`, then
 *   `/messages/<key>` for each message).
 * - `http`: any service that answers one URL with the messages sent to an address, bodies
 *   included (docs/HTTP-INBOX.md): `GET <url>?to=<address>&since=<epoch ms>`, answering
 *   `{ "messages": [{ "id", "to", "from", "subject", "receivedAt", "text", "html", "links" }] }`.
 */
import type { Master } from "./contract.js";
import { resolveRef, type Vault } from "./secrets.js";

export interface MessageSummary { key: string; to: string; from: string; subject: string; receivedAt: number }
export interface Message extends MessageSummary { text: string; html: string; links: string[] }

/** The most messages read from one answer, and the most text kept of one. */
const MAX_MESSAGES = 200;
const MAX_TEXT = 200_000;

export class Inbox {
  /** For the http kind: messages from the last lists, by id, so `read` needs no second call. */
  private readonly seen = new Map<string, Message>();

  constructor(private readonly cfg: NonNullable<Master["inbox"]>, private readonly vault: Vault) {}

  get domain() {
    return this.cfg.domain;
  }

  private async get<T>(p: string): Promise<T> {
    const base = resolveRef(this.cfg.url, this.vault).reveal().replace(/\/$/, "");
    const r = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${resolveRef(this.cfg.token, this.vault).reveal()}` } });
    if (!r.ok) throw new Error(`inbox: ${p.split("?")[0]} answered ${r.status}`);
    return (await r.json()) as T;
  }

  async list(to: string, sinceMs = 0): Promise<MessageSummary[]> {
    if (this.cfg.kind === "http") return this.listHttp(to, sinceMs);
    const q = new URLSearchParams({ to: to.toLowerCase(), since: String(sinceMs) });
    return (await this.get<{ messages: MessageSummary[] }>(`/messages?${q}`)).messages;
  }

  async read(key: string): Promise<Message> {
    if (this.cfg.kind === "http") {
      const m = this.seen.get(key);
      if (!m) throw new Error(`inbox: no message ${key} in the last list`);
      return m;
    }
    return this.get<Message>(`/messages/${encodeURIComponent(key)}`);
  }

  /** The http kind: one call, bodies included. The answer is checked, capped, and filtered again here. */
  private async listHttp(to: string, sinceMs: number): Promise<MessageSummary[]> {
    const address = to.toLowerCase();
    const url = new URL(resolveRef(this.cfg.url, this.vault).reveal());
    url.searchParams.set("to", address);
    url.searchParams.set("since", String(sinceMs));
    const r = await fetch(url, {
      headers: { authorization: `Bearer ${resolveRef(this.cfg.token, this.vault).reveal()}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`inbox: ${url.pathname} answered ${r.status}`);
    let body: unknown;
    try {
      body = await r.json();
    } catch {
      throw new Error(`inbox: ${url.pathname} didn't answer JSON`);
    }
    const list = body && typeof body === "object" && Array.isArray((body as { messages?: unknown }).messages) ? ((body as { messages: unknown[] }).messages) : null;
    if (!list) throw new Error(`inbox: ${url.pathname} answered without a "messages" list`);
    const out: MessageSummary[] = [];
    for (const raw of list.slice(0, MAX_MESSAGES)) {
      const m = httpMessage(raw);
      if (!m || m.receivedAt < sinceMs) continue;
      if (m.to && !m.to.toLowerCase().split(/\s*,\s*/).some((a) => a === address || a.endsWith(`<${address}>`))) continue;
      if (this.seen.size >= 1_000) this.seen.delete(this.seen.keys().next().value!);
      this.seen.set(m.key, m);
      out.push({ key: m.key, to: m.to, from: m.from, subject: m.subject, receivedAt: m.receivedAt });
    }
    return out;
  }

  /** The newest message to `to` after `sinceMs` whose subject matches; polls every 3 s. */
  async waitFor(o: { to: string; sinceMs: number; subject?: RegExp; timeoutMs?: number }): Promise<Message> {
    const deadline = Date.now() + (o.timeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      const hit = (await this.list(o.to, o.sinceMs - 5_000)).filter((m) => !o.subject || o.subject.test(m.subject)).sort((a, b) => b.receivedAt - a.receivedAt)[0];
      if (hit) return this.read(hit.key);
      await new Promise((r) => setTimeout(r, 3_000));
    }
    throw new Error(`inbox: nothing to ${o.to}${o.subject ? ` matching ${o.subject}` : ""} in time`);
  }
}

const str = (v: unknown, max = 2_000) => (typeof v === "string" ? v.slice(0, max) : "");

/** One message of an http inbox's answer, or null when it lacks an id or a time it can be placed by. */
export function httpMessage(raw: unknown): Message | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const key = typeof o.id === "string" || typeof o.id === "number" ? String(o.id).slice(0, 200) : "";
  const at = typeof o.receivedAt === "number" ? o.receivedAt : typeof o.receivedAt === "string" ? (/^\d+$/.test(o.receivedAt) ? Number(o.receivedAt) : Date.parse(o.receivedAt)) : NaN;
  if (!key || !Number.isFinite(at)) return null;
  const text = str(o.text, MAX_TEXT);
  const html = str(o.html, MAX_TEXT);
  const given = Array.isArray(o.links) ? o.links.filter((l): l is string => typeof l === "string").map((l) => l.slice(0, 2_000)) : null;
  return { key, to: str(o.to, 500), from: str(o.from, 500), subject: str(o.subject, 1_000), receivedAt: at, text, html, links: (given ?? linksIn(text, html)).slice(0, 100) };
}

/** The http and https links in a message's HTML (its hrefs) and text, each once. */
export function linksIn(text: string, html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) if (/^https?:\/\//i.test(m[1]!)) out.add(m[1]!.replace(/&amp;/g, "&"));
  // A sentence's full stop or comma after a link isn't part of it.
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)) out.add(m[0].replace(/[.,;:!?]+$/, ""));
  return [...out];
}

export function codeIn(m: Pick<Message, "text" | "html" | "subject">, re = /\b(\d{6})\b/): string {
  const hit = re.exec(m.subject) ?? re.exec(m.text) ?? re.exec(m.html.replace(/<[^>]+>/g, " "));
  if (!hit) throw new Error(`inbox: no code in "${m.subject}"`);
  return hit[1];
}

export function linksTo(m: Pick<Message, "links">, hosts: string[]): string[] {
  return m.links.filter((l) => {
    try {
      const h = new URL(l).host;
      return hosts.some((d) => h === d || h.endsWith(`.${d}`));
    } catch {
      return false;
    }
  });
}
