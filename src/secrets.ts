/**
 * Secrets: read from the configured vault at the moment a step needs them, wrapped so they print
 * as "[secret]" in logs, test titles, reports and model transcripts. Nothing here writes a secret.
 *
 * References (contract `Ref`):
 *   vault:<item>/<field>   the project's vault (1Password, macOS keychain, or environment)
 *   env:<NAME>             an environment variable
 *   keychain:<service>     a macOS keychain entry, whatever the vault is
 *   anything else          a plain value, not secret
 */
import { execFileSync } from "node:child_process";
import type { Master } from "./contract.js";
import { totp } from "./totp.js";

export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "[secret]";
  }
  toJSON(): string {
    return "[secret]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[secret]";
  }
}

function run(cmd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: env ?? process.env }).trim();
  } catch {
    // stderr may hold a value: it's dropped. The message names the reference, never a value.
    throw new Error(`could not read ${args.at(-1)} with ${cmd}`);
  }
}

export class Vault {
  private cache = new Map<string, string>();
  private bw: Map<string, string> | null = null;
  constructor(private readonly cfg: Master["vault"]) {}

  private opEnv(): NodeJS.ProcessEnv {
    if (this.cfg?.kind !== "1password" || !this.cfg.token) return process.env;
    return { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: resolvePlain(this.cfg.token, this).reveal() };
  }

  private loadBitwarden(): Map<string, string> {
    if (this.bw) return this.bw;
    const c = this.cfg;
    if (c?.kind !== "bitwarden") throw new Error("not a bitwarden vault");
    const env = c.token ? { ...process.env, BWS_ACCESS_TOKEN: resolvePlain(c.token, this).reveal() } : process.env;
    if (!env.BWS_ACCESS_TOKEN) throw new Error("bitwarden: BWS_ACCESS_TOKEN is not set");
    const args = ["secret", "list", c.project, "--output", "json", ...(c.serverUrl ? ["--server-url", c.serverUrl] : [])];
    let raw: string;
    try {
      raw = run("bws", args, env);
    } catch {
      throw new Error("bitwarden: could not list secrets with bws");
    }
    let rows: unknown;
    try {
      rows = JSON.parse(raw);
    } catch {
      throw new Error("bitwarden: bws did not return JSON");
    }
    if (!Array.isArray(rows)) throw new Error("bitwarden: expected a JSON array from bws");
    const map = new Map<string, string>();
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const k = (r as { key?: unknown }).key;
      const v = (r as { value?: unknown }).value;
      if (typeof k !== "string" || typeof v !== "string") continue;
      if (map.has(k)) throw new Error(`bitwarden: duplicate secret key "${k}"`);
      map.set(k, v);
    }
    this.bw = map;
    return map;
  }

  read(item: string, field: string): Secret {
    const key = `${item}/${field}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) return new Secret(hit);
    const c = this.cfg;
    if (!c) throw new Error(`vault:${key}: the project has no vault`);
    let v: string;
    if (c.kind === "1password") v = run("op", ["read", "--no-newline", `op://${c.vault}/${item}/${field}`], this.opEnv());
    else if (c.kind === "bitwarden") {
      const map = this.loadBitwarden();
      v = map.get(key) ?? "";
      if (!v) throw new Error(`vault:${key}: not in Bitwarden project`);
    } else if (c.kind === "keychain") v = run("security", ["find-generic-password", "-w", "-s", `${c.prefix}/${key}`]);
    else {
      const name = `${c.prefix}_${item}_${field}`.toUpperCase().replace(/[^A-Z0-9]/g, "_");
      v = process.env[name] ?? "";
      if (!v) throw new Error(`vault:${key}: ${name} is not set`);
    }
    if (!v) throw new Error(`vault:${key} is empty`);
    this.cache.set(key, v);
    return new Secret(v);
  }

  has(item: string, field: string): boolean {
    try {
      this.read(item, field);
      return true;
    } catch {
      return false;
    }
  }

  /** The current TOTP code for an item. 1Password computes it; other vaults hold the seed as `totp-seed`. */
  totp(item: string): Secret {
    if (this.cfg?.kind === "1password") return new Secret(run("op", ["read", "--no-newline", `op://${this.cfg.vault}/${item}/one-time password?attribute=otp`], this.opEnv()));
    return new Secret(totp(this.read(item, "totp-seed").reveal()));
  }

  /** A code with at least `minSeconds` left in its 30 s window, so it isn't typed as it expires. */
  async freshTotp(item: string, minSeconds = 5): Promise<Secret> {
    const left = 30 - (Math.floor(Date.now() / 1000) % 30);
    if (left < minSeconds) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
    return this.totp(item);
  }
}

/** Resolves a reference. */
export function resolveRef(ref: string, vault: Vault): Secret {
  if (ref.startsWith("vault:")) {
    const rest = ref.slice(6);
    const i = rest.lastIndexOf("/");
    if (i <= 0) throw new Error(`${ref}: expected vault:<item>/<field>`);
    return vault.read(rest.slice(0, i), rest.slice(i + 1));
  }
  return resolvePlain(ref, vault);
}

function resolvePlain(ref: string, _vault: Vault): Secret {
  if (ref.startsWith("env:")) {
    const v = process.env[ref.slice(4)];
    if (!v) throw new Error(`${ref} is not set`);
    return new Secret(v);
  }
  if (ref.startsWith("keychain:")) return new Secret(run("security", ["find-generic-password", "-w", "-s", ref.slice(9)]));
  return new Secret(ref);
}

/** Redacts the shapes secrets take in URLs, headers and cookies, for any text that leaves the process. */
export const redact = (s: unknown): string =>
  String(s ?? "")
    .replace(/([?&#](?:state|code|token|access_token|refresh_token|key|password|otp)=)[^&\s"']+/gi, "$1…")
    .replace(/(Bearer |Basic )[\w.+/=-]+/g, "$1…")
    .replace(/((?:session|sid|token)[\w-]*=)[^;\s"]+/gi, "$1…")
    .replace(/\x1b\[[0-9;]*m/g, "");
