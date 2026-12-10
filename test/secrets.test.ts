import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { test } from "node:test";
import { hostAllowed } from "../src/browser.js";
import { needs, probe } from "../src/check.js";
import { load } from "../src/load.js";
import { Secret, Vault, redact, resolveRef } from "../src/secrets.js";
import { totp } from "../src/totp.js";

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

test("bitwarden vault reads all secrets in one bws secret list call", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-bw-"));
  const binDir = path.join(tmp, "bin");
  const countFile = path.join(tmp, "calls");
  fs.mkdirSync(binDir);
  const bws = path.join(binDir, "bws");
  const seed = "JBSWY3DPEHPK3PXP";
  fs.writeFileSync(
    bws,
    `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--access-token")) process.exit(2);
if (!process.env.BWS_ACCESS_TOKEN) process.exit(3);
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) : 0;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
console.log(JSON.stringify([
  { key: "app-owner/password", value: "bw-pass-1" },
  { key: "github-owner/totp-seed", value: ${JSON.stringify(seed)} },
  { key: "inbox/token", value: "tok-123" }
]));
`,
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  const prevToken = process.env.BWS_ACCESS_TOKEN;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
    process.env.BWS_ACCESS_TOKEN = "bws-test-token";
    const v = new Vault({ kind: "bitwarden", project: "00000000-0000-0000-0000-000000000001" });
    assert.equal(v.read("app-owner", "password").reveal(), "bw-pass-1");
    assert.equal(resolveRef("vault:inbox/token", v).reveal(), "tok-123");
    assert.equal(v.totp("github-owner").reveal(), totp(seed));
    assert.equal(fs.readFileSync(countFile, "utf8"), "1");
    assert.throws(() => v.read("app-owner", "missing"), /not in Bitwarden project/);
  } finally {
    process.env.PATH = prevPath;
    if (prevToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = prevToken;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bitwarden vault rejects duplicate keys and missing BWS_ACCESS_TOKEN without leaking", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-bw-dup-"));
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, "bws"),
    `#!/usr/bin/env node
console.log(JSON.stringify([{ key: "a/b", value: "secret-val" }, { key: "a/b", value: "other-val" }]));
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(tmp, "soundcheck.yaml"),
    `version: 1
name: demo
targets: { prod: { url: https://example.com } }
vault: { kind: bitwarden, project: "00000000-0000-0000-0000-000000000001" }
app: { signIn: { kind: password-form } }
accounts: { owner: {} }
areas: "areas/*.yaml"
`,
  );
  fs.mkdirSync(path.join(tmp, "areas"));
  fs.writeFileSync(path.join(tmp, "areas/a.yaml"), `id: a\ntitle: A\njourneys:\n  - id: j\n    as: owner\n    steps:\n      - script: { run: "true" }\n`);
  const prevPath = process.env.PATH;
  const prevToken = process.env.BWS_ACCESS_TOKEN;
  try {
    delete process.env.BWS_ACCESS_TOKEN;
    const noTok = new Vault({ kind: "bitwarden", project: "p" });
    assert.throws(() => noTok.read("a", "b"), /BWS_ACCESS_TOKEN is not set/);

    const { project } = load(tmp);
    const bad = await probe(project!, needs(project!));
    assert.ok([...bad.values()].some((msg) => /BWS_ACCESS_TOKEN/.test(msg)));

    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
    process.env.BWS_ACCESS_TOKEN = "bws-test-token";
    const dup = new Vault({ kind: "bitwarden", project: "p" });
    assert.throws(() => dup.read("a", "b"), (e: Error) => /duplicate secret key "a\/b"/.test(e.message) && !e.message.includes("secret-val"));
  } finally {
    process.env.PATH = prevPath;
    if (prevToken === undefined) delete process.env.BWS_ACCESS_TOKEN;
    else process.env.BWS_ACCESS_TOKEN = prevToken;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
