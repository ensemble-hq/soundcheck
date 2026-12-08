/**
 * Typed checks: expectations the runner verifies itself, not a model. They sit next to prose
 * expectations in an explore step's `expect`, and `api` is also a step of its own.
 *
 * - `text`: visible text on the page, in any frame. `role` (with `name`): an element from the
 *   accessibility tree, like a button named "Publish".
 * - `url`: a regular expression the page's URL matches.
 * - `email`: a message arrived at a test inbox address since the step started, with a subject
 *   and a body that match.
 * - `api`: an HTTP call (a token from the vault, by reference) answers with a status, and values
 *   in its JSON match.
 *
 * Each takes `within` ("30s", "2m"): poll until it is true or the time is up ("eventually").
 * Without it, a check looks once. A check only looks: it never retries an action.
 *
 * API calls are held to the hosts the contract allows the account (the same list as the
 * browser), don't follow redirects, and send the token only there. Anything a check reports is
 * redacted.
 */
import type { Page } from "@playwright/test";
import type { z } from "zod";
import { allowedHosts, hostAllowed } from "./browser.js";
import { poll, pageShows, type Check } from "./conditions.js";
import type { RunContext } from "./context.js";
import type { ApiCall, EmailCheck, JsonMatch, TypedCheck } from "./contract.js";
import { emailOf } from "./load.js";
import { redact, resolveRef } from "./secrets.js";

export { ApiCall, Duration, EmailCheck, JsonMatch, TypedCheck } from "./contract.js";
export const ms = (d: string) => Number(d.slice(0, -1)) * (d.endsWith("m") ? 60_000 : 1000);

export const checkKind = (c: TypedCheck): "text" | "role" | "url" | "email" | "api" =>
  "text" in c ? "text" : "role" in c ? "role" : "url" in c ? "url" : "email" in c ? "email" : "api";

/** A check in words, for prompts, summaries and results. */
export function describeCheck(c: TypedCheck): string {
  const w = c.within ? ` (within ${c.within})` : "";
  if ("text" in c) return `the page shows "${c.text}"${w}`;
  if ("role" in c) return `the page has a ${c.role}${c.name ? ` named "${c.name}"` : ""}${w}`;
  if ("url" in c) return `the URL matches /${c.url}/${w}`;
  if ("email" in c) {
    const e = c.email;
    return `an email${e.to ? ` to ${e.to}` : ""}${e.subject ? ` with subject /${e.subject}/` : ""}${e.body ? ` and text /${e.body}/` : ""} arrives${w}`;
  }
  const a = c.api;
  return `${a.method} ${a.url} answers ${a.status ?? "2xx"}${a.json ? ` with ${Object.entries(a.json).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(", ")}` : ""}${w}`;
}

