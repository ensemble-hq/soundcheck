// E2E change-awareness: a journey whose covered files are unchanged on the target since it
// passed is cached, not run. Both ways of knowing what the target runs: `checkout`, and a
// version URL answering a commit, read from a real git repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { filesAt } from "../src/changes.js";
import { FileLedgerStore } from "../src/ledger.js";
import { load } from "../src/load.js";
import { run } from "../src/run.js";
import { masterYaml, project, serve } from "./helpers.js";

const quiet = { log: () => {} };
const loaded = (dir: string) => {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
};
const statuses = async (dir: string, o = {}) =>
  (await run(loaded(dir), { ...quiet, ...o })).records.map((r) => `${r.journey}:${r.status}`);

const area = (covers: string, run2 = "true") =>
  `id: web\ntitle: Web\ncovers: ["lib/**"]\njourneys:\n  - id: billing\n    covers: [${covers}]\n    steps:\n      - script: { run: "${run2}" }\n      - script: { run: "true" }\n  - id: plain\n    steps:\n      - script: { run: "true" }\n`;

test("checkout: a journey runs again only when a file it covers changes", async () => {
  const bare = `id: bare\ntitle: Bare\njourneys:\n  - id: nocover\n    steps:\n      - script: { run: "true" }\n`;
  const dir = project(masterYaml("http://127.0.0.1:9").replace(`url: "http://127.0.0.1:9" }`, `url: "http://127.0.0.1:9", version: checkout }`), { web: area(`"src/billing/**"`), bare });
  for (const f of ["src/billing/a.ts", "src/other.ts", "lib/x.ts"]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), "1");
  }
  // Areas run in file order: bare, then web.
  assert.deepEqual(await statuses(dir), ["nocover:passed", "billing:passed", "billing:passed", "plain:passed"]);
  assert.deepEqual(await statuses(dir), ["nocover:passed", "billing:cached", "billing:cached", "plain:cached"], "no covers: always runs; the area's covers reach every journey in it");
  fs.writeFileSync(path.join(dir, "src/other.ts"), "2");
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:cached", "a file it doesn't cover");
  fs.writeFileSync(path.join(dir, "src/billing/a.ts"), "2");
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:passed", "a file it covers");
  fs.writeFileSync(path.join(dir, "lib/x.ts"), "2");
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:passed", "the area's covers count too");
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:cached");
  assert.deepEqual((await statuses(dir, { fresh: true })).find((x) => x.startsWith("billing")), "billing:passed");
  // --only runs what it's asked, and a part-run says nothing to the ledger.
  assert.deepEqual((await statuses(dir, { kinds: ["script"] })).find((x) => x.startsWith("billing")), "billing:passed");

  // A pass older than changes.ttl doesn't stand.
  // (Straight into the file: the store itself keeps the later of two entries.)
  const file = path.join(dir, ".soundcheck", "ledger.json");
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  d.units["e2e:web/billing"].at = new Date(Date.now() - 25 * 3_600_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(d));
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:passed");
});

test("checkout: a failed journey is never cached", async () => {
  const dir = project(masterYaml("http://127.0.0.1:9").replace(`url: "http://127.0.0.1:9" }`, `url: "http://127.0.0.1:9", version: checkout }`), { web: area(`"src/**"`, "test -f ok") });
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/a.ts"), "1");
  assert.deepEqual(await statuses(dir), ["billing:failed", "billing:skipped", "plain:passed"]);
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:failed");
  fs.writeFileSync(path.join(dir, "ok"), "");
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:passed");
  assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:cached");
});

test("version URL: the files as the deployed commit has them, not the checkout", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sc-git-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  const write = (f: string, c: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  };
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  write("src/billing/a.ts", "1");
  write("src/other.ts", "1");
  write("lib/x.ts", "1");
  let deployed = commit("one");
  const app = await serve({ "/version": (_q, r) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ build: { commit: deployed } })) });
  try {
    // The contract lives in e2e/, the repository one folder up.
    const dir = path.join(repo, "e2e");
    fs.mkdirSync(path.join(dir, "areas"), { recursive: true });
    fs.writeFileSync(path.join(dir, "soundcheck.yaml"), masterYaml(app.base).replace(`url: "${app.base}" }`, `url: "${app.base}", version: { url: /version, json: $.build.commit } }`) + "root: ..\n");
    fs.writeFileSync(path.join(dir, "areas", "web.yaml"), area(`"src/billing/**"`));
    process.env.SOUNDCHECK_STATE_DIR = path.join(repo, "state");
    const first = await run(loaded(dir), quiet);
    assert.equal(first.deployed.local.mode, "git");
    assert.equal(first.deployed.local.commit, deployed);
    assert.equal(first.records[0].status, "passed");
    assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:cached");

    // Editing the checkout changes nothing: the target still runs the deployed commit.
    write("src/billing/a.ts", "local edit");
    assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:cached");
    git("checkout", "--", "src/billing/a.ts");

    // A new deploy that changes only files it doesn't cover.
    write("src/other.ts", "2");
    deployed = commit("two");
    assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:cached");
    // One that changes a file it covers.
    write("src/billing/a.ts", "2");
    deployed = commit("three");
    assert.deepEqual((await statuses(dir)).find((x) => x.startsWith("billing")), "billing:passed");
    assert.equal((await new FileLedgerStore(path.join(dir, ".soundcheck", "ledger.json")).get(["e2e:web/billing"]))["e2e:web/billing"]?.commit, deployed);

    // A commit the repository doesn't have: can't tell, so it runs.
    deployed = "0123456789abcdef0123456789abcdef01234567";
    const lines: string[] = [];
    const r = await run(loaded(dir), { log: (l) => lines.push(l) });
    assert.equal(r.records[0].status, "passed");
    assert.match(lines.join("\n"), /isn't in the local repository/);

    // ls-tree from the root lists paths relative to it; excludes work.
    assert.deepEqual(filesAt(repo, git("rev-parse", "HEAD"), ["src/**", "!src/other.ts"]).map(([f]) => f), ["src/billing/a.ts"]);
  } finally {
    await app.close();
  }
});

test("the loader checks covers and version", () => {
  const dir = project(masterYaml("http://127.0.0.1:9").replace(`url: "http://127.0.0.1:9" }`, `url: "http://127.0.0.1:9", version: { url: /v, json: commit, tokenHeader: x-key } }`), {
    web: `id: web\ntitle: Web\ncovers: ["!x"]\njourneys:\n  - id: j\n    covers: ["!y"]\n    steps:\n      - script: { run: "true" }\n`,
  });
  const text = load(dir).problems.map((p) => `${p.where}: ${p.message}`).join("\n");
  for (const want of [/version\.json: a JSON path starts with \$/, /tokenHeader needs a token/, /^covers: covers only exclude/m, /journeys\.0\(j\)\.covers: covers only exclude/]) assert.match(text, want);
});
