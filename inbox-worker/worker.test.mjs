// npm install && node --test worker.test.mjs
// The worker with an in-memory KV: email() stores a parsed message; fetch() refuses a missing token,
// lists by recipient, and reads one message with its links.
import { test } from "node:test";
import assert from "node:assert/strict";
import w from "./worker.js";

function kv() {
  const store = new Map();
  return {
    async put(k, v, o) { store.set(k, { v, m: o.metadata }); },
    async get(k) { return store.get(k)?.v ?? null; },
    async list({ prefix }) { return { keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([name, x]) => ({ name, metadata: x.m })), list_complete: true }; },
  };
}
const raw = "From: Ensemble <no-reply@shipensemble.com>\r\nTo: owner-a@e2e.ensmbl.dev\r\nSubject: Your code is 123456\r\nContent-Type: text/html\r\n\r\n<p>Use 123456</p><a href=\"https://app.shipensemble.com/reset-password?token=abc&amp;x=1\">Reset</a>\r\n";
const get = (env, p, token = "t0k") => w.fetch(new Request(`https://inbox.test${p}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env);

test("stores, lists by recipient, reads, and refuses without the token", async () => {
  const env = { INBOX: kv(), INBOX_TOKEN: "t0k" };
  await w.email({ raw: new Blob([raw]).stream(), to: "Owner-A@e2e.ensmbl.dev", from: "no-reply@shipensemble.com" }, env);
  assert.equal((await get(env, "/messages?to=owner-a@e2e.ensmbl.dev", null)).status, 401);
  assert.equal((await get(env, "/messages?to=owner-a@e2e.ensmbl.dev", "wrong")).status, 401);
  const { messages } = await (await get(env, "/messages?to=owner-a@e2e.ensmbl.dev&since=0")).json();
  assert.equal(messages.length, 1);
  assert.equal((await (await get(env, `/messages?to=owner-a@e2e.ensmbl.dev&since=${Date.now() + 1000}`)).json()).messages.length, 0);
  const one = await (await get(env, `/messages/${encodeURIComponent(messages[0].key)}`)).json();
  assert.equal(one.subject, "Your code is 123456");
  assert.deepEqual(one.links, ["https://app.shipensemble.com/reset-password?token=abc&x=1"]);
  assert.equal((await get(env, "/messages/other-key")).status, 404);
});
