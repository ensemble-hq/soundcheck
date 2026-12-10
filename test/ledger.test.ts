// The ledger stores. Every store passes the same checks: entries come back as written, a unit's
// later entry beats an earlier one whatever order they arrive in, workers writing side by side
// lose nothing, and namespaces stay apart. The file store always runs; Postgres, Redis and S3 run
// when a server is given:
//
//   SOUNDCHECK_TEST_POSTGRES=postgres://postgres:sc@127.0.0.1:55432/postgres
//   SOUNDCHECK_TEST_REDIS=redis://127.0.0.1:56379
//   SOUNDCHECK_TEST_S3=http://scadmin:scsecret123@127.0.0.1:59000/sc-test   (endpoint, keys, bucket)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FileLedgerStore, Ledger, ledgerConfig, openLedgerStore, type LedgerEntry, type LedgerStore } from "../src/ledger.js";
import { load } from "../src/load.js";
import { Vault } from "../src/secrets.js";
import { masterYaml, project } from "./helpers.js";

const vault = new Vault(undefined);
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const entry = (run: string, minutesAgo: number, status = "passed"): LedgerEntry => ({ fingerprint: `fp-${run}`, status, run, at: at(minutesAgo), summary: `from ${run}` });

/** A project whose contract keeps its ledger as `ledger` says (YAML), with a unique name. */
function projectWith(ledger: string) {
  const name = `ledger-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = project(masterYaml("http://127.0.0.1:9", `ledger: ${ledger}\nautomated:\n  tasks:\n    - { id: t, run: "true" }\n`).replace("name: Local", `name: ${name}`), {});
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}

function s3Env() {
  const u = new URL(process.env.SOUNDCHECK_TEST_S3!);
  const bucket = u.pathname.slice(1);
  return { endpoint: `${u.protocol}//${u.host}`, id: decodeURIComponent(u.username), secret: decodeURIComponent(u.password), bucket };
}

const stores: Array<{ name: string; skip?: string; open: (namespace?: string) => Promise<LedgerStore> }> = [
  {
    name: "file",
    open: async () => new FileLedgerStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sc-ledger-")), "ledger.json")),
  },
  {
    name: "postgres",
    skip: process.env.SOUNDCHECK_TEST_POSTGRES ? undefined : "SOUNDCHECK_TEST_POSTGRES not set",
    open: async (ns) => openLedgerStore(projectWith(`{ kind: postgres, url: "${process.env.SOUNDCHECK_TEST_POSTGRES}", table: sc_test${ns ? `, namespace: ${ns}` : ""} }`), vault),
  },
  {
    name: "redis",
    skip: process.env.SOUNDCHECK_TEST_REDIS ? undefined : "SOUNDCHECK_TEST_REDIS not set",
    open: async (ns) => openLedgerStore(projectWith(`{ kind: redis, url: "${process.env.SOUNDCHECK_TEST_REDIS}", prefix: "sc-test:"${ns ? `, namespace: ${ns}` : ""} }`), vault),
  },
  {
    name: "s3",
    skip: process.env.SOUNDCHECK_TEST_S3 ? undefined : "SOUNDCHECK_TEST_S3 not set",
    open: async (ns) => {
      const e = s3Env();
      return openLedgerStore(projectWith(`{ kind: s3, bucket: ${e.bucket}, endpoint: "${e.endpoint}", accessKeyId: ${e.id}, secretAccessKey: ${e.secret}, prefix: "ledger-test/"${ns ? `, namespace: ${ns}` : ""} }`), vault);
    },
  },
];

