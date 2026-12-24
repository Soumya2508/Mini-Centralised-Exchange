/**
 * Schema migration and market initialisation.
 *
 * Idempotent: every DDL statement is IF NOT EXISTS or guarded, so running it
 * twice is a no-op and never destroys data. There is no "reset" in this
 * module; a destructive reset belongs to the test harness, against an
 * isolated database, and is deliberately kept out of production code.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createMarket, type Market } from "../domain/units.js";
import { Database, DatabaseFault } from "./db.js";
import { fromBigInt, toBigInt } from "./numeric.js";

const SCHEMA_PATH = path.join(import.meta.dirname, "schema.sql");

export async function migrate(db: Database): Promise<void> {
  const sql = fs.readFileSync(SCHEMA_PATH, "utf8");
  // One transaction, so a partial schema never survives a failure.
  await db.transaction(async (client) => {
    await client.query(sql);
  });
}

/**
 * Install the market, or verify the installed one matches.
 *
 * The configuration goes through the already-verified `createMarket`, which
 * validates tick and lot bounds, the exactness condition and the derived
 * maximum notional. The database's own CHECKs are a second boundary, not the
 * first: re-deriving that validation in SQL would be a second implementation
 * of the rules to keep in step.
 */
export async function initialiseMarket(db: Database, marketInput: unknown): Promise<Market> {
  const market = createMarket(marketInput);
  await db.transaction(async (client) => {
    const existing = await client.query<{
      base: string; quote: string; base_decimals: number; quote_decimals: number;
      tick_size: string; lot_size: string; max_notional: string;
    }>("SELECT base, quote, base_decimals, quote_decimals, tick_size, lot_size, max_notional FROM market WHERE only_row");

    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO market (base, quote, base_decimals, quote_decimals, tick_size, lot_size, max_notional)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [market.base, market.quote, market.baseDecimals, market.quoteDecimals,
         fromBigInt(market.tickSize, "tickSize"), fromBigInt(market.lotSize, "lotSize"),
         fromBigInt(market.maxNotional, "maxNotional")],
      );
      // Supply rows exist from the start, so `balance.asset` has something to
      // reference and a credit never has to create one.
      for (const asset of [market.base, market.quote]) {
        await client.query("INSERT INTO asset_supply (asset, credited) VALUES ($1, 0) ON CONFLICT (asset) DO NOTHING", [asset]);
      }
      await client.query(
        `INSERT INTO counters (next_transaction_seq, next_order_id, next_trade_id)
         VALUES (1, 1, 1) ON CONFLICT (only_row) DO NOTHING`);
      return;
    }

    // Already initialised: verify rather than overwrite. Re-running must not
    // silently repoint a populated database at a different market.
    const r = existing.rows[0] as NonNullable<(typeof existing.rows)[0]>;
    const mismatches: string[] = [];
    if (r.base !== market.base) mismatches.push(`base ${r.base} != ${market.base}`);
    if (r.quote !== market.quote) mismatches.push(`quote ${r.quote} != ${market.quote}`);
    if (r.base_decimals !== market.baseDecimals) mismatches.push(`baseDecimals ${r.base_decimals} != ${market.baseDecimals}`);
    if (r.quote_decimals !== market.quoteDecimals) mismatches.push(`quoteDecimals ${r.quote_decimals} != ${market.quoteDecimals}`);
    if (toBigInt(r.tick_size, "tick_size") !== market.tickSize) mismatches.push(`tickSize ${r.tick_size} != ${market.tickSize}`);
    if (toBigInt(r.lot_size, "lot_size") !== market.lotSize) mismatches.push(`lotSize ${r.lot_size} != ${market.lotSize}`);
    if (mismatches.length > 0) {
      throw new DatabaseFault(
        `the database is configured for a different market: ${mismatches.join("; ")}`, null,
      );
    }
  });
  return market;
}

/** The market as the database holds it. Immutable, so safe to cache. */
export async function loadMarket(db: Database): Promise<Market> {
  const r = await db.query<{
    base: string; quote: string; base_decimals: number; quote_decimals: number;
    tick_size: string; lot_size: string;
  }>("SELECT base, quote, base_decimals, quote_decimals, tick_size, lot_size FROM market WHERE only_row");
  const row = r.rows[0];
  if (row === undefined) throw new DatabaseFault("no market is configured; run initialiseMarket first", null);
  return createMarket({
    base: row.base, quote: row.quote,
    baseDecimals: row.base_decimals, quoteDecimals: row.quote_decimals,
    tickSize: toBigInt(row.tick_size, "tick_size"),
    lotSize: toBigInt(row.lot_size, "lot_size"),
  });
}
