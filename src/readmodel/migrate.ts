/** Create (or drop and recreate) the read-model schema. */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { Database } from "../postgres/db.js";
import type { Market } from "../domain/units.js";
import { fromBigInt } from "../postgres/numeric.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export async function migrateReadModel(db: Database): Promise<void> {
  const sql = fs.readFileSync(path.join(here, "schema.sql"), "utf8");
  await db.transaction(async (client) => { await client.query(sql); });
}

/**
 * Drop and recreate ONLY the read-model schema.
 *
 * Scoped to `readmodel` by name. Stage B's authoritative tables live in
 * `public` and are not touched, and nothing here issues an unqualified DROP.
 */
export async function rebuildReadModelSchema(db: Database): Promise<void> {
  await db.transaction(async (client) => {
    await client.query("DROP SCHEMA IF EXISTS readmodel CASCADE");
  });
  await migrateReadModel(db);
}

export class MarketMismatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MarketMismatchError";
  }
}

/** The eight fields that must agree for two markets to be the same market. */
function compareMarkets(a: {
  base: string; quote: string; baseDecimals: number; quoteDecimals: number;
  tickSize: bigint; lotSize: bigint;
}, b: typeof a): string[] {
  const differences: string[] = [];
  if (a.base !== b.base) differences.push(`base ${a.base} vs ${b.base}`);
  if (a.quote !== b.quote) differences.push(`quote ${a.quote} vs ${b.quote}`);
  if (a.baseDecimals !== b.baseDecimals) {
    differences.push(`baseDecimals ${a.baseDecimals} vs ${b.baseDecimals}`);
  }
  if (a.quoteDecimals !== b.quoteDecimals) {
    differences.push(`quoteDecimals ${a.quoteDecimals} vs ${b.quoteDecimals}`);
  }
  if (a.tickSize !== b.tickSize) differences.push(`tickSize ${a.tickSize} vs ${b.tickSize}`);
  if (a.lotSize !== b.lotSize) differences.push(`lotSize ${a.lotSize} vs ${b.lotSize}`);
  return differences;
}

/**
 * Record the market this projection is for, VALIDATING rather than replacing.
 *
 * An earlier version used ON CONFLICT DO UPDATE, which let an incompatible
 * configuration overwrite existing metadata: BTC/USDT with 8 and 6 decimals
 * silently became ETH/USDC with 6 and 6, leaving every already-projected
 * value to be read under the wrong scale. Nothing complained.
 *
 * Now:
 *   - missing metadata is initialised;
 *   - existing metadata is CHECKED, and a mismatch is refused without
 *     touching any projected row;
 *   - deliberate replacement happens only through a scoped rebuild, which
 *     drops the schema first.
 */
export async function setReadModelMarket(db: Database, market: Market): Promise<void> {
  // The comparison happens OUTSIDE the transaction. Throwing inside it means
  // the transaction helper rolls back and rethrows a ConfirmedRollback, so the
  // caller sees a database error rather than the mismatch - which is exactly
  // what happened when this check first ran inside the transaction.
  const existing = await db.query(
    `SELECT base, quote, base_decimals, quote_decimals, tick_size, lot_size
       FROM readmodel.market WHERE only_row = TRUE`,
  );
  const row = existing.rows[0] as Record<string, unknown> | undefined;
  if (row !== undefined) {
    assertMarketMatches(row, market);
    return;                                    // already correct; nothing to do
  }

  try {
    await db.transaction(async (client) => {
      await client.query(
        `INSERT INTO readmodel.market
           (only_row, base, quote, base_decimals, quote_decimals, tick_size, lot_size)
         VALUES (TRUE, $1, $2, $3, $4, $5, $6)`,
        [
          market.base, market.quote, market.baseDecimals, market.quoteDecimals,
          fromBigInt(market.tickSize, "tick_size"), fromBigInt(market.lotSize, "lot_size"),
        ],
      );
    });
  } catch (error) {
    // Another initialiser may have inserted between the read and the write.
    // Re-read and validate rather than assuming agreement.
    const again = await db.query(
      `SELECT base, quote, base_decimals, quote_decimals, tick_size, lot_size
         FROM readmodel.market WHERE only_row = TRUE`,
    );
    const inserted = again.rows[0] as Record<string, unknown> | undefined;
    if (inserted === undefined) throw error;
    assertMarketMatches(inserted, market);
  }
}

/** Compare a stored metadata row with a market, or throw. */
function assertMarketMatches(row: Record<string, unknown>, market: Market): void {
  const stored = {
    base: String(row["base"]), quote: String(row["quote"]),
    baseDecimals: Number(row["base_decimals"]), quoteDecimals: Number(row["quote_decimals"]),
    tickSize: BigInt(String(row["tick_size"])), lotSize: BigInt(String(row["lot_size"])),
  };
  const differences = compareMarkets(stored, market);
  if (differences.length > 0) {
    throw new MarketMismatchError(
      `this read model was built for a different market (${differences.join("; ")}). `
      + "Rebuild the read model if the change is deliberate; existing projected values were "
      + "recorded under the stored market's scale and were left untouched.",
    );
  }
}

/**
 * Confirm a market agrees with the log's own genesis record, then record it.
 *
 * The WAL is authoritative for which market a history belongs to, so a caller
 * passing a market is checked against genesis before anything is stored.
 */
export async function ensureReadModelMarket(
  db: Database, directory: string, market: Market,
): Promise<void> {
  const { genesisMarket } = await import("./reader.js");
  const genesis = genesisMarket(directory);
  const differences = compareMarkets(genesis, market);
  if (differences.length > 0) {
    throw new MarketMismatchError(
      `the supplied market disagrees with the log's genesis record (${differences.join("; ")}). `
      + "The write-ahead log is authoritative for which market a history belongs to.",
    );
  }
  await setReadModelMarket(db, market);
}

/** The market the projection was built for, if one is recorded. */
export async function readReadModelMarket(db: Database): Promise<{
  base: string; quote: string; baseDecimals: number; quoteDecimals: number;
  tickSize: bigint; lotSize: bigint;
} | null> {
  const result = await db.query(
    `SELECT base, quote, base_decimals, quote_decimals, tick_size, lot_size
       FROM readmodel.market WHERE only_row = TRUE`,
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    base: String(row["base"]), quote: String(row["quote"]),
    baseDecimals: Number(row["base_decimals"]), quoteDecimals: Number(row["quote_decimals"]),
    tickSize: BigInt(String(row["tick_size"])), lotSize: BigInt(String(row["lot_size"])),
  };
}
