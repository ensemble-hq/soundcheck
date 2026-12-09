/**
 * The ledger in Postgres: one row per (namespace, unit), the entry as jsonb. The table is made if
 * missing. A write only replaces a row whose `at` is not later than its own, in one statement, so
 * workers writing side by side keep the newest entry for each unit. Needs the "pg" package.
 */
import type { LedgerStore as LedgerConfig } from "../contract.js";
import type { LedgerEntry, LedgerStore } from "../ledger.js";
import { resolveRef, type Vault } from "../secrets.js";
import { optional, safeUrl } from "./load.js";

type Pg = typeof import("pg");

export async function postgresLedger(cfg: Extract<LedgerConfig, { kind: "postgres" }>, namespace: string, vault: Vault): Promise<LedgerStore> {
  const pg = await optional<Pg & { default?: Pg }>("pg", "The postgres ledger");
  const url = resolveRef(cfg.url, vault).reveal();
  const pool = new (pg.default ?? pg).Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 10_000 });
  pool.on("error", () => {});
  const t = `"${cfg.table}"`;
  let ready: Promise<void> | null = null;
  const setup = () =>
    (ready ??= pool
      .query(`CREATE TABLE IF NOT EXISTS ${t} (namespace text NOT NULL, unit text NOT NULL, entry jsonb NOT NULL, at timestamptz NOT NULL, PRIMARY KEY (namespace, unit))`)
      .then(() => {})
      .catch((e: { code?: string }) => {
        // Two workers making the table at once: one of them loses the race, and that's fine.
        if (e.code === "23505" || e.code === "42P07") return;
        ready = null;
        throw e;
      }));
  return {
    label: `postgres ${safeUrl(url)} ${cfg.table}/${namespace}`,
    async get(units) {
      if (!units.length) return {};
      await setup();
      const r = await pool.query<{ unit: string; entry: LedgerEntry }>(`SELECT unit, entry FROM ${t} WHERE namespace = $1 AND unit = ANY($2)`, [namespace, units]);
      return Object.fromEntries(r.rows.map((row) => [row.unit, row.entry]));
    },
    async put(unit, entry) {
      await setup();
      await pool.query(
        `INSERT INTO ${t} (namespace, unit, entry, at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (namespace, unit) DO UPDATE SET entry = EXCLUDED.entry, at = EXCLUDED.at WHERE ${t}.at <= EXCLUDED.at`,
        [namespace, unit, JSON.stringify(entry), entry.at],
      );
    },
    close: () => pool.end(),
  };
}
