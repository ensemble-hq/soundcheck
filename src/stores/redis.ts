/**
 * The ledger in Redis: one hash per namespace (`<prefix><namespace>`), a field per unit, the entry
 * as JSON. A write is a small Lua script that keeps the field when it holds a later `at`, so
 * workers writing side by side keep the newest entry for each unit. Needs the "redis" package.
 */
import type { LedgerStore as LedgerConfig } from "../contract.js";
import type { LedgerEntry, LedgerStore } from "../ledger.js";
import { resolveRef, type Vault } from "../secrets.js";
import { optional, safeUrl } from "./load.js";

const PUT_IF_NEWER = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if cur then
  local ok, old = pcall(cjson.decode, cur)
  if ok and type(old) == 'table' and old.at and old.at > ARGV[3] then return 0 end
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1`;

export async function redisLedger(cfg: Extract<LedgerConfig, { kind: "redis" }>, namespace: string, vault: Vault): Promise<LedgerStore> {
  const { createClient } = await optional<typeof import("redis")>("redis", "The redis ledger");
  const url = resolveRef(cfg.url, vault).reveal();
  const client = createClient({ url, socket: { connectTimeout: 10_000, reconnectStrategy: false } });
  client.on("error", () => {});
  let connected: Promise<unknown> | null = null;
  const conn = () => (connected ??= client.connect().catch((e) => ((connected = null), Promise.reject(e))));
  const key = `${cfg.prefix}${namespace}`;
  return {
    label: `redis ${safeUrl(url)} ${key}`,
    async get(units) {
      if (!units.length) return {};
      await conn();
      const vals = await client.hmGet(key, units);
      const out: Record<string, LedgerEntry> = {};
      vals.forEach((v, i) => {
        if (typeof v !== "string") return;
        try {
          out[units[i]] = JSON.parse(v);
        } catch {}
      });
      return out;
    },
    async put(unit, entry) {
      await conn();
      await client.eval(PUT_IF_NEWER, { keys: [key], arguments: [unit, JSON.stringify(entry), entry.at] });
    },
    async close() {
      if (connected) await client.close().catch(() => {});
    },
  };
}
