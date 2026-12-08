// What an explore agent sees and can do (issue #6): the accessibility snapshot across frames and
// shadow roots, cut to a budget with a note, actions inside iframes, wait_until, and secrets kept
// out of what the model reads.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { load } from "../src/load.js";
import { useModel } from "../src/models/index.js";
import { fit, scrub, subtree } from "../src/pageview.js";
import { run } from "../src/run.js";
import type { ToolResult } from "../src/models/types.js";
import { call, masterYaml, project, refOf, scripted, serve } from "./helpers.js";

test("fit: a small snapshot is whole, with no note", () => {
  const v = fit("- heading \"A\" [ref=e1]\n- button \"B\" [ref=e2]", 1000);
  assert.equal(v.parts, 1);
  assert.equal(v.note, "");
  assert.match(v.text, /button "B"/);
});

test("fit: a large snapshot comes in parts, and says what was cut", () => {
  const lines = [];
  for (let i = 0; i < 300; i++) lines.push(i % 100 === 0 ? `- heading "Section ${i / 100}" [ref=e${i}]` : `- button "Item ${i}" [ref=e${i}]`);
  const snap = lines.join("\n");
  const one = fit(snap, 2000, 1);
  assert.ok(one.parts > 1);
  assert.ok(one.text.length <= 2000);
  assert.match(one.note, new RegExp(`Part 1 of ${one.parts}: lines 1–\\d+ of 300`));
  assert.match(one.note, /Not shown: \d+ lines with \d+ elements, under headings "Section 1", "Section 2"/);
  assert.match(one.note, /read_page\(\{ part: n \}\)/);
  const last = fit(snap, 2000, one.parts);
  assert.match(last.text, /Item 299/);
  assert.match(last.note, /"Section 0"/);
  assert.match(fit(snap, 2000, 99).note, /ask for part 1 to/);
});

test("fit: a very long line is cut where marked", () => {
  const v = fit(`- text: ${"x".repeat(5000)}`, 100_000);
  assert.match(v.text, /more characters cut/);
  assert.match(v.note, /long lines were cut/);
});

test("subtree: an element and everything in it", () => {
  const snap = `- main [ref=e1]:\n  - region "Billing" [ref=e2]:\n    - button "Pay" [ref=e3]\n  - button "Other" [ref=e4]`;
  assert.equal(subtree(snap, "e2"), `- region "Billing" [ref=e2]:\n  - button "Pay" [ref=e3]`);
  assert.equal(subtree(snap, "e9"), null);
});

test("scrub: secrets are replaced, short ones only where they stand alone", () => {
  assert.equal(scrub(`textbox "Pw": hunter22 and hunter22x`, ["hunter22"]), `textbox "Pw": [secret] and [secret]x`);
  assert.equal(scrub(`textbox "Pin": "123" in 41234`, ["123"]), `textbox "Pin": "[secret]" in 41234`);
  assert.equal(scrub("abc", []), "abc");
});

const INNER = `<!doctype html><title>Inner</title><h2>Inside the frame</h2><label>Code <input id=c></label>
<button onclick="document.querySelector('p').textContent='Frame got '+document.getElementById('c').value">Apply</button><p></p>`;
let srv: Awaited<ReturnType<typeof serve>>;
before(async () => {
  srv = await serve({
    // The frame is on another origin (localhost, not 127.0.0.1), like an embedded app.
    "/": (_q, res) =>
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Outer</title><h1>Workspace</h1>
<iframe title="App" src="http://localhost:${srv.port}/inner"></iframe><div id=host></div>
<script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<button>Shadow button</button>'</script>`),
    "/inner": INNER,
    "/slow": `<!doctype html><title>Build</title><p id=s>Building…</p><script>setTimeout(()=>{document.getElementById('s').textContent='Build complete';history.pushState({}, '', '/slow/done')}, 2500)</script>`,
    "/signin": `<!doctype html><title>Sign in</title><label>Password <input type=password id=p></label><label>Token <input id=t></label>
<label>Saved <input type=password value="prefilled-pass"></label>`,
    "/long": `<!doctype html><title>Long</title>${Array.from({ length: 400 }, (_, i) => (i % 100 === 0 ? `<h2>Chapter ${i / 100}</h2>` : `<button>Button ${i}</button>`)).join("")}`,
  });
});
after(async () => {
  useModel(null);
  await srv.close();
});

const fin = { outcome: "passed", summary: "ok", expectations: [{ n: 1, result: "met", evidence: "seen" }] };
const area = (startAt: string, account = "") =>
  `id: a\ntitle: A\njourneys:\n  - id: j\n${account ? `    as: ${account}\n` : ""}    steps:\n      - explore: { goal: Do it, startAt: "${startAt}", expect: [It works] }\n`;