for (const s of stores) {
  test(`${s.name} store: round trip, later entry wins, side-by-side writers, namespaces`, { skip: s.skip }, async () => {
    // Shared stores: one namespace per test run, so runs don't see each other.
    const ns = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const a = await s.open(ns);
    try {
      assert.deepEqual(await a.get(["automated:lint"]), {});
      assert.deepEqual(await a.get([]), {});

      const first = entry("r1", 10);
      await a.put("automated:lint", first);
      assert.deepEqual((await a.get(["automated:lint", "automated:none"]))["automated:lint"], first);
      assert.deepEqual(Object.keys(await a.get(["automated:lint", "automated:none"])), ["automated:lint"]);

      // A later entry replaces it; an earlier one, arriving late, doesn't.
      const later = entry("r2", 5, "failed");
      await a.put("automated:lint", later);
      await a.put("automated:lint", entry("r0", 60));
      assert.equal((await a.get(["automated:lint"]))["automated:lint"].run, "r2");

      // Units with characters that need care in keys.
      await a.put("e2e:web/sign in", entry("r3", 1));
      assert.equal((await a.get(["e2e:web/sign in"]))["e2e:web/sign in"].run, "r3");

      // Workers side by side: several stores (as on several machines), many units, the same unit too.
      const workers = s.name === "file" ? [a, a, a] : [a, await s.open(ns), await s.open(ns)];
      const units = Array.from({ length: 24 }, (_, i) => `automated:t${i}`);
      await Promise.all(units.map((u, i) => workers[i % workers.length].put(u, entry(`w${i}`, 3))));
      // The same unit from every worker at once: the latest `at` stays.
      await Promise.all(Array.from({ length: 9 }, (_, i) => workers[i % workers.length].put("automated:hot", entry(`h${i}`, 9 - i))));
      const got = await a.get([...units, "automated:hot"]);
      assert.equal(Object.keys(got).length, 25, "no worker's entry was lost");
      units.forEach((u, i) => assert.equal(got[u].run, `w${i}`));
      assert.equal(got["automated:hot"].run, "h8");
      for (const w of new Set(workers)) if (w !== a) await w.close();

      if (s.name !== "file") {
        const other = await s.open(`${ns}x`);
        assert.deepEqual(await other.get(["automated:lint"]), {}, "another namespace sees nothing");
        await other.close();
      }
    } finally {
      await a.close();
    }
  });
}

test("Ledger: lookups are read once; a store that fails costs the cache, not the run", async () => {
  let reads = 0;
  const lines: string[] = [];
  const flaky: LedgerStore = {
    label: "flaky",
    get: async (units) => {
      reads++;
      if (units.includes("automated:boom")) throw new Error("connection refused");
      return { "automated:a": entry("r1", 1) };
    },
    put: async () => {
      throw new Error("read-only");
    },
    close: async () => {},
  };
  const l = new Ledger(flaky, (x) => lines.push(x));
  await l.load(["automated:a", "automated:b"]);
  assert.equal((await l.passed("automated:a", "fp-r1"))?.run, "r1");
  assert.equal(await l.passed("automated:a", "other"), undefined);
  assert.equal(await l.get("automated:b"), undefined);
  assert.equal(reads, 1, "both units came from the one read");
  assert.equal(await l.get("automated:boom"), undefined);
  await l.record("automated:a", entry("r2", 0));
  await l.record("automated:c", entry("r2", 0));
  assert.equal(lines.length, 2, "one warning for reads, one for writes");
  assert.match(lines[0], /flaky: read failed, connection refused; everything runs/);
  assert.match(lines[1], /write failed, read-only; this result isn't cached/);
});

test("SOUNDCHECK_LEDGER: a path or a URL picks the store", () => {
  const p = projectWith("{ kind: file }");
  const cases: Array<[string, unknown]> = [
    ["postgres://u:p@db:5432/x", { kind: "postgres", url: "postgres://u:p@db:5432/x", table: "soundcheck_ledger" }],
    ["postgresql://db/x", { kind: "postgres", url: "postgresql://db/x", table: "soundcheck_ledger" }],
    ["rediss://cache:6380", { kind: "redis", url: "rediss://cache:6380", prefix: "soundcheck:ledger:" }],
    ["s3://bucket", { kind: "s3", bucket: "bucket", prefix: "soundcheck/ledger/" }],
    ["s3://bucket/ci/ledger", { kind: "s3", bucket: "bucket", prefix: "ci/ledger/" }],
    ["relative/ledger.json", { kind: "file", path: path.resolve("relative/ledger.json") }],
  ];
  const before = process.env.SOUNDCHECK_LEDGER;
  try {
    for (const [env, want] of cases) {
      process.env.SOUNDCHECK_LEDGER = env;
      assert.deepEqual(ledgerConfig(p), want, env);
    }
    delete process.env.SOUNDCHECK_LEDGER;
    assert.deepEqual(ledgerConfig(p), { kind: "file" });
  } finally {
    if (before === undefined) delete process.env.SOUNDCHECK_LEDGER;
    else process.env.SOUNDCHECK_LEDGER = before;
  }
});

test("a store's package that isn't installed says how to add it", async () => {
  const { optional } = await import("../src/stores/load.js");
  await assert.rejects(optional("soundcheck-no-such-package", "The x ledger"), /The x ledger needs the "soundcheck-no-such-package" package: npm i soundcheck-no-such-package/);
});
