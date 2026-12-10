/**
 * Step outputs and inputs. A step with an `id` and `outputs` hands values to later steps in the
 * same journey, which use them as `${step.<id>.<name>}`.
 *
 * Values are data: one line, at most 500 characters. One that looks like a reference
 * (`vault:`, `env:`, `keychain:`) is refused, so a value a page or a script produced can never
 * make the runner read a secret. A script's or a suite's `run` (and a suite's `related`) never
 * takes them (that would put app data in a shell command line): pass them in its `env`.
 */
import fs from "node:fs";
import type { Step } from "./contract.js";

export const INPUT = /\$\{step\.([a-z0-9][a-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Strings never filled: the step's own id, its output declarations, its spec file and its cases
 * (top level), and a script's or a suite's shell commands.
 */
const skip = (key: string, parent: string, depth: number) =>
  (depth === 0 && (key === "id" || key === "outputs" || key === "spec" || key === "cases")) || (key === "run" && (parent === "script" || parent === "suite")) || (key === "related" && parent === "suite");

/** An output value as it is kept: one line, trimmed, at most 500 characters. */
export const cleanValue = (v: unknown): string =>
  (typeof v === "string" ? v : JSON.stringify(v) ?? String(v))
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 500);

/** Every `${step.<id>.<name>}` in a step's fillable strings, with where it is. */
export function inputsOf(step: unknown): Array<{ id: string; name: string; at: string }> {
  const out: Array<{ id: string; name: string; at: string }> = [];
  const walk = (v: unknown, at: string, parent: string, depth: number) => {
    if (typeof v === "string") for (const m of v.matchAll(INPUT)) out.push({ id: m[1], name: m[2], at });
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}.${i}`, parent, depth + 1));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!skip(k, parent, depth)) walk(x, at ? `${at}.${k}` : k, k, depth + 1);
  };
  walk(step, "", "", 0);
  return out;
}

/** Strings in a step's shell commands that ask for an input (refused: use env). */
export function inputsInRun(step: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        if ((k === "run" || k === "related") && typeof x === "string" && new RegExp(INPUT.source).test(x)) out.push(x);
        else walk(x);
      }
  };
  walk(step);
  return out;
}

/**
 * Fills `${step.<id>.<name>}` from earlier steps' outputs. Returns the filled step and the values
 * it used (`<id>.<name>` → value). Throws when one isn't there.
 */
export function fillStep<T extends Step>(step: T, outputs: Map<string, Record<string, string>>): { step: T; used: Record<string, string> } {
  const used: Record<string, string> = {};
  const fill = (s: string) => {
    let n = 0;
    const out = s.replace(INPUT, (_, id: string, name: string) => {
      const v = outputs.get(id)?.[name];
      if (v === undefined) throw new Error(`no value for \${step.${id}.${name}}`);
      used[`${id}.${name}`] = v;
      n++;
      return v;
    });
    // A filled value must never become a reference the runner would resolve.
    if (n && /^(vault|env|keychain):/.test(out)) throw new Error(`"${s}" would become a reference (${out.split(":")[0]}:…) once filled, which step outputs can't make`);
    return out;
  };
  const walk = (v: unknown, parent: string, depth: number): unknown => {
    if (typeof v === "string") return fill(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, parent, depth + 1));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, skip(k, parent, depth) ? x : walk(x, k, depth + 1)]));
    return v;
  };
  return { step: walk(step, "", 0) as T, used };
}

/** Reads `name=value` lines a command wrote to $SOUNDCHECK_OUTPUTS. */
export function readOutputs(file: string): Record<string, string> {
  if (!fs.existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = cleanValue(m[2]);
  }
  return out;
}
