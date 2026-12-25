/**
 * Applying recorded results to the PostgreSQL read model.
 *
 * ── What this does NOT do ────────────────────────────────────────
 *
 * It does not match orders, evaluate business rules, allocate
 * identifiers, or decide anything. Every value written here was decided by
 * the single writer and recorded in the WAL; this module copies it. If a
 * question cannot be answered by reading a recorded field, it is not this
 * module's question.
 *
 * ── Why order matters, even though values are absolute ───────────
 *
 * Recorded balances and order states are ABSOLUTE post-transaction values,
 * which makes each record self-describing but does NOT make replay
 * order-independent: applying decision 7 after decision 9 would write
 * decision 7's absolute balance over a later one. So a batch must be
 * contiguous and ascending, and within a batch the LAST write for a row
 * must win while every trade is still recorded.
 */

import type pg from "pg";

import type { ResolvedTransaction } from "../engine/Planner.js";
import { fromBigInt, fromIdentifier } from "../postgres/numeric.js";

/** One WAL decision as the projector consumes it. */
export interface ProjectableDecision {
  readonly decisionSeq: number;
  /** Absent for a recorded rejection, which changes no financial state. */
  readonly transaction: ResolvedTransaction | null;
  /** The byte offset just past this record's frame. */
  readonly endOffset: number;
  /** The raw frame bytes, for the history chain. */
  readonly frame: Buffer;
}

export interface ApplyCounts {
  readonly decisions: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly accountsCreated: number;
  readonly balanceRows: number;
  readonly supplyRows: number;
  readonly orderRows: number;
  readonly trades: number;
}

/**
 * Fold a batch into the row sets to write.
 *
 * Collapsing in memory first is what preserves sequential semantics with
 * batched SQL: three decisions touching one balance produce ONE row carrying
 * the third decision's value, while all three decisions' trades survive. The
 * alternative - one statement per decision - would be correct but costs a
 * round trip per decision.
 */
class BatchFold {
  public readonly accounts = new Set<number>();
  public readonly balances = new Map<string, { userId: number; asset: string; available: bigint; locked: bigint }>();
  public readonly supply = new Map<string, bigint>();
  /** orderId -> the latest absolute order row in this batch. */
  public readonly orders = new Map<number, {
    orderId: number; userId: number; side: string; price: bigint;
    originalQty: bigint; executedQty: bigint; openQty: bigint; cancelledQty: bigint;
    status: string; decisionSeq: number;
  }>();
  public readonly trades: Array<{
    tradeId: number; decisionSeq: number; transactionSeq: number;
    makerOrderId: number; takerOrderId: number; buyOrderId: number; sellOrderId: number;
    buyerUserId: number; sellerUserId: number;
    price: bigint; quantity: bigint; quoteAmount: bigint;
  }> = [];

  /** Updates to orders that already exist in the database. */
  public readonly updates = new Map<number, {
    orderId: number; executedQty: bigint; openQty: bigint; cancelledQty: bigint;
    status: string; decisionSeq: number;
  }>();

  public accepted = 0;
  public rejected = 0;

  public add(decision: ProjectableDecision): void {
    const t = decision.transaction;
    if (t === null) { this.rejected += 1; return; }
    this.accepted += 1;

    for (const userId of t.createdAccounts) this.accounts.add(userId);
    // Every user the batch mentions must have an account row, because the
    // balance and trade rows reference it. A user credited before the
    // projection's start offset already has one; INSERT ... ON CONFLICT makes
    // re-asserting it harmless.
    this.accounts.add(t.userId);

    for (const b of t.balanceUpdates) {
      this.accounts.add(b.userId);
      // Later decisions overwrite earlier ones for the same row: absolute
      // values, applied in ascending order.
      this.balances.set(`${String(b.userId)}\u0000${b.asset}`, {
        userId: b.userId, asset: b.asset, available: b.availableAfter, locked: b.lockedAfter,
      });
    }
    for (const s of t.supplyUpdates) this.supply.set(s.asset, s.supplyAfter);

    if (t.acceptedOrder !== null) {
      const o = t.acceptedOrder;
      this.orders.set(o.orderId, {
        orderId: o.orderId, userId: o.userId, side: o.side, price: o.price,
        originalQty: o.originalQty, executedQty: o.executedQty, openQty: o.openQty,
        cancelledQty: o.cancelledQty, status: o.status, decisionSeq: decision.decisionSeq,
      });
    }
    for (const u of t.orderUpdates) {
      // A pre-existing order: its immutable columns are already stored, so
      // only the mutable subset is carried. If the same order is also created
      // in this batch, merge onto that row rather than losing its identity.
      const existing = this.orders.get(u.orderId);
      if (existing !== undefined) {
        this.orders.set(u.orderId, {
          ...existing,
          executedQty: u.executedQty, openQty: u.openQty, cancelledQty: u.cancelledQty,
          status: u.status, decisionSeq: decision.decisionSeq,
        });
      } else {
        this.updates.set(u.orderId, {
          orderId: u.orderId, executedQty: u.executedQty, openQty: u.openQty,
          cancelledQty: u.cancelledQty, status: u.status, decisionSeq: decision.decisionSeq,
        });
      }
    }

    for (const trade of t.trades) {
      this.accounts.add(trade.buyerUserId);
      this.accounts.add(trade.sellerUserId);
      this.trades.push({
        tradeId: trade.tradeId, decisionSeq: decision.decisionSeq, transactionSeq: t.transactionSeq,
        makerOrderId: trade.makerOrderId, takerOrderId: trade.takerOrderId,
        buyOrderId: trade.buyOrderId, sellOrderId: trade.sellOrderId,
        buyerUserId: trade.buyerUserId, sellerUserId: trade.sellerUserId,
        price: trade.price, quantity: trade.quantity, quoteAmount: trade.quoteAmount,
      });
    }
  }
}

