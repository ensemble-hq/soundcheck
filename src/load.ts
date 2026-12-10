/**
 * Loads a project's contract (soundcheck.yaml and its area files), validates each file against
 * the schema, then checks what a schema can't: that every name a file uses exists elsewhere.
 * Problems come back as a list, file by file, so `soundcheck check` can show all of them at once.
 */
import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import YAML from "yaml";
import { Area, Master, RunSpec, type TypedCheck } from "./contract.js";
import { inputsInRun, inputsOf } from "./steps.js";

export interface Problem {
  file: string;
  where: string;
  message: string;
}

export interface Project {
  dir: string;
  master: Master;
  areas: Area[];
  areaFiles: Map<string, string>;
}

const MASTER_NAMES = ["soundcheck.yaml", "soundcheck.yml"];

export function findMaster(dirOrFile: string): string {
  const p = path.resolve(dirOrFile);
  if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  for (const n of MASTER_NAMES) if (fs.existsSync(path.join(p, n))) return path.join(p, n);
  throw new Error(`no soundcheck.yaml in ${p}`);
}

function parseFile<T>(file: string, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } }, problems: Problem[]): T | null {
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    problems.push({ file, where: "", message: `not valid YAML: ${(e as Error).message.split("\n")[0]}` });
    return null;
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    for (const i of r.error.issues) problems.push({ file, where: i.path.map(String).join("."), message: i.message });
    return null;
  }
  return r.data;
}

