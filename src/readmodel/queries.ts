/**
 * The read-model query interface.
 *
 * ── Every answer carries the sequence it is as of ────────────────
 *
 * A projection is eventually consistent with the writer. It may be behind, or
 * it may be completely caught up - both are normal, and it is NOT correct to
 * say it is behind by at least one batch. What a caller cannot do is tell
 * which, so every response reports the decision sequence it represents and
 * the caller decides whether that is fresh enough.
 *
 * ── Coherence across several answers ─────────────────────────────
 *
 * When more than one result is returned under ONE as-of sequence, they are
 * read inside a single REPEATABLE READ read-only transaction. Issuing
 * independent READ COMMITTED queries and then labelling them with one
 * sequence would be a claim the reads do not support: the projector can
 * commit a batch between them.
 *
 * ── What never comes from here ───────────────────────────────────
 *
 * Any balance or order state that a financial decision depends on. Reserving
 * funds reads balances, and that read must be the writer's own. Nothing in
 * this module may enter the trading acknowledgement path.
 */

import type pg from "pg";

import type { Database } from "../postgres/db.js";

export interface AsOf {
  /** The decision sequence this answer represents. */
  readonly asOfDecisionSeq: number;
}

export interface BalanceRow {
  readonly userId: number;
  readonly asset: string;
  readonly available: string;
  readonly locked: string;
}

export interface OrderRow {
  readonly orderId: number;
  readonly userId: number;
  readonly side: string;
  readonly price: string;
  readonly originalQty: string;
  readonly executedQty: string;
  readonly openQty: string;
  readonly cancelledQty: string;
  readonly status: string;
}

export interface TradeRow {
  readonly tradeId: number;
  readonly price: string;
  readonly quantity: string;
  readonly quoteAmount: string;
  readonly buyerUserId: number;
  readonly sellerUserId: number;
  readonly buyOrderId: number;
  readonly sellOrderId: number;
}

export interface DepthLevel {
  readonly price: string;
  readonly quantity: string;
  readonly orders: number;
}

/** Bounds, so a query cannot be asked for an unbounded result. */
const MAX_PAGE = 500;
const DEFAULT_PAGE = 50;
const clampPage = (n: number | undefined): number =>
  Math.min(MAX_PAGE, Math.max(1, Math.trunc(n ?? DEFAULT_PAGE)));

async function cursorSeq(client: pg.PoolClient): Promise<number> {
  const result = await client.query(
    "SELECT decision_seq FROM readmodel.projection_cursor WHERE only_row = TRUE");
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row === undefined ? 0 : Number(row["decision_seq"]);
}

function toBalance(row: Record<string, unknown>): BalanceRow {
  return {
    userId: Number(row["user_id"]), asset: String(row["asset"]),
    available: String(row["available"]), locked: String(row["locked"]),
  };
}

function toOrder(row: Record<string, unknown>): OrderRow {
  return {
    orderId: Number(row["order_id"]), userId: Number(row["user_id"]),
    side: String(row["side"]), price: String(row["price"]),
    originalQty: String(row["original_qty"]), executedQty: String(row["executed_qty"]),
    openQty: String(row["open_qty"]), cancelledQty: String(row["cancelled_qty"]),
    status: String(row["status"]),
  };
}

function toTrade(row: Record<string, unknown>): TradeRow {
  return {
    tradeId: Number(row["trade_id"]), price: String(row["price"]),
    quantity: String(row["quantity"]), quoteAmount: String(row["quote_amount"]),
    buyerUserId: Number(row["buyer_user_id"]), sellerUserId: Number(row["seller_user_id"]),
    buyOrderId: Number(row["buy_order_id"]), sellOrderId: Number(row["sell_order_id"]),
  };
}

export class ReadModelQueries {
  readonly #db: Database;