/** Build a `($1,$2,...),($n,...)` placeholder list for a multi-row insert. */
function placeholders(rows: number, columns: number): string {
  const groups: string[] = [];
  for (let r = 0; r < rows; r++) {
    const cols: string[] = [];
    for (let c = 0; c < columns; c++) cols.push(`$${String(r * columns + c + 1)}`);
    groups.push(`(${cols.join(",")})`);
  }
  return groups.join(",");
}

/**
 * PostgreSQL's wire protocol allows at most 65,535 bind parameters per
 * statement. A valid large multi-maker sweep exceeds that while staying well
 * inside the 8 MiB WAL record limit: reproduced with a 6,000-maker sweep,
 * which is 72,000 parameters for the trades insert and is rejected outright.
 *
 * Statements are therefore CHUNKED. The chunks run inside the same
 * transaction as the cursor advancement, so a financial transaction is never
 * split across independently committed cursors - only across statements.
 */
const MAX_BIND_PARAMETERS = 65_535;
/** Leave headroom so a caller's own parameters cannot push a chunk over. */
const PARAMETER_BUDGET = 60_000;

function chunkSize(columns: number): number {
  return Math.max(1, Math.floor(PARAMETER_BUDGET / Math.max(1, columns)));
}

/**
 * Run one multi-row statement in parameter-bounded chunks.
 *
 * `build` receives the placeholder list for its chunk and returns the SQL;
 * `flatten` turns a chunk of rows into its parameters.
 */
async function chunked<T>(
  client: pg.PoolClient, rows: readonly T[], columns: number,
  build: (placeholderList: string) => string,
  flatten: (chunk: readonly T[]) => unknown[],
): Promise<number> {
  const size = chunkSize(columns);
  let affected = 0;
  for (let i = 0; i < rows.length; i += size) {
    const chunk = rows.slice(i, i + size);
    const parameters = flatten(chunk);
    if (parameters.length > MAX_BIND_PARAMETERS) {
      throw new Error(
        `a projection statement would bind ${parameters.length} parameters, above PostgreSQL's `
        + `${MAX_BIND_PARAMETERS} limit; chunking is misconfigured`,
      );
    }
    const result = await client.query(build(placeholders(chunk.length, columns)), parameters);
    affected += result.rowCount ?? 0;
  }
  return affected;
}

/**
 * Apply a contiguous batch inside an open transaction.
 *
 * The caller owns the transaction and the cursor; this writes only projection
 * data. Statement count is bounded by the number of row KINDS, not by the
 * number of decisions or trades.
 */