/** Fills `${env:NAME}` in every string of a check. */
export function fillCheck(c: TypedCheck, fill: (s: string) => string): TypedCheck {
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? fill(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(c) as TypedCheck;
}

export interface CheckEnv {
  ctx: RunContext;
  account?: string;
  /** The open page, for text, role and url. */
  page?: Page;
  /** When the step started: emails before it don't count. */
  since: number;
}

/** Runs one check, polling for `within` when it has one. */
export async function runCheck(env: CheckEnv, c: TypedCheck): Promise<Check & { ms: number }> {
  // Polling repeats the call: only for calls that only read.
  if ("api" in c && c.within && !["GET", "HEAD"].includes(c.api.method)) return { ok: false, saw: `within repeats the call, so it is only for GET or HEAD, not ${c.api.method}`, ms: 0 };
  const every = "email" in c ? 3000 : "api" in c ? 2000 : 1000;
  const r = await poll(() => once(env, c), c.within ? ms(c.within) : 0, every);
  return { ...r, saw: redact(r.saw) };
}

async function once(env: CheckEnv, c: TypedCheck): Promise<Check> {
  if ("api" in c) return apiCheck(env, c.api);
  if ("email" in c) return emailCheck(env, c.email);
  const page = env.page;
  if (!page) return { ok: false, saw: "no page to check" };
  if ("url" in c) {
    let re: RegExp;
    try {
      re = new RegExp(c.url);
    } catch {
      return { ok: false, saw: `"${c.url}" is not a valid regular expression` };
    }
    return { ok: re.test(page.url()), saw: `the URL is ${page.url()}` };
  }
  if ("text" in c) {
    const ok = await pageShows(page, c.text);
    return { ok, saw: ok ? `the page shows "${c.text}"` : `the page does not show "${c.text}"` };
  }
  const what = `a ${c.role}${c.name ? ` named "${c.name}"` : ""}`;
  for (const frame of page.frames()) {
    const n = await frame
      .getByRole(c.role as Parameters<Page["getByRole"]>[0], c.name ? { name: c.name } : {})
      .filter({ visible: true })
      .count()
      .catch(() => 0);
    if (n > 0) return { ok: true, saw: `the page has ${what}` };
  }
  return { ok: false, saw: `the page has no ${what}` };
}

async function emailCheck(env: CheckEnv, e: z.infer<typeof EmailCheck>): Promise<Check> {
  const { ctx } = env;
  if (!ctx.inbox) return { ok: false, saw: "this project has no inbox" };
  const to = e.to ? (e.to.includes("@") ? e.to : emailOf(ctx.project, e.to)) : env.account ? emailOf(ctx.project, env.account) : null;
  if (!to) return { ok: false, saw: "no address: set email.to, or run the journey as an account" };
  const subject = e.subject ? new RegExp(e.subject, "i") : null;
  const body = e.body ? new RegExp(e.body, "i") : null;
  const list = (await ctx.inbox.list(to, env.since - 5_000)).filter((m) => !subject || subject.test(m.subject)).sort((a, b) => b.receivedAt - a.receivedAt);
  if (!list.length) return { ok: false, saw: `no email to ${to}${subject ? ` with a subject matching ${subject}` : ""} since the step started` };
  if (!body) return { ok: true, saw: `email to ${to}: "${list[0].subject}"` };
  for (const m of list.slice(0, 10)) {
    const full = await ctx.inbox.read(m.key);
    if (body.test(full.text) || body.test(full.html.replace(/<[^>]+>/g, " "))) return { ok: true, saw: `email to ${to}: "${m.subject}", its text matches ${body}` };
  }
  return { ok: false, saw: `${list.length} email(s) to ${to}${subject ? ` matching ${subject}` : ""}, none with text matching ${body}` };
}

async function apiCheck(env: CheckEnv, a: ApiCall): Promise<Check> {
  const { ctx } = env;
  const url = new URL(a.url, ctx.target.url);
  if (!/^https?:$/.test(url.protocol)) return { ok: false, saw: `${url.protocol} is not http or https` };
  if (!hostAllowed(url.host, allowedHosts(ctx, env.account))) return { ok: false, saw: `${url.host} is not an allowed host` };
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(a.headers ?? {})) headers[k.toLowerCase()] = resolveRef(v, ctx.vault).reveal();
  if (a.token) {
    const t = resolveRef(a.token, ctx.vault).reveal();
    if (a.tokenHeader) headers[a.tokenHeader.toLowerCase()] = t;
    else headers.authorization = `Bearer ${t}`;
  }
  let body: string | undefined;
  if (a.body !== undefined) {
    body = JSON.stringify(a.body);
    headers["content-type"] ??= "application/json";
  }
  const where = `${a.method} ${url.pathname}${url.search ? "?…" : ""}`;
  let res: Response;
  try {
    res = await fetch(url, { method: a.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    return { ok: false, saw: `${where} failed: ${(err as Error).message}` };
  }
  const text = await res.text().catch(() => "");
  const want = a.status === undefined ? null : Array.isArray(a.status) ? a.status : [a.status];
  const statusOk = want ? want.includes(res.status) : res.status >= 200 && res.status < 300;
  const saw = [`${where} answered ${res.status}`];
  if (!statusOk) return { ok: false, saw: `${saw[0]}, not ${want ? want.join(" or ") : "2xx"}` };
  let doc: unknown;
  try {
    doc = text ? JSON.parse(text) : undefined;
  } catch {
    if (a.json) return { ok: false, saw: `${saw[0]}, and its answer is not JSON` };
  }
  if (!a.json) return { ok: true, saw: saw[0], doc };
  let ok = true;
  for (const [p, m] of Object.entries(a.json)) {
    let got: { found: boolean; value?: unknown };
    try {
      got = jsonPath(doc, p);
    } catch (err) {
      ok = false;
      saw.push((err as Error).message);
      continue;
    }
    const r = matchValue(got, m);
    if (!r) ok = false;
    saw.push(`${p} ${got.found ? `is ${short(got.value)}` : "is not there"}${r ? "" : ` (wanted ${JSON.stringify(m)})`}`);
  }
  return { ok, saw: saw.join("; "), doc };
}

const short = (v: unknown) => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

function matchValue(got: { found: boolean; value?: unknown }, m: z.infer<typeof JsonMatch>): boolean {
  if (m !== null && typeof m === "object") {
    if ("exists" in m) return got.found === m.exists;
    return got.found && new RegExp(m.matches).test(typeof got.value === "string" ? got.value : JSON.stringify(got.value));
  }
  return got.found && got.value === m;
}

/**
 * A small JSONPath: `$`, `.key`, `["key"]` or `['key']`, `[n]` (negative counts from the end),
 * and `.length` of an array or string.
 */
export function jsonPath(doc: unknown, p: string): { found: boolean; value?: unknown } {
  if (!p.startsWith("$")) throw new Error(`${p}: a JSON path starts with $`);
  const parts: Array<string | number> = [];
  const re = /\.([A-Za-z_$][\w$-]*)|\[(-?\d+)\]|\[(?:"([^"]*)"|'([^']*)')\]/y;
  re.lastIndex = 1;
  while (re.lastIndex < p.length) {
    const m = re.exec(p);
    if (!m) throw new Error(`${p}: can't read the path from "${p.slice(re.lastIndex)}"`);
    parts.push(m[2] !== undefined ? Number(m[2]) : (m[1] ?? m[3] ?? m[4]));
  }
  let cur: unknown = doc;
  for (const k of parts) {
    if (k === "length" && (Array.isArray(cur) || typeof cur === "string")) {
      cur = cur.length;
      continue;
    }
    if (typeof k === "number") {
      if (!Array.isArray(cur)) return { found: false };
      const i = k < 0 ? cur.length + k : k;
      if (i < 0 || i >= cur.length) return { found: false };
      cur = cur[i];
      continue;
    }
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, k)) return { found: false };
    cur = (cur as Record<string, unknown>)[k];
  }
  return { found: true, value: cur };
}