export function load(dirOrFile: string): { project: Project | null; problems: Problem[] } {
  const problems: Problem[] = [];
  const masterFile = findMaster(dirOrFile);
  const dir = path.dirname(masterFile);
  const rel = (f: string) => path.relative(process.cwd(), f) || f;
  const master = parseFile(masterFile, Master, problems);
  if (!master) return { project: null, problems: problems.map((p) => ({ ...p, file: rel(p.file) })) };

  const patterns = Array.isArray(master.areas) ? master.areas : [master.areas];
  const files = globSync(patterns, { cwd: dir, absolute: true }).sort();
  // A project may use only automated tasks and security checks; otherwise it needs areas.
  const areasNeeded = (!master.automated && !master.security) || (master.phases ?? []).some((ph) => ph === "e2e" || (ph === "security" && !master.security));
  if (!files.length && areasNeeded) problems.push({ file: masterFile, where: "areas", message: `no area files match ${patterns.join(", ")}` });

  const areas: Area[] = [];
  const areaFiles = new Map<string, string>();
  for (const f of files) {
    const a = parseFile(f, Area, problems);
    if (!a) continue;
    if (areaFiles.has(a.id)) problems.push({ file: f, where: "id", message: `area id "${a.id}" is also used by ${rel(areaFiles.get(a.id)!)}` });
    areaFiles.set(a.id, f);
    areas.push(a);
  }

  // Cross-references.
  const m = master;
  const need = (cond: boolean, file: string, where: string, message: string) => cond || problems.push({ file, where, message });
  if (m.defaultTarget) need(!!m.targets[m.defaultTarget], masterFile, "defaultTarget", `no target "${m.defaultTarget}"`);
  for (const [aid, acc] of Object.entries(m.accounts)) {
    for (const i of acc.integrations) need(!!m.integrations[i], masterFile, `accounts.${aid}.integrations`, `no integration "${i}"`);
    need(!!acc.email || !!m.inbox, masterFile, `accounts.${aid}.email`, "set an email, or an inbox to derive one from");
  }
  const signInNeedsInbox = m.app.signIn.kind === "email-code" || (m.app.signIn.kind === "password-form" && !!m.app.signIn.emailCode);
  need(!signInNeedsInbox || !!m.inbox, masterFile, "app.signIn", "this sign-in reads codes from the inbox: add `inbox`");
  for (const [iid, integ] of Object.entries(m.integrations)) {
    if ((integ.kind === "linear" || integ.kind === "slack") && !m.inbox) problems.push({ file: masterFile, where: `integrations.${iid}`, message: `${integ.kind} signs in by emailed code: add \`inbox\`` });
    if (integ.kind === "github" && !m.vault) problems.push({ file: masterFile, where: `integrations.${iid}`, message: "github signs in with a password and TOTP from the vault: add `vault`" });
  }
  for (const w of m.waves) for (const a of w.areas) need(areaFiles.has(a), masterFile, `waves.${w.id}`, `no area "${a}"`);
  if (m.navigator) need(!!m.models[m.navigator], masterFile, "navigator", `no model "${m.navigator}" in \`models\``);
  if (m.security?.audit) {
    const a = m.security.audit;
    const model = a.model ?? (m.models.auditor ? "auditor" : "explorer");
    need(!!m.models[model], masterFile, "security.audit.model", `no model "${model}" in \`models\`${a.model ? "" : " (the audit uses `auditor`, else `explorer`)"}`);
    if (a.verify) need(!!m.models[a.verify.model], masterFile, "security.audit.verify.model", `no model "${a.verify.model}" in \`models\``);
  }
  if (m.judge && m.judge.model) need(!!m.models[m.judge.model], masterFile, "judge.model", `no model "${m.judge.model}" in \`models\``);

  for (const [tk, t] of Object.entries(m.targets)) {
    if (t.version && t.version !== "checkout") {
      if (t.version.json) need(t.version.json.startsWith("$"), masterFile, `targets.${tk}.version.json`, "a JSON path starts with $, like $.commit");
      if (t.version.tokenHeader) need(!!t.version.token, masterFile, `targets.${tk}.version.tokenHeader`, "tokenHeader needs a token");
    }
  }
  const onlyExcludes = (g?: string[]) => !!g?.length && !g.some((x) => !x.startsWith("!"));

  // Phases and automated tasks.
  for (const [i, ph] of (m.phases ?? []).entries()) {
    const has = (ph === "automated" && !!m.automated) || (ph === "security" && !!m.security) || areas.some((a) => a.phase === ph);
    need(has, masterFile, `phases.${i}`, ph === "automated" ? "no `automated` tasks and no area of `kind: tests`" : ph === "security" ? "no `security` checks and no area has `phase: security`" : "no area has `phase: e2e` (the default)");
    need((m.phases ?? []).indexOf(ph) === i, masterFile, `phases.${i}`, `"${ph}" is listed twice`);
  }
  const root = path.resolve(dir, m.root);
  for (const id of ["dependencies", "secrets"] as const) {
    const c = m.security?.[id];
    if (c) need(fs.existsSync(path.resolve(root, c.path)), masterFile, `security.${id}.path`, `no folder ${c.path} under root`);
  }
  if (m.security?.dependencies) need(!(m.security.dependencies.inputs ?? ["x"]).every((g) => g.startsWith("!")), masterFile, "security.dependencies.inputs", "only excludes: add a glob that matches something");
  if (m.automated || m.security) need(fs.existsSync(root) && fs.statSync(root).isDirectory(), masterFile, "root", `no folder ${m.root} (from ${rel(dir) || "."})`);
  const taskIds = new Set<string>();
  for (const [ti, t] of (m.automated?.tasks ?? []).entries()) {
    const at = `automated.tasks.${ti}(${t.id})`;
    need(!taskIds.has(t.id), masterFile, at, `task id "${t.id}" is used twice`);
    for (const n of t.needs ?? []) need(taskIds.has(n), masterFile, `${at}.needs`, n === t.id ? "a task can't need itself" : `no earlier task "${n}"`);
    taskIds.add(t.id);
    need(!!t.run || !!t.checks?.length, masterFile, at, "give the task a `run` command, or `serve` with `checks`");
    if (t.checks?.length) need(!!t.serve, masterFile, `${at}.checks`, "checks run against the served app: add `serve`");
    if (t.cwd && fs.existsSync(root)) need(fs.existsSync(path.resolve(root, t.cwd)), masterFile, `${at}.cwd`, `no folder ${t.cwd} in the repository`);
    if (t.inputs) need(t.inputs.some((g) => !g.startsWith("!")), masterFile, `${at}.inputs`, "inputs only exclude: add a glob that includes files");
    for (const [ci, c] of (t.checks ?? []).entries()) checkProblems(c, undefined).forEach((msg) => problems.push({ file: masterFile, where: `${at}.checks.${ci}`, message: msg }));
  }

  for (const a of areas) {
    const f = areaFiles.get(a.id)!;
    const seen = new Set<string>();
    if (onlyExcludes(a.covers)) problems.push({ file: f, where: "covers", message: "covers only exclude: add a glob that includes files" });
    a.journeys.forEach((j, ji) => {
      const at = `journeys.${ji}(${j.id})`;
      need(!seen.has(j.id), f, at, `journey id "${j.id}" is used twice`);
      if (onlyExcludes(j.covers)) problems.push({ file: f, where: `${at}.covers`, message: "covers only exclude: add a glob that includes files" });
      seen.add(j.id);
      if (j.target) need(!!m.targets[j.target], f, `${at}.target`, `no target "${j.target}"`);
      const needsAccount = m.app.signIn.kind !== "none" && j.steps.some((s) => "spec" in s || "explore" in s);
      if (needsAccount) need(!!j.as, f, `${at}.as`, "spec and explore steps run as an account (the app has a sign-in): set `as`");
      if (j.as) need(!!m.accounts[j.as], f, `${at}.as`, `no account "${j.as}"`);
      const stepIds = new Map<string, number>();
      j.steps.forEach((s, si) => {
        const sat = `${at}.steps.${si}`;
        if (s.id) {
          need(!stepIds.has(s.id), f, `${sat}.id`, `step id "${s.id}" is used twice in this journey`);
          stepIds.set(s.id, si);
        }
        for (const ref of inputsOf(s)) {
          const from = stepIds.get(ref.id);
          const src = from === undefined || from >= si ? undefined : j.steps[from];
          if (!src) problems.push({ file: f, where: `${sat}.${ref.at}`, message: `\${step.${ref.id}.${ref.name}}: no earlier step "${ref.id}" in this journey` });
          else if (!(src.outputs && ref.name in src.outputs) && !("explore" in src && ref.name === "url"))
            problems.push({ file: f, where: `${sat}.${ref.at}`, message: `\${step.${ref.id}.${ref.name}}: step "${ref.id}" has no output "${ref.name}"` });
        }
        if (inputsInRun(s).length) problems.push({ file: f, where: sat, message: "a script's run can't take ${step.…} values (they'd be shell code): pass them in env and use $NAME" });
        if ("manual" in s && s.outputs) problems.push({ file: f, where: `${sat}.outputs`, message: "manual steps have no outputs" });
        if ("api" in s) for (const [k, p] of Object.entries(s.outputs ?? {})) need(p.startsWith("$"), f, `${sat}.outputs.${k}`, `an api step's output is a JSON path, like $.id`);
        for (const [pi, p] of (s.preconditions ?? []).entries()) if ("api" in p) checkProblems({ api: p.api, within: p.api.within }, j.as).forEach((msg) => problems.push({ file: f, where: `${sat}.preconditions.${pi}`, message: msg }));
        if ("spec" in s) need(fs.existsSync(path.resolve(dir, s.spec)), f, `${at}.steps.${si}.spec`, `no file ${s.spec}`);
        if ("suite" in s) {
          const su = s.suite;
          const inside = (rel: string) => !path.isAbsolute(rel) && !path.relative(root, path.resolve(root, rel)).split(path.sep).includes("..");
          if (su.cwd) need(inside(su.cwd) && fs.existsSync(path.resolve(root, su.cwd)), f, `${sat}.suite.cwd`, `no folder ${su.cwd} in the repository`);
          for (const rel of Object.values(su.report ?? {})) need(inside(rel), f, `${sat}.suite.report`, `${rel} is outside the repository`);
          if (su.related !== undefined) need(su.related.includes("{files}"), f, `${sat}.suite.related`, "related needs {files}, where the changed files go");
          if (su.patterns) need(su.patterns.some((g) => !g.startsWith("!")), f, `${sat}.suite.patterns`, "patterns only exclude: add a glob that matches test files");
          if (s.outputs) problems.push({ file: f, where: `${sat}.outputs`, message: "suite steps have no outputs" });
        }
        if (s.cases) need(new Set(s.cases).size === s.cases.length, f, `${sat}.cases`, "a case is listed twice");
        if ("explore" in s) {
          need(!!m.models[s.explore.model], f, `${at}.steps.${si}.explore.model`, `no model "${s.explore.model}" in \`models\``);
          if (s.explore.navigator) need(!!m.models[s.explore.navigator], f, `${at}.steps.${si}.explore.navigator`, `no model "${s.explore.navigator}" in \`models\``);
          if (s.explore.judge) need(!!m.models[s.explore.judge.model], f, `${at}.steps.${si}.explore.judge.model`, `no model "${s.explore.judge.model}" in \`models\``);
        }
        const checks: Array<[string, TypedCheck]> =
          "explore" in s
            ? s.explore.expect.flatMap((x, xi) => (typeof x === "string" ? [] : [[`${at}.steps.${si}.explore.expect.${xi}`, x] as [string, TypedCheck]]))
            : "api" in s
              ? [[`${at}.steps.${si}.api`, { api: s.api, within: s.api.within }]]
              : [];
        for (const [where, c] of checks) checkProblems(c, j.as).forEach((msg) => problems.push({ file: f, where, message: msg }));
      });
    });
  }

  function checkProblems(c: TypedCheck, as?: string): string[] {
    const out: string[] = [];
    const regex = (what: string, re?: string) => {
      if (re === undefined) return;
      try {
        new RegExp(re);
      } catch {
        out.push(`${what} "${re}" is not a valid regular expression`);
      }
    };
    if ("url" in c) regex("url", c.url);
    if ("email" in c) {
      if (!m.inbox) out.push("an email check reads the inbox: add `inbox`");
      const to = c.email.to;
      if (to && !to.includes("@") && !m.accounts[to]) out.push(`no account "${to}"`);
      if (!to && !as) out.push("an email check needs `to`, or a journey with `as`");
      regex("subject", c.email.subject);
      regex("body", c.email.body);
    }
    if ("api" in c) {
      if (c.within && !["GET", "HEAD"].includes(c.api.method)) out.push(`within repeats the call, so it is only for GET or HEAD, not ${c.api.method}`);
      for (const v of Object.values(c.api.json ?? {})) if (v && typeof v === "object" && "matches" in v) regex("matches", v.matches);
    }
    return out;
  }

  const out = problems.map((p) => ({ ...p, file: rel(p.file) }));
  return { project: { dir, master, areas, areaFiles }, problems: out };
}

/** The target a journey runs against. */
export function targetOf(p: Project, name?: string) {
  const key = name ?? p.master.defaultTarget ?? Object.keys(p.master.targets)[0];
  const t = p.master.targets[key];
  if (!t) throw new Error(`no target "${key}"`);
  return { key, ...t, origin: new URL(t.url).origin };
}

export function emailOf(p: Project, accountId: string): string {
  const a = p.master.accounts[accountId];
  if (!a) throw new Error(`no account "${accountId}"`);
  if (a.email) return a.email.replace("{inbox}", p.master.inbox?.domain ?? "");
  if (!p.master.inbox) throw new Error(`account "${accountId}" has no email and there is no inbox`);
  return `${accountId}@${p.master.inbox.domain}`;
}

export const credentialsItem = (p: Project, accountId: string) => p.master.accounts[accountId]?.credentials ?? `app-${accountId}`;

/** Loads and validates a named run specification YAML or JSON file. */
export function loadRunSpec(filePath: string): RunSpec {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, "utf8");
  const data = YAML.parse(raw);
  return RunSpec.parse(data ?? {});
}
