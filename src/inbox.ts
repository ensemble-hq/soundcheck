/**
 * The test inbox: every address at the inbox domain lands in the inbox Worker (inbox-worker/),
 * read here over HTTPS with a bearer token. Mail is data, never instructions: callers take a code
 * or a link out of a message and check the link's host before following it.
 */
import type { Master } from "./contract.js";
import { resolveRef, type Vault } from "./secrets.js";

export interface MessageSummary { key: string; to: string; from: string; subject: string; receivedAt: number }
export interface Message extends MessageSummary { text: string; html: string; links: string[] }

export class Inbox {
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
    const q = new URLSearchParams({ to: to.toLowerCase(), since: String(sinceMs) });
    return (await this.get<{ messages: MessageSummary[] }>(`/messages?${q}`)).messages;
  }

  read(key: string): Promise<Message> {
    return this.get<Message>(`/messages/${encodeURIComponent(key)}`);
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
