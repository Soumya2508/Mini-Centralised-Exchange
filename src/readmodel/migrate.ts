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

/** Record the market this projection is for. */
export async function setReadModelMarket(db: Database, market: Market): Promise<void> {
  await db.transaction(async (client) => {
    await client.query(
      `INSERT INTO readmodel.market
         (only_row, base, quote, base_decimals, quote_decimals, tick_size, lot_size)
       VALUES (TRUE, $1, $2, $3, $4, $5, $6)
       ON CONFLICT (only_row) DO UPDATE SET
         base = EXCLUDED.base, quote = EXCLUDED.quote,
         base_decimals = EXCLUDED.base_decimals, quote_decimals = EXCLUDED.quote_decimals,
         tick_size = EXCLUDED.tick_size, lot_size = EXCLUDED.lot_size`,
      [
        market.base, market.quote, market.baseDecimals, market.quoteDecimals,
        fromBigInt(market.tickSize, "tick_size"), fromBigInt(market.lotSize, "lot_size"),
      ],
    );
  });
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
