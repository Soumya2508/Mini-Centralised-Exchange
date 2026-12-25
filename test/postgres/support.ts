/**
 * Test support: an isolated database per run.
 *
 * Every suite creates its own database with a unique name and drops it
 * afterwards. Nothing destructive ever runs against an existing database -
 * the maintenance connection only issues CREATE DATABASE and DROP DATABASE
 * for names this module generated.
 */

import pg from "pg";
import { Database, type DbConfig } from "../../src/postgres/db.js";
import { migrate, initialiseMarket } from "../../src/postgres/migrate.js";
import { installExactTypeParsers } from "../../src/postgres/numeric.js";

export const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

/** Connection settings, overridable by environment for other machines. */
export function baseConfig(): Omit<DbConfig, "database"> {
  return {
    host: process.env["PGEX_HOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGEX_PORT"] ?? 5433),
    user: process.env["PGEX_USER"] ?? "postgres",
    ...(process.env["PGEX_PASSWORD"] === undefined ? {} : { password: process.env["PGEX_PASSWORD"] }),
  };
}

const MAINTENANCE_DB = process.env["PGEX_MAINTENANCE_DB"] ?? "postgres";

let availability: { available: boolean; reason: string } | null = null;

/** Is a server reachable? Cached, so the check costs one connection per run. */
export async function postgresAvailable(): Promise<{ available: boolean; reason: string }> {
  if (availability !== null) return availability;
  installExactTypeParsers();
  const client = new pg.Client({ ...baseConfig(), database: MAINTENANCE_DB, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
    availability = { available: true, reason: "" };
  } catch (error) {
    availability = { available: false, reason: (error as Error).message };
  } finally {
    try { await client.end(); } catch { /* never connected */ }
  }
  return availability;
}

export interface Harness {
  readonly db: Database;
  readonly databaseName: string;
  drop(): Promise<void>;
}

let counter = 0;

/**
 * A fresh, migrated database with the market installed.
 *
 * The name carries the process id and a counter, so parallel runs cannot
 * collide and a leaked database is traceable.
 */
export async function freshDatabase(label: string, options: { migrate?: boolean; market?: boolean } = {}): Promise<Harness> {
  const safe = label.replace(/[^a-z0-9]+/gi, "_").toLowerCase().slice(0, 24);
  const name = `pgex_${safe}_${process.pid}_${++counter}`;
  const admin = new pg.Client({ ...baseConfig(), database: MAINTENANCE_DB });
  await admin.connect();
  try {
    // Identifiers cannot be parameterised; the name is constructed above from
    // a sanitised label plus digits, so it contains nothing to escape.
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const db = new Database({ ...baseConfig(), database: name, max: 16 });
  if (options.migrate !== false) await migrate(db);
  if (options.market !== false) await initialiseMarket(db, MARKET_INPUT);

  return {
    db, databaseName: name,
    async drop(): Promise<void> {
      // Close the pool BEFORE terminating anything, so no client is killed
      // while checked out.
      await db.close();
      const cleanup = new pg.Client({ ...baseConfig(), database: MAINTENANCE_DB });
      await cleanup.connect();
      try {
        await cleanup.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
        await cleanup.query(`DROP DATABASE IF EXISTS ${name}`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

export const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
export const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
export const at = (n: number): bigint => usdt(n);