  public constructor(db: Database) { this.#db = db; }

  /** One user's balances. */
  public async balances(userId: number): Promise<AsOf & { balances: readonly BalanceRow[] }> {
    return this.#coherent(async (client) => {
      const result = await client.query(
        "SELECT user_id, asset, available, locked FROM readmodel.balances WHERE user_id = $1 ORDER BY asset",
        [String(userId)]);
      return { balances: result.rows.map((r) => toBalance(r as Record<string, unknown>)) };
    });
  }

  /** A user's still-open orders, newest first. */
  public async openOrders(
    userId: number, limit?: number,
  ): Promise<AsOf & { orders: readonly OrderRow[] }> {
    const page = clampPage(limit);
    return this.#coherent(async (client) => {
      const result = await client.query(
        `SELECT order_id, user_id, side, price, original_qty, executed_qty, open_qty, cancelled_qty, status
           FROM readmodel.orders WHERE user_id = $1 AND open_qty > 0
          ORDER BY order_id DESC LIMIT $2`,
        [String(userId), String(page)]);
      return { orders: result.rows.map((r) => toOrder(r as Record<string, unknown>)) };
    });
  }

  /** A user's order history, newest first, paginated by order id. */
  public async orderHistory(
    userId: number, options: { limit?: number; before?: number } = {},
  ): Promise<AsOf & { orders: readonly OrderRow[]; nextBefore: number | null }> {
    const page = clampPage(options.limit);
    return this.#coherent(async (client) => {
      const before = options.before;
      const result = await client.query(
        `SELECT order_id, user_id, side, price, original_qty, executed_qty, open_qty, cancelled_qty, status
           FROM readmodel.orders
          WHERE user_id = $1 AND ($2::bigint IS NULL OR order_id < $2::bigint)
          ORDER BY order_id DESC LIMIT $3`,
        [String(userId), before === undefined ? null : String(before), String(page)]);
      const orders = result.rows.map((r) => toOrder(r as Record<string, unknown>));
      return {
        orders,
        nextBefore: orders.length === page ? (orders[orders.length - 1]?.orderId ?? null) : null,
      };
    });
  }

  /** Recent trades across the market, newest first. */
  public async recentTrades(limit?: number): Promise<AsOf & { trades: readonly TradeRow[] }> {
    const page = clampPage(limit);
    return this.#coherent(async (client) => {
      const result = await client.query(
        `SELECT trade_id, price, quantity, quote_amount, buyer_user_id, seller_user_id,
                buy_order_id, sell_order_id
           FROM readmodel.trades ORDER BY trade_id DESC LIMIT $1`,
        [String(page)]);
      return { trades: result.rows.map((r) => toTrade(r as Record<string, unknown>)) };
    });
  }

  /** Paginated trade history, newest first, keyed by trade id. */
  public async tradeHistory(
    options: { limit?: number; before?: number; userId?: number } = {},
  ): Promise<AsOf & { trades: readonly TradeRow[]; nextBefore: number | null }> {
    const page = clampPage(options.limit);
    return this.#coherent(async (client) => {
      const result = await client.query(
        `SELECT trade_id, price, quantity, quote_amount, buyer_user_id, seller_user_id,
                buy_order_id, sell_order_id
           FROM readmodel.trades
          WHERE ($1::bigint IS NULL OR trade_id < $1::bigint)
            AND ($2::bigint IS NULL OR buyer_user_id = $2::bigint OR seller_user_id = $2::bigint)
          ORDER BY trade_id DESC LIMIT $3`,
        [
          options.before === undefined ? null : String(options.before),
          options.userId === undefined ? null : String(options.userId),
          String(page),
        ]);
      const trades = result.rows.map((r) => toTrade(r as Record<string, unknown>));
      return {
        trades,
        nextBefore: trades.length === page ? (trades[trades.length - 1]?.tradeId ?? null) : null,
      };
    });
  }

  /**
   * Order-book depth, aggregated from resting orders.
   *
   * Bids descend and asks ascend, which is the order a book is read in. The
   * partial index on open orders is what keeps this proportional to the live
   * book rather than to all history, and is why no separate materialized depth
   * table exists: adding one would be a second representation to keep correct
   * without a measurement saying it is needed.
   */
  public async depth(levels?: number): Promise<AsOf & {
    bids: readonly DepthLevel[]; asks: readonly DepthLevel[];
  }> {
    const page = clampPage(levels);
    return this.#coherent(async (client) => {
      const side = async (which: "buy" | "sell", direction: "DESC" | "ASC"): Promise<DepthLevel[]> => {
        const result = await client.query(
          `SELECT price, sum(open_qty) AS quantity, count(*)::bigint AS orders
             FROM readmodel.orders WHERE side = $1 AND open_qty > 0
            GROUP BY price ORDER BY price ${direction} LIMIT $2`,
          [which, String(page)]);
        return result.rows.map((r) => {
          const o = r as Record<string, unknown>;
          return {
            price: String(o["price"]), quantity: String(o["quantity"]),
            orders: Number(o["orders"]),
          };
        });
      };
      return { bids: await side("buy", "DESC"), asks: await side("sell", "ASC") };
    });
  }

  /**
   * Where the projection stands. Deliberately cheap.
   *
   * This reads the cursor row and the highest trade id - an index lookup -
   * and nothing else. An earlier version ran count(*) over trades, orders and
   * accounts, which makes an operational-status poll scan every historical
   * table and grow more expensive exactly as history grows. Lag is a
   * difference of two sequence numbers; it never requires counting rows.
   */
  public async status(): Promise<AsOf & {
    walOffset: number; latestTradeId: number | null;
  }> {
    return this.#coherent(async (client) => {
      const cursor = await client.query(
        "SELECT wal_offset FROM readmodel.projection_cursor WHERE only_row = TRUE");
      // ORDER BY ... LIMIT 1 on the primary key: no scan.
      const latest = await client.query(
        "SELECT trade_id FROM readmodel.trades ORDER BY trade_id DESC LIMIT 1");
      const row = cursor.rows[0] as Record<string, unknown> | undefined;
      const trade = latest.rows[0] as Record<string, unknown> | undefined;
      return {
        walOffset: row === undefined ? 0 : Number(row["wal_offset"]),
        latestTradeId: trade === undefined ? null : Number(trade["trade_id"]),
      };
    });
  }

  /**
   * Exact row counts. NOT part of status: these scan.
   *
   * Kept for tests and one-off inspection, and named so no one reaches for it
   * in a polling path by accident.
   */
  public async expensiveCounts(): Promise<AsOf & {
    trades: number; orders: number; accounts: number;
  }> {
    return this.#coherent(async (client) => {
      const counts = await client.query(
        `SELECT (SELECT count(*)::bigint FROM readmodel.trades)   AS trades,
                (SELECT count(*)::bigint FROM readmodel.orders)   AS orders,
                (SELECT count(*)::bigint FROM readmodel.accounts) AS accounts`);
      const c = counts.rows[0] as Record<string, unknown>;
      return {
        trades: Number(c["trades"]), orders: Number(c["orders"]), accounts: Number(c["accounts"]),
      };
    });
  }

  /**
   * Several results under ONE as-of sequence, from one coherent snapshot.
   *
   * This is the method to use when a caller needs, say, balances and open
   * orders that agree with each other. Running the two separately would give
   * two answers from two different projection states.
   */
  public async together<T>(
    body: (q: CoherentReader) => Promise<T>,
  ): Promise<AsOf & { result: T }> {
    return this.#coherent(async (client) => ({ result: await body(new CoherentReader(client)) }));
  }

  async #coherent<T extends object>(body: (client: pg.PoolClient) => Promise<T>): Promise<AsOf & T> {
    return this.#db.transaction(async (client) => {
      const result = await body(client);
      // The sequence is read inside the SAME snapshot as the data, so it
      // describes exactly what was returned.
      const asOfDecisionSeq = await cursorSeq(client);
      return { ...result, asOfDecisionSeq };
    }, { isolation: "repeatable read", readOnly: true });
  }
}

