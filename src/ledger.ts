/**
 * The ledger: what each unit of work (an automated task, a journey) last did, and the fingerprint
 * of what it ran on. A unit whose fingerprint matches its last pass is not run again: its result
 * is `cached`, pointing at the run that proved it.
 *
 * A fingerprint is a hash of the unit's own definition, the contents of every file its `inputs`
 * match (plus the contract's `changes.always`), and the fingerprints of the units it needs. Only
 * contents count: touching a file, or a fresh checkout, changes nothing.
 *
 * Where it is kept is a LedgerStore: a file (the default, <project>/.soundcheck/ledger.json), or
 * Postgres, Redis or S3 (src/stores/) so workers on several machines share one. The contract's
 * `ledger` picks it; SOUNDCHECK_LEDGER overrides it with a path or a URL. Every store keeps one
 * entry per unit, and of two writes to the same unit the one with the later `at` stays, so workers
 * running side by side never lose each other's entries.
 *
 * A store that can't be reached costs a cache, never the run: reads then find nothing (so
 * everything runs) and writes are dropped, each with a warning.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import type { LedgerStore as LedgerConfig } from "./contract.js";
import type { Project } from "./load.js";
import type { Vault } from "./secrets.js";

export interface LedgerEntry {
  fingerprint: string;
  /** For a journey: the commit the target ran. */
  commit?: string;
  status: string;
  run: string;
  /** When it was recorded, ISO 8601. Of two entries for a unit, the later one stays. */
  at: string;
  summary: string;
  /** What the unit keeps for later runs (the audit: a file's findings). JSON. */
  data?: unknown;
}

/** Where the ledger is kept. Implement it to keep it somewhere else. */
export interface LedgerStore {
  /** Where, for messages: never a secret. */
  readonly label: string;
  /** The entries for these units; units without one are left out. */
  get(units: string[]): Promise<Record<string, LedgerEntry>>;
  /** Saves the entry, unless the store has one for the unit with a later `at`. */
  put(unit: string, entry: LedgerEntry): Promise<void>;
  close(): Promise<void>;
}

/** Of two entries, the one to keep. */
export const newer = (a: LedgerEntry | undefined, b: LedgerEntry): boolean => !a || a.at <= b.at;

interface LedgerFile {
  version: 1;
  units: Record<string, LedgerEntry>;
}

/** Never hashed: they are not the project's source, and some are huge. */
const IGNORE = ["**/node_modules/**", "**/.git/**", "**/.soundcheck/**"];

/** The ledger as a JSON file. Writes take a lock file, so processes sharing it don't lose entries. */
export class FileLedgerStore implements LedgerStore {
  constructor(readonly file: string) {}
  get label() {
    return this.file;
  }

  private read(): LedgerFile {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, "utf8")) as LedgerFile;
      if (d && d.version === 1 && d.units && typeof d.units === "object") return d;
    } catch {}
    return { version: 1, units: {} };
  }

  async get(units: string[]): Promise<Record<string, LedgerEntry>> {
    const all = this.read().units;
    return Object.fromEntries(units.filter((u) => all[u]).map((u) => [u, all[u]]));
  }

  async put(unit: string, entry: LedgerEntry): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const release = await lock(`${this.file}.lock`);
    try {
      const d = this.read();
      if (!newer(d.units[unit], entry)) return;
      d.units[unit] = entry;
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
      fs.renameSync(tmp, this.file);
    } finally {
      release();
    }
  }

  async close(): Promise<void> {}
}

/** Takes a lock file, waiting up to 10s; one older than 30s was left by a process that died. */
async function lock(file: string): Promise<() => void> {
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(file, "wx"));
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 30_000) fs.rmSync(file, { force: true });
      } catch {}
      if (Date.now() > until) throw new Error(`${file}: still locked after 10s`);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
    }
  }
}

/** The contract's ledger, or SOUNDCHECK_LEDGER's: a path, or a postgres://, redis://, rediss:// or s3:// URL. */
export function ledgerConfig(p: Project): LedgerConfig {
  const env = process.env.SOUNDCHECK_LEDGER;
  if (!env) return p.master.ledger;
  if (/^postgres(ql)?:\/\//.test(env)) return { kind: "postgres", url: env, table: "soundcheck_ledger" };
  if (/^rediss?:\/\//.test(env)) return { kind: "redis", url: env, prefix: "soundcheck:ledger:" };
  const s3 = /^s3:\/\/([^/]+)\/?(.*)$/.exec(env);
  if (s3) return { kind: "s3", bucket: s3[1], prefix: s3[2] ? s3[2].replace(/\/?$/, "/") : "soundcheck/ledger/" };
  return { kind: "file", path: path.resolve(env) };
}

/** The namespace a shared store keeps this project's entries under. */
export const namespaceOf = (p: Project, cfg: { namespace?: string }) => cfg.namespace ?? p.master.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Opens the store the contract (or SOUNDCHECK_LEDGER) names. */
export async function openLedgerStore(p: Project, vault: Vault): Promise<LedgerStore> {
  const cfg = ledgerConfig(p);
  switch (cfg.kind) {
    case "file":
      return new FileLedgerStore(path.resolve(p.dir, cfg.path ?? path.join(".soundcheck", "ledger.json")));
    case "postgres":
      return (await import("./stores/postgres.js")).postgresLedger(cfg, namespaceOf(p, cfg), vault);
    case "redis":
      return (await import("./stores/redis.js")).redisLedger(cfg, namespaceOf(p, cfg), vault);
    case "s3":
      return (await import("./stores/s3.js")).s3Ledger(cfg, namespaceOf(p, cfg), vault);
  }
}

/**
 * What the runners use: a store, read once per unit and kept, with its failures turned into
 * warnings. `log` gets each warning once.
 */
export class Ledger {
  private seen = new Map<string, LedgerEntry | undefined>();
  private warned = new Set<string>();
  constructor(
    readonly store: LedgerStore,
    private readonly log: (line: string) => void = (l) => console.error(l),
  ) {}

  private warn(what: string, e: unknown) {
    if (this.warned.has(what)) return;
    this.warned.add(what);
    this.log(`  (ledger ${this.store.label}: ${what} failed, ${(e as Error).message.split("\n")[0]}; ${what === "read" ? "everything runs" : "this result isn't cached"})`);
  }

  /** Reads these units in one go, so later lookups don't each go to the store. */
  async load(units: string[]): Promise<void> {
    const want = units.filter((u) => !this.seen.has(u));
    if (!want.length) return;
    let got: Record<string, LedgerEntry> = {};
    try {
      got = await this.store.get(want);
    } catch (e) {
      this.warn("read", e);
    }
    for (const u of want) this.seen.set(u, got[u]);
  }

  async get(unit: string): Promise<LedgerEntry | undefined> {
    await this.load([unit]);
    return this.seen.get(unit);
  }

  /** The last pass of `unit`, if it ran on exactly this fingerprint. */
  async passed(unit: string, fingerprint: string): Promise<LedgerEntry | undefined> {
    const e = await this.get(unit);
    return e && e.status === "passed" && e.fingerprint === fingerprint ? e : undefined;
  }

  async record(unit: string, entry: LedgerEntry): Promise<void> {
    this.seen.set(unit, entry);
    try {
      await this.store.put(unit, entry);
    } catch (e) {
      this.warn("write", e);
    }
  }

  close(): Promise<void> {
    return this.store.close().catch(() => {});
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
