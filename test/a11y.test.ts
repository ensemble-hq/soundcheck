// Accessibility: axe-core on the app's pages as steps visit them, once per page per run, filed as
// findings named by rule and page; a step fails on them only at `failOn`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { chromium } from "@playwright/test";
import { pageKey, severityOf, watchA11y } from "../src/a11y.js";
import { makeContext } from "../src/context.js";
import { fingerprintOf, readFindings } from "../src/findings.js";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { run } from "../src/run.js";
import { call, masterYaml, project, scripted, serve } from "./helpers.js";

after(() => useModel(null));

const quiet = { log: () => {} };
const loaded = (dir: string) => {
  const { project: p, problems } = load(dir);
  assert.deepEqual(problems, []);
  return p!;
};

const PAGES = {
  "/": `<!doctype html><html lang="en"><title>Home</title><main><h1>Home</h1><img src="/x.png"><a href="/items/42">One</a>
<button onclick="history.pushState({}, '', '/items/7'); document.querySelector('main').innerHTML = '<h1>Item</h1><input type=text>'">Open</button></main></html>`,
  "/items/42": `<!doctype html><html lang="en"><title>Item</title><main><h1>Item</h1><input type="text"></main></html>`,
  "/items/43": `<!doctype html><html lang="en"><title>Item</title><main><h1>Item</h1><input type="text"></main></html>`,
  "/clean": `<!doctype html><html lang="en"><title>Clean</title><main><h1>Clean</h1><p>Fine.</p></main></html>`,
};

test("pageKey: ids, uuids, hashes and the run's own records are taken out; the query is dropped", () => {
  assert.equal(pageKey("https://app.test/projects/42/edit?tab=1#x"), "/projects/:id/edit");
  assert.equal(pageKey("https://app.test/t/3f2b1c9e-7a6d-4e5f-8a9b-0c1d2e3f4a5b"), "/t/:id");
  assert.equal(pageKey("https://app.test/c/9f86d081884c7d65"), "/c/:id");
  assert.equal(pageKey("https://app.test/u/clx2abcd0000qwerty12"), "/u/:id");
  assert.equal(pageKey("https://app.test/p/sc-20261209-1200-ab12-project", "sc-20261209-1200-ab12"), "/p/:tagged");
  assert.equal(pageKey("https://app.test/settings/billing"), "/settings/billing");
  assert.equal(pageKey("https://app.test/"), "/");
  assert.equal(severityOf("critical"), "major");
  assert.equal(severityOf("moderate"), "minor");
  assert.equal(severityOf(null), "note");
});

const explore = `id: app\ntitle: App\njourneys:\n  - id: browse\n    steps:\n      - explore: { goal: Look at items, expect: [Items show] }\n  - id: again\n    steps:\n      - explore: { goal: Look at items again, expect: [Items show] }\n`;
const tour = () =>
  scripted([
    () => [call("navigate", { url: "/items/42" })],
    () => [call("navigate", { url: "/items/43" })],
    () => [call("navigate", { url: "/clean" })],
    () => [call("finish", { outcome: "passed", summary: "Looked.", expectations: [{ n: 1, result: "met", evidence: "Item" }] })],
  ]);

test("explore: each page of the app is checked once per run, problems filed by rule and page; the step stands", async () => {
  const srv = await serve(PAGES);
  try {
    useModel(tour().factory);
    const r = await run(loaded(project(masterYaml(srv.base, "accessibility: true\n"), { app: explore })), quiet);
    assert.deepEqual(r.records.map((x) => x.status), ["passed", "passed"], r.records.map((x) => x.summary).join("\n"));
    assert.match(r.records[0].summary, /Accessibility: 2 issues on 3 pages\.$/);
    assert.doesNotMatch(r.records[1].summary, /Accessibility/, "the second journey saw only pages already checked");
    const found = readFindings(r.ctx.outDir).filter((f) => f.title.startsWith("Accessibility:"));
    assert.deepEqual(found.map((f) => f.title).sort(), ["Accessibility: Form elements must have labels (/items/:id)", "Accessibility: Images must have alternative text (/)"]);
    for (const f of found) {
      assert.equal(f.severity, "major");
      assert.equal(f.journey, "browse");
      assert.match(f.by!, /^axe-core 4\./);
    }
    assert.equal(found.find((f) => f.title.includes("(/)"))!.fingerprint, fingerprintOf({ title: "x", severity: "note", what: "", fingerprint: "a11y:image-alt:/" }));
    const stepDir = path.join(r.ctx.outDir, "app", "browse", "step-1-explore");
    const evidence = JSON.parse(fs.readFileSync(path.join(stepDir, "a11y-01.json"), "utf8"));
    assert.equal(evidence.page, "/");
    assert.equal(evidence.violations[0].rule, "image-alt");
    assert.ok(!JSON.stringify(evidence).includes("x.png"), "no page HTML is kept");
    assert.equal(fs.readdirSync(path.join(r.ctx.outDir, "a11y")).length, 3);
    assert.ok(!fs.readdirSync(path.join(r.ctx.outDir, "app", "again", "step-1-explore")).some((f) => f.startsWith("a11y-")));

    // At failOn, the step that found them fails.
    useModel(tour().factory);
    const strict = await run(loaded(project(masterYaml(srv.base, "accessibility: { failOn: major }\n"), { app: explore })), quiet);
    assert.equal(strict.records[0].status, "failed");
    assert.match(strict.records[0].summary, /Accessibility: 2 issues on 3 pages, at major or worse\.$/);
  } finally {
    await srv.close();
  }
});

test("following a page (a spec): full and in-page navigations are checked, other hosts aren't", async () => {
  const srv = await serve(PAGES);
  const browser = await chromium.launch();
  try {
    const p = loaded(project(masterYaml(srv.base, "accessibility: { disable: [image-alt] }\n"), { app: explore }));
    const ctx = makeContext(p);
    const page = await browser.newPage();
    const dir = path.join(ctx.outDir, "spec");
    const w = watchA11y(ctx, page, { area: "app", journey: "spec", dir })!;
    await page.goto(`${srv.base}/`);
    await page.getByRole("heading", { name: "Home" }).waitFor();
    await page.waitForTimeout(800);
    await page.getByRole("button", { name: "Open" }).click();
    await page.waitForURL(/\/items\/7$/);
    await page.waitForTimeout(800);
    await page.goto(`${srv.base.replace("127.0.0.1", "localhost")}/items/42`);
    await page.goto(`${srv.base}/clean`);
    const res = await w.done();
    assert.equal(res.pages, 3, JSON.stringify(res));
    assert.equal(res.violations, 1, "image-alt is disabled; the label problem is found once, in-page");
    const titles = readFindings(ctx.outDir).map((f) => f.title);
    assert.deepEqual(titles, ["Accessibility: Form elements must have labels (/items/:id)"]);
    assert.equal(res.failed, false);
  } finally {
    await browser.close();
    await srv.close();
  }
});
