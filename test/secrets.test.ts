import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";
import { hostAllowed } from "../src/browser.js";
import { Secret, Vault, redact, resolveRef } from "../src/secrets.js";

test("a secret never prints", () => {
  const s = new Secret("hunter2");
  assert.equal(String(s), "[secret]");
  assert.equal(JSON.stringify({ s }), '{"s":"[secret]"}');
  assert.equal(inspect(s), "[secret]");
  assert.equal(`${s}`, "[secret]");
  assert.equal(s.reveal(), "hunter2");
});

test("the env vault and references", () => {
  process.env.SC_APP_OWNER_PASSWORD = "pw";
  process.env.SC_TOKEN = "tok";
  const v = new Vault({ kind: "env", prefix: "SC" });
  assert.equal(v.read("app-owner", "password").reveal(), "pw");
  assert.equal(resolveRef("vault:app-owner/password", v).reveal(), "pw");
  assert.equal(resolveRef("env:SC_TOKEN", v).reveal(), "tok");
  assert.equal(resolveRef("plain", v).reveal(), "plain");
  assert.throws(() => v.read("app-owner", "nope"), (e: Error) => !e.message.includes("pw"));
});

test("redact", () => {
  assert.equal(redact("GET /cb?code=abc&state=xyz"), "GET /cb?code=…&state=…");
  assert.equal(redact("Authorization: Bearer abc.def"), "Authorization: Bearer …");
  assert.equal(redact("Cookie: session_id=123; theme=dark"), "Cookie: session_id=…; theme=dark");
});

test("hosts", () => {
  const allowed = ["app.example.com", "*.preview.dev", "github.com"];
  assert.ok(hostAllowed("app.example.com", allowed));
  assert.ok(hostAllowed("x.preview.dev", allowed));
  assert.ok(hostAllowed("gist.github.com", allowed));
  assert.ok(!hostAllowed("evil.com", allowed));
  assert.ok(!hostAllowed("app.example.com.evil.com", allowed));
  assert.ok(!hostAllowed("notgithub.com", allowed));
});