const textOf = (r: ToolResult[] | undefined) => (r ?? []).map((x) => x.text).join("\n");

test("the agent sees into a cross-origin iframe and shadow DOM, and acts inside the frame", async () => {
  let afterClick = "";
  const m = scripted([
    () => [call("read_page")],
    (r) => {
      const t = textOf(r);
      assert.match(t, /heading "Workspace"/);
      assert.match(t, /heading "Inside the frame"/);
      assert.match(t, /button "Shadow button"/);
      const box = refOf(r, /textbox "Code"/);
      assert.match(box, /^f\d+e\d+$/, "a ref inside the frame");
      return [call("type", { ref: box, text: "xyz" }), call("click", { ref: refOf(r, /button "Apply"/) })];
    },
    () => [call("read_page")],
    (r) => {
      afterClick = textOf(r);
      return [call("click", { ref: "e999" })];
    },
    (r) => {
      assert.match(textOf(r), /no element e999 on the page now: call read_page again/);
      return [call("finish", fin)];
    },
  ]);
  useModel(m.factory);
  const { project: p } = load(project(masterYaml(srv.base), { a: area("/") }));
  const res = await run(p!, { log: () => {} });
  assert.match(afterClick, /Frame got xyz/);
  assert.equal(res.records[0].status, "passed", res.records[0].summary);
});

test("wait_until waits for text without spending actions, and reports when it isn't true", async () => {
  const m = scripted([
    () => [call("read_page")],
    () => [call("wait_until", { condition: { gone: "Building" }, timeout: 10 }), call("wait_until", { condition: { url: "/slow/done$" }, timeout: 10 }), call("wait_until", { condition: { text: "build COMPLETE" }, timeout: 10 })],
    (r) => {
      assert.deepEqual(r!.map((x) => x.text.split(":")[0].replace(/\d+/, "N")), ["true after N s", "true after N s", "true after N s"]);
      return [call("wait_until", { condition: { text: "Never shown" }, timeout: 1.5 })];
    },
    (r) => {
      assert.match(textOf(r), /not true after \d s: waited for the page shows "Never shown", but the page does not show "Never shown"/);
      return [call("read_page")];
    },
    (r) => {
      assert.match(textOf(r), /Build complete/);
      return [call("finish", fin)];
    },
  ]);
  useModel(m.factory);
  // Three actions: read_page, read_page, finish. The wait_until calls don't count.
  const { project: p } = load(project(masterYaml(srv.base, "budgets: { exploreActions: 3 }\n"), { a: area("/slow") }));
  const res = await run(p!, { log: () => {} });
  assert.equal(res.records[0].status, "passed", res.records[0].summary);
});

test("a large page comes in parts", async () => {
  const m = scripted([
    () => [call("read_page")],
    (r) => {
      assert.match(textOf(r), /\[Part 1 of \d+: .*Not shown: .*under headings "Chapter 1"/s);
      return [call("read_page", { part: 2 })];
    },
    (r) => {
      assert.match(textOf(r), /\[Part 2 of/);
      return [call("finish", fin)];
    },
  ]);
  useModel(m.factory);
  const { project: p } = load(project(masterYaml(srv.base, "budgets: { pageChars: 3000 }\n"), { a: area("/long") }));
  const res = await run(p!, { log: () => {} });
  assert.equal(res.records[0].status, "passed", res.records[0].summary);
});

test("password values and typed secrets never reach the model", async () => {
  process.env.SCT_APP_OWNER_PASSWORD = "correct-horse-battery";
  const m = scripted([
    () => [call("read_page")],
    (r) => [call("type_secret", { ref: refOf(r, /textbox "Password"/), secret: "password" }), call("type_secret", { ref: refOf(r, /textbox "Token"/), secret: "password" })],
    () => [call("read_page")],
    () => [call("finish", fin)],
  ]);
  useModel(m.factory);
  const master = masterYaml(srv.base, "vault: { kind: env, prefix: SCT }\naccounts:\n  owner: { email: owner@example.test }\n");
  const { project: p } = load(project(master, { a: area("/signin", "owner") }));
  const res = await run(p!, { log: () => {} });
  assert.equal(res.records[0].status, "passed", res.records[0].summary);
  const all = m.seen.results.map((x) => x.text).join("\n");
  assert.ok(!all.includes("correct-horse-battery"), all);
  assert.ok(!all.includes("prefilled-pass"), all);
  assert.match(all, /textbox "Token"[^\n]*\[ref=\w+\]: \[secret\]/);
  assert.match(all, /textbox "Saved"[^\n]*: \[secret\]/);
});