export async function applyBatch(
  client: pg.PoolClient, batch: readonly ProjectableDecision[],
): Promise<ApplyCounts> {
  const fold = new BatchFold();
  let previous: number | null = null;
  for (const decision of batch) {
    if (previous !== null && decision.decisionSeq !== previous + 1) {
      throw new Error(
        `the batch is not contiguous: decision ${decision.decisionSeq} follows ${previous}. `
        + "Absolute recorded values cannot be applied out of sequence.",
      );
    }
    previous = decision.decisionSeq;
    fold.add(decision);
  }

  if (fold.accounts.size > 0) {
    await chunked(client, [...fold.accounts], 1,
      (ph) => `INSERT INTO readmodel.accounts (user_id) VALUES ${ph}
               ON CONFLICT (user_id) DO NOTHING`,
      (chunk) => chunk.map((id) => fromIdentifier(id, "user_id")));
  }

  // Orders before trades and balances: the trade rows reference them.
  if (fold.orders.size > 0) {
    await chunked(client, [...fold.orders.values()], 10,
      (ph) => `INSERT INTO readmodel.orders
         (order_id, user_id, side, price, original_qty, executed_qty, open_qty, cancelled_qty, status, decision_seq)
       VALUES ${ph}
       ON CONFLICT (order_id) DO UPDATE SET
         executed_qty = EXCLUDED.executed_qty,
         open_qty = EXCLUDED.open_qty,
         cancelled_qty = EXCLUDED.cancelled_qty,
         status = EXCLUDED.status,
         decision_seq = EXCLUDED.decision_seq`,
      (chunk) => chunk.flatMap((o) => [
        fromIdentifier(o.orderId, "order_id"), fromIdentifier(o.userId, "user_id"), o.side,
        fromBigInt(o.price, "price"), fromBigInt(o.originalQty, "original_qty"),
        fromBigInt(o.executedQty, "executed_qty"), fromBigInt(o.openQty, "open_qty"),
        fromBigInt(o.cancelledQty, "cancelled_qty"), o.status,
        fromIdentifier(o.decisionSeq, "decision_seq"),
      ]));
  }

  if (fold.updates.size > 0) {
    const rows = [...fold.updates.values()];
    // An update must target a row that already exists: an order this batch did
    // not create and the database does not hold means the projection is
    // missing history, which is an inconsistency rather than something to
    // insert a partial row for.
    // Every column is cast explicitly. Parameters inside a VALUES list carry
    // no type, so PostgreSQL infers text and then refuses to assign text to a
    // numeric column - which failed the whole transaction deterministically.
    const affected = await chunked(client, rows, 6,
      (ph) => `UPDATE readmodel.orders AS o SET
         executed_qty  = v.executed_qty::numeric(38,0),
         open_qty      = v.open_qty::numeric(38,0),
         cancelled_qty = v.cancelled_qty::numeric(38,0),
         status        = v.status::text,
         decision_seq  = v.decision_seq::bigint
       FROM (VALUES ${ph}) AS
         v(order_id, executed_qty, open_qty, cancelled_qty, status, decision_seq)
       WHERE o.order_id = v.order_id::bigint`,
      (chunk) => chunk.flatMap((o) => [
        fromIdentifier(o.orderId, "order_id"), fromBigInt(o.executedQty, "executed_qty"),
        fromBigInt(o.openQty, "open_qty"), fromBigInt(o.cancelledQty, "cancelled_qty"),
        o.status, fromIdentifier(o.decisionSeq, "decision_seq"),
      ]));
    if (affected !== rows.length) {
      throw new Error(
        `a batch updated ${affected} of ${rows.length} pre-existing orders: `
        + "the projection is missing orders the recorded results refer to",
      );
    }
  }

  if (fold.balances.size > 0) {
    await chunked(client, [...fold.balances.values()], 4,
      (ph) => `INSERT INTO readmodel.balances (user_id, asset, available, locked)
       VALUES ${ph}
       ON CONFLICT (user_id, asset) DO UPDATE SET
         available = EXCLUDED.available, locked = EXCLUDED.locked`,
      (chunk) => chunk.flatMap((b) => [
        fromIdentifier(b.userId, "user_id"), b.asset,
        fromBigInt(b.available, "available"), fromBigInt(b.locked, "locked"),
      ]));
  }

  if (fold.supply.size > 0) {
    await chunked(client, [...fold.supply], 2,
      (ph) => `INSERT INTO readmodel.supply (asset, supply) VALUES ${ph}
       ON CONFLICT (asset) DO UPDATE SET supply = EXCLUDED.supply`,
      (chunk) => chunk.flatMap(([asset, supply]) => [asset, fromBigInt(supply, "supply")]));
  }

  if (fold.trades.length > 0) {
    // Trades are append-only and identifiers are unique, so a conflict means
    // the same decision is being applied twice - which the cursor check is
    // supposed to prevent. Surfacing it is better than absorbing it.
    await chunked(client, fold.trades, 12,
      (ph) => `INSERT INTO readmodel.trades
         (trade_id, decision_seq, transaction_seq, maker_order_id, taker_order_id,
          buy_order_id, sell_order_id, buyer_user_id, seller_user_id, price, quantity, quote_amount)
       VALUES ${ph}`,
      (chunk) => chunk.flatMap((t) => [
        fromIdentifier(t.tradeId, "trade_id"), fromIdentifier(t.decisionSeq, "decision_seq"),
        fromIdentifier(t.transactionSeq, "transaction_seq"),
        fromIdentifier(t.makerOrderId, "maker_order_id"), fromIdentifier(t.takerOrderId, "taker_order_id"),
        fromIdentifier(t.buyOrderId, "buy_order_id"), fromIdentifier(t.sellOrderId, "sell_order_id"),
        fromIdentifier(t.buyerUserId, "buyer_user_id"), fromIdentifier(t.sellerUserId, "seller_user_id"),
        fromBigInt(t.price, "price"), fromBigInt(t.quantity, "quantity"),
        fromBigInt(t.quoteAmount, "quote_amount"),
      ]));
  }

  return Object.freeze({
    decisions: batch.length,
    accepted: fold.accepted,
    rejected: fold.rejected,
    accountsCreated: fold.accounts.size,
    balanceRows: fold.balances.size,
    supplyRows: fold.supply.size,
    orderRows: fold.orders.size + fold.updates.size,
    trades: fold.trades.length,
  });
}
