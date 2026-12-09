/**
 * The ledger: what each unit of work (an automated task now; journeys and audited files later)
 * last did, and the fingerprint of what it ran on. A unit whose fingerprint matches its last
 * pass is not run again: its result is `cached`, pointing at the run that proved it.
 *
 * A fingerprint is a hash of the unit's own definition, the contents of every file its `inputs`
 * match (plus the contract's `changes.always`), and the fingerprints of the units it needs. Only
 * contents count: touching a file, or a fresh checkout, changes nothing.
 *
 * The ledger is <project>/.soundcheck/ledger.json, or SOUNDCHECK_LEDGER (to keep it in a CI
 * cache). Each write re-reads the file and replaces it whole, so processes running units side by
 * side lose at most a cache entry, never the file.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";

export interface LedgerEntry {
  fingerprint: string;
  /** For a journey: the commit the target ran. */
  commit?: string;
  status: string;
  run: string;
  at: string;
  summary: string;
}

interface LedgerFile {
  version: 1;
  units: Record<string, LedgerEntry>;
}

/** Never hashed: they are not the project's source, and some are huge. */
const IGNORE = ["**/node_modules/**", "**/.git/**", "**/.soundcheck/**"];

export const ledgerPath = (projectDir: string) => process.env.SOUNDCHECK_LEDGER ?? path.join(projectDir, ".soundcheck", "ledger.json");

export class Ledger {
  constructor(readonly file: string) {}

  private read(): LedgerFile {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, "utf8")) as LedgerFile;
      if (d && d.version === 1 && d.units && typeof d.units === "object") return d;
    } catch {}
    return { version: 1, units: {} };
  }

  get(unit: string): LedgerEntry | undefined {
    return this.read().units[unit];
  }

  /** The last pass of `unit`, if it ran on exactly this fingerprint. */
  passed(unit: string, fingerprint: string): LedgerEntry | undefined {
    const e = this.get(unit);
    return e && e.status === "passed" && e.fingerprint === fingerprint ? e : undefined;
  }

  record(unit: string, entry: LedgerEntry): void {
    const d = this.read();
    d.units[unit] = entry;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
    fs.renameSync(tmp, this.file);
  }
}

/** The files `globs` match under `root`, sorted, relative to it. `!pattern` excludes. */
export function matchFiles(root: string, globs: string[]): string[] {
  const include = globs.filter((g) => !g.startsWith("!"));
  if (!include.length) return [];
  const ignore = [...IGNORE, ...globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1))];
  return globSync(include, { cwd: root, ignore, dot: true, onlyFiles: true }).sort();
}

/** The files `globs` match under `root`, each with a hash of its contents. */
export function treeFiles(root: string, globs: string[]): Array<[string, string]> {
  return matchFiles(root, globs).map((f) => [f, crypto.createHash("sha256").update(fs.readFileSync(path.join(root, f))).digest("hex")]);
}

/** A fingerprint of `definition` (any JSON), `upstream` (other fingerprints) and files (path, content hash). */
export function hashOf(definition: unknown, upstream: string[], files: Array<[string, string]>): string {
  const h = crypto.createHash("sha256");
  h.update(`def:${stable(definition)}\n`);
  for (const u of upstream) h.update(`needs:${u}\n`);
  for (const [f, c] of files) h.update(`file:${f}:${c}\n`);
  return h.digest("hex").slice(0, 32);
}

/**
 * A fingerprint of `definition` (any JSON), the files `globs` match under `root`, and `upstream`
 * (other units' fingerprints). Returns the hash and how many files went into it.
 */
export function fingerprint(root: string, globs: string[], definition: unknown, upstream: string[] = []): { hash: string; files: number } {
  const files = treeFiles(root, globs);
  return { hash: hashOf(definition, upstream, files), files: files.length };
}

/** JSON with object keys sorted, so the same definition always hashes the same. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
