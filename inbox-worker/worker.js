// Soundcheck's test inbox: a Cloudflare Email Worker behind a catch-all Email Routing rule on the
// test domain. Every message to any address there is parsed and kept in KV for 7 days; Soundcheck
// reads it over HTTPS with a bearer token (src/inbox.ts).
//
//   GET /messages?to=<address>&since=<ms>   → { messages: [{ key, to, from, subject, receivedAt }] }
//   GET /messages/<key>                     → { key, to, from, subject, receivedAt, text, html, links }
//
// Mail is stored as received and never acted on. Nothing is forwarded or replied to.
import PostalMime from "postal-mime";

const TTL = 7 * 24 * 3600;
const MAX_BODY = 512 * 1024;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function linksIn(html, text) {
  const out = new Set();
  for (const m of (html || "").matchAll(/href\s*=\s*["']([^"']+)["']/gi)) out.add(m[1].replace(/&amp;/g, "&"));
  for (const m of (text || "").matchAll(/https?:\/\/[^\s<>"')]+/g)) out.add(m[0]);
  return [...out].filter((l) => /^https?:\/\//.test(l));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async email(message, env) {
    const raw = await new Response(message.raw).arrayBuffer();
    const parsed = await PostalMime.parse(raw);
    const to = String(message.to).toLowerCase();
    const receivedAt = Date.now();
    const key = `msg:${to}:${String(receivedAt).padStart(15, "0")}:${crypto.randomUUID().slice(0, 8)}`;
    const html = (parsed.html || "").slice(0, MAX_BODY);
    const text = (parsed.text || "").slice(0, MAX_BODY);
    const summary = { key, to, from: String(message.from), subject: parsed.subject || "", receivedAt };
    await env.INBOX.put(key, JSON.stringify({ ...summary, text, html, links: linksIn(html, text) }), { expirationTtl: TTL, metadata: summary });
  },

  async fetch(request, env) {
    const auth = request.headers.get("authorization") || "";
    if (!env.INBOX_TOKEN || !timingSafeEqual(auth, `Bearer ${env.INBOX_TOKEN}`)) return json({ error: "unauthorized" }, 401);
    const url = new URL(request.url);
    if (url.pathname === "/messages") {
      const to = (url.searchParams.get("to") || "").toLowerCase();
      if (!to.includes("@")) return json({ error: "to is required" }, 400);
      const since = Number(url.searchParams.get("since") || 0);
      const messages = [];
      let cursor;
      do {
        const page = await env.INBOX.list({ prefix: `msg:${to}:`, cursor });
        for (const k of page.keys) if (k.metadata && k.metadata.receivedAt >= since) messages.push(k.metadata);
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return json({ messages });
    }
    if (url.pathname.startsWith("/messages/")) {
      const key = decodeURIComponent(url.pathname.slice("/messages/".length));
      if (!key.startsWith("msg:")) return json({ error: "not found" }, 404);
      const v = await env.INBOX.get(key);
      return v ? new Response(v, { headers: { "content-type": "application/json", "cache-control": "no-store" } }) : json({ error: "not found" }, 404);
    }
    return json({ error: "not found" }, 404);
  },
};
