// Running only what a change touches (--changed): journeys whose `covers` match a changed file,
// those without `covers` (they can't say), everything when a `changes.always` file changed; the
// list's format; and --journey by id or <area>/<journey>.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { catalog } from "../src/catalog.js";
import { readChanged } from "../src/changes.js";
import { load } from "../src/load.js";
import { journeyTouched, run } from "../src/run.js";
import { masterYaml, project } from "./helpers.js";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
const quiet = { log: () => {} };

const web = [
  "id: web",
  "title: Web",
  "journeys:",
  "  - id: billing",
  "    covers: [src/billing/**, '!src/billing/**/*.test.ts']",
  '    steps: [{ script: { run: "true" } }]',
  "  - id: notes",
  "    covers: [src/notes/**]",
  '    steps: [{ script: { run: "true" } }]',
  "  - id: anything",
  '    steps: [{ script: { run: "true" } }]',
].join("\n");
const admin = `id: admin\ntitle: Admin\ncovers: [src/admin/**]\njourneys:\n  - id: notes\n    steps: [{ script: { run: "true" } }]\n`;

function loaded(extra = "") {
  const dir = project(masterYaml("http://127.0.0.1:9", extra), { web, admin });
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
}
const ran = async (o: Parameters<typeof run>[1]) => (await run(loaded("changes: { always: [package-lock.json] }\n"), { ...quiet, ...o })).records.map((r) => r.unit);

test("readChanged: one path per line, blank lines and comments dropped, ./ and duplicates gone", () => {
  assert.deepEqual(readChanged("src/a.ts\r\n\n# a comment\n./src/b.ts\nsrc/a.ts\n  src/c d.ts  \n"), ["src/a.ts", "src/b.ts", "src/c d.ts"]);
});

test("a journey runs when its covers (its area's too) match a changed file, or it has none", () => {
  const p = loaded("changes: { always: [package-lock.json] }\n");
  const [webArea, adminArea] = [p.areas.find((a) => a.id === "web")!, p.areas.find((a) => a.id === "admin")!];
  const [billing, notes, anything] = webArea.journeys;
  assert.equal(journeyTouched(p, webArea, billing, undefined), true, "no --changed: everything");
  assert.equal(journeyTouched(p, webArea, billing, ["src/billing/plan.ts"]), true);
  assert.equal(journeyTouched(p, webArea, billing, ["src/billing/plan.test.ts"]), false, "! excludes");
  assert.equal(journeyTouched(p, adminArea, adminArea.journeys[0], ["src/admin/users.ts"]), true, "the area's covers count");
  assert.equal(journeyTouched(p, webArea, notes, ["src/billing/plan.ts"]), false);
  assert.equal(journeyTouched(p, webArea, anything, ["README.md"]), true, "no covers: it can't say, so it runs");
  assert.equal(journeyTouched(p, adminArea, adminArea.journeys[0], ["package-lock.json"]), true, "changes.always: everything");
  assert.equal(journeyTouched(p, adminArea, adminArea.journeys[0], []), false);
});

test("run --changed runs only the journeys the change touches", async () => {
  assert.deepEqual(await ran({ changed: ["src/notes/list.ts"] }), ["e2e:web/notes", "e2e:web/anything"]);
  assert.deepEqual(await ran({ changed: ["package-lock.json"] }), ["e2e:admin/notes", "e2e:web/billing", "e2e:web/notes", "e2e:web/anything"]);
});

test("--journey takes ids, or <area>/<journey> where an id is in two areas; with --changed both must hold", async () => {
  assert.deepEqual(await ran({ journeys: ["notes"] }), ["e2e:admin/notes", "e2e:web/notes"]);
  assert.deepEqual(await ran({ journeys: ["admin/notes", "billing"] }), ["e2e:admin/notes", "e2e:web/billing"]);
  assert.deepEqual(await ran({ journeys: ["admin/notes", "billing"], changed: ["src/billing/x.ts"] }), ["e2e:web/billing"]);
});

test("list --changed shows what a run with it would do; the CLI reads the list from a file or stdin", async () => {
  const p = loaded();
  const c = await catalog(p, null as never, { changed: ["src/admin/users.ts"] });
  assert.deepEqual(c.units.map((u) => u.unit), ["e2e:admin/notes", "e2e:web/anything"]);
  const file = path.join(p.dir, "changed.txt");
  fs.writeFileSync(file, "src/billing/plan.ts\n");
  const env = { ...process.env };
  delete env.SOUNDCHECK_LEDGER;
  const fromFile = spawnSync(process.execPath, ["--import", "tsx", cli, "list", p.dir, "--changed", file, "--json"], { encoding: "utf8", env });
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.deepEqual(JSON.parse(fromFile.stdout).units.map((u: { unit: string }) => u.unit), ["e2e:web/billing", "e2e:web/anything"]);
  const fromStdin = spawnSync(process.execPath, ["--import", "tsx", cli, "list", p.dir, "--changed", "-", "--json"], { encoding: "utf8", env, input: "src/notes/a.ts\n" });
  assert.deepEqual(JSON.parse(fromStdin.stdout).units.map((u: { unit: string }) => u.unit), ["e2e:web/notes", "e2e:web/anything"]);
});