/** Reads bound to one coherent snapshot. */
export class CoherentReader {
  readonly #client: pg.PoolClient;
  public constructor(client: pg.PoolClient) { this.#client = client; }

  public async balances(userId: number): Promise<readonly BalanceRow[]> {
    const result = await this.#client.query(
      "SELECT user_id, asset, available, locked FROM readmodel.balances WHERE user_id = $1 ORDER BY asset",
      [String(userId)]);
    return result.rows.map((r) => toBalance(r as Record<string, unknown>));
  }

  public async openOrders(userId: number, limit?: number): Promise<readonly OrderRow[]> {
    const result = await this.#client.query(
      `SELECT order_id, user_id, side, price, original_qty, executed_qty, open_qty, cancelled_qty, status
         FROM readmodel.orders WHERE user_id = $1 AND open_qty > 0
        ORDER BY order_id DESC LIMIT $2`,
      [String(userId), String(clampPage(limit))]);
    return result.rows.map((r) => toOrder(r as Record<string, unknown>));
  }

  public async recentTrades(limit?: number): Promise<readonly TradeRow[]> {
    const result = await this.#client.query(
      `SELECT trade_id, price, quantity, quote_amount, buyer_user_id, seller_user_id,
              buy_order_id, sell_order_id
         FROM readmodel.trades ORDER BY trade_id DESC LIMIT $1`,
      [String(clampPage(limit))]);
    return result.rows.map((r) => toTrade(r as Record<string, unknown>));
  }
}
