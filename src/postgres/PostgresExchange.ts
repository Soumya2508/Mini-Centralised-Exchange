/**
 * A PostgreSQL-authoritative exchange, semantically equivalent to Stage A.
 *
 * ── Where authority lives ──────────────────────────────────────
 *
 * PostgreSQL owns balances, orders, supply and counters. The Stage A engine is
 * not running anywhere here, not as a cache and not as a mirror, and the whole
 * database is never loaded into memory. What IS shared is the proven pure
 * material: `settle` and `priceImprovement` from domain/units, the runtime
 * command validators from domain/validate, and the domain types. Those are
 * arithmetic and parsing with no state; re-deriving them would mean a second
 * implementation of the rules to keep in step.
 *
 * Transaction-local calculation operates on rows read in that transaction.
 *
 * ── The global gate ────────────────────────────────────────────
 *
 * Every state-changing command takes a row-exclusive lock on the single
 * `counters` row BEFORE reading any mutable trading state, in a statement of
 * its own. Two reasons it must be its own statement:
 *
 *   - under READ COMMITTED each statement takes a fresh snapshot, so the first
 *     read AFTER the gate is granted sees everything committed before it;
 *   - folded into a read, the read's snapshot would predate the lock.
 *
 * Maker-row locking alone is NOT sufficient, which is why the gate exists.
 * Against an empty book, transaction A finds no asks and rests a buy at 110
 * while B finds no bids and rests a sell at 100. Both commit; the book is
 * crossed. Neither had a maker row to lock, and no amount of row locking or
 * READ COMMITTED requalification prevents it. Only serializing the whole
 * trading operation does.
 *
 * ── What follows from holding the gate ─────────────────────────
 *
 * No other compliant writer can mutate trading state while it is held, so
 * `FOR UPDATE` on balances and maker orders would be redundant and is not
 * taken. The gate is the only lock on the command path.
 *
 * That is an assumption, not a theorem: it holds only while **every** writer
 * takes the gate first. A direct `UPDATE balance` from psql, an admin script,
 * or a future code path that forgets, breaks it. There is no way to enforce
 * that inside PostgreSQL short of revoking table privileges and routing
 * everything through functions; it is enforced here by convention, by this
 * being the only write path in the codebase, and by the diagnostic invariant
 * scan, which detects the damage afterwards. Deadlock freedom between
 * exchange commands follows from the same assumption: one lock, taken first,
 * by everyone.
 *
 * ── Scope ──────────────────────────────────────────────────────
 *
 * This is a serialized database-authoritative exchange that accepts concurrent
 * client submissions. It is not parallel matching. Clients queue on the gate;
 * the waiting is real and is reported rather than hidden.
 */

import type pg from "pg";
import { settle, type Market, type Side } from "../domain/units.js";
import { validateTradingCommand, validateAdminCommand } from "../domain/validate.js";
import type { PlaceLimitOrderCommand, CancelOrderCommand, CreditBalanceCommand } from "../domain/validate.js";
import type { OrderRecord, OrderStatus } from "../state/OrderStore.js";
import type { BalanceView, UserId } from "../state/Accounts.js";
import type { Counters, ResolvedTransaction, TradeRecord } from "../engine/Planner.js";
import { Database, BusinessRejection, DatabaseFault, UnknownCommitOutcome, ConfirmedRollback } from "./db.js";
import { loadMarket } from "./migrate.js";
import { takeBalanceFault, checkWriteFault } from "./faults.js";
import { toBigInt, fromBigInt, toIdentifier, fromIdentifier, toCount } from "./numeric.js";

// ---------------------------------------------------------------------------
// Outcomes — the same four shapes as Stage A
// ---------------------------------------------------------------------------

export interface PgAccepted {
  readonly ok: true;
  readonly transaction: ResolvedTransaction;
  /** Driver round trips for this command, counted, not estimated. */
  readonly roundTrips: number;
  /** Time spent waiting for the global gate - queueing behind other clients. */
  readonly gateWaitMs: number;
  /** BEGIN to COMMIT inclusive, as measured on the client. */
  readonly transactionMs: number;
}
export interface PgRejected { readonly ok: false; readonly kind: "rejected"; readonly code: string; readonly message: string }
export interface PgInternal { readonly ok: false; readonly kind: "internal"; readonly code: string; readonly message: string }
export interface PgUnknown { readonly ok: false; readonly kind: "unknown"; readonly code: "UNKNOWN_COMMIT_OUTCOME"; readonly message: string }
export type PgOutcome = PgAccepted | PgRejected | PgInternal | PgUnknown;

/** How many makers to fetch per batch. Bounded, so a one-fill taker does not
 *  materialise the whole book; see the design note on keyset pagination. */
const MAKER_BATCH = 32;

export interface PgSnapshot {
  readonly counters: Counters;
  readonly accounts: readonly UserId[];
  readonly balances: ReadonlyArray<{ userId: UserId; asset: string; available: bigint; locked: bigint }>;
  readonly supply: ReadonlyArray<{ asset: string; credited: bigint }>;
  readonly orders: readonly OrderRecord[];
  readonly trades: ReadonlyArray<{
    tradeId: number; transactionSeq: number; makerOrderId: number; takerOrderId: number;
    price: bigint; quantity: bigint; quoteAmount: bigint; seqInTransaction: number;
  }>;
}

interface OrderRowShape {
  order_id: string; user_id: string; side: Side; price: string;
  original_qty: string; open_qty: string; executed_qty: string;
  cancelled_qty: string; status: OrderStatus;
}

function readOrder(row: OrderRowShape): OrderRecord {
  return Object.freeze({
    orderId: toIdentifier(row.order_id, "order_id"),
    userId: toIdentifier(row.user_id, "user_id"),
    side: row.side,
    price: toBigInt(row.price, "price"),
    originalQty: toBigInt(row.original_qty, "original_qty"),
    openQty: toBigInt(row.open_qty, "open_qty"),
    executedQty: toBigInt(row.executed_qty, "executed_qty"),
    cancelledQty: toBigInt(row.cancelled_qty, "cancelled_qty"),
    status: row.status,
  });
}

/** A balance slot that remembers what it was read as. */
interface Slot { available: bigint; locked: bigint; readonly origAvailable: bigint; readonly origLocked: bigint }

const MAX_BALANCE = 10n ** 30n;
const MAX_SUPPLY = 10n ** 30n;

interface MakerRow { order_id: string; user_id: string; price: string; open_qty: string; executed_qty: string; cancelled_qty: string; original_qty: string }

export class PostgresExchange {
  readonly #db: Database;
  readonly #market: Market;

  private constructor(db: Database, market: Market) {
    this.#db = db;
    this.#market = market;
  }

  /**
   * Open against the market PostgreSQL actually holds.
   *
   * The AUTHORITATIVE configuration is the persisted one, because the stored
   * prices and quantities were written under it. An earlier version validated
   * whatever market the caller supplied and never compared it, so an exchange
   * could run with baseDecimals 6 over a database written with 8 - reproduced,
   * and a placement reserved 1,000,000 quote where the database's own market
   * implies 10,000, a hundredfold error with every row looking valid.
   *
   * `expected`, if given, must match the persisted configuration in every
   * field. The derived max_notional is checked against the stored one too, so
   * a database whose stored value drifted from what createMarket derives is
   * refused rather than trusted.
   *
   * The result is immutable for the lifetime of the exchange.
   */
  public static async open(db: Database, expected?: Market): Promise<PostgresExchange> {
    const persisted = await loadMarket(db);

    // loadMarket re-derives through createMarket, so the exactness condition
    // and the bounds are already validated. What is NOT yet checked is whether
    // the stored max_notional agrees with the derived one.
    const stored = await db.query<{ max_notional: string }>(`SELECT max_notional FROM market WHERE only_row`);
    const storedNotional = stored.rows[0];
    if (storedNotional === undefined) throw new DatabaseFault("no market is configured", null);
    const storedValue = toBigInt(storedNotional.max_notional, "max_notional");
    if (storedValue !== persisted.maxNotional) {
      throw new DatabaseFault(
        `the stored max_notional (${storedValue}) disagrees with the value derived from the configuration (${persisted.maxNotional})`, null);
    }

    if (expected !== undefined) {
      const mismatches: string[] = [];
      if (expected.base !== persisted.base) mismatches.push(`base ${expected.base} != ${persisted.base}`);
      if (expected.quote !== persisted.quote) mismatches.push(`quote ${expected.quote} != ${persisted.quote}`);
      if (expected.baseDecimals !== persisted.baseDecimals) mismatches.push(`baseDecimals ${expected.baseDecimals} != ${persisted.baseDecimals}`);
      if (expected.quoteDecimals !== persisted.quoteDecimals) mismatches.push(`quoteDecimals ${expected.quoteDecimals} != ${persisted.quoteDecimals}`);
      if (expected.tickSize !== persisted.tickSize) mismatches.push(`tickSize ${expected.tickSize} != ${persisted.tickSize}`);
      if (expected.lotSize !== persisted.lotSize) mismatches.push(`lotSize ${expected.lotSize} != ${persisted.lotSize}`);
      if (expected.maxNotional !== persisted.maxNotional) mismatches.push(`maxNotional ${expected.maxNotional} != ${persisted.maxNotional}`);
      if (mismatches.length > 0) {
        throw new DatabaseFault(
          `the supplied market does not match the one this database holds, so stored prices and quantities ` +
          `would be misinterpreted: ${mismatches.join("; ")}`, null);
      }
    }
    return new PostgresExchange(db, persisted);
  }

  public get market(): Market { return this.#market; }

  // ── Inspection ──
  //
  // Single-value reads use one statement, which is coherent by itself. A
  // MULTI-query snapshot is not: under READ COMMITTED each statement takes a
  // fresh snapshot, so with concurrent writers two queries can see two
  // different committed states and comparing them as one transaction's result
  // is comparing a mixture. `snapshot()` therefore runs every query inside one
  // REPEATABLE READ read-only transaction, which fixes a single snapshot for
  // all of them without taking the gate or blocking any writer.

  public async counters(): Promise<Counters> {
    const r = await this.#db.query<{ s: string; o: string; t: string }>(
      `SELECT next_transaction_seq AS s, next_order_id AS o, next_trade_id AS t FROM counters WHERE only_row`);
    const row = r.rows[0];
    if (row === undefined) throw new DatabaseFault("counters row is missing", null);
    return {
      nextTransactionSeq: toIdentifier(row.s, "next_transaction_seq"),
      nextOrderId: toIdentifier(row.o, "next_order_id"),
      nextTradeId: toIdentifier(row.t, "next_trade_id"),
    };
  }

  public async balanceOf(userId: UserId, asset: string): Promise<BalanceView> {
    const r = await this.#db.query<{ available: string; locked: string }>(
      `SELECT available, locked FROM balance WHERE user_id = $1 AND asset = $2`,
      [fromIdentifier(userId, "userId"), asset]);
    const row = r.rows[0];
    // A missing row and a zero row are the same balance. This implementation
    // stores explicit zero rows (upsert is one code path, delete-when-zero is
    // two); the reference stores them sparsely. Both normalise to this.
    if (row === undefined) return { available: 0n, locked: 0n };
    return { available: toBigInt(row.available, "available"), locked: toBigInt(row.locked, "locked") };
  }

  public async supplyOf(asset: string): Promise<bigint> {
    const r = await this.#db.query<{ credited: string }>(`SELECT credited FROM asset_supply WHERE asset = $1`, [asset]);
    const row = r.rows[0];
    return row === undefined ? 0n : toBigInt(row.credited, "credited");
  }

  public async knownAccounts(): Promise<readonly UserId[]> {
    const r = await this.#db.query<{ user_id: string }>(`SELECT user_id FROM account ORDER BY user_id`);
    return r.rows.map((x) => toIdentifier(x.user_id, "user_id"));
  }

  public async orderOf(orderId: number): Promise<OrderRecord | undefined> {
    const r = await this.#db.query<OrderRowShape>(
      `SELECT order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status
         FROM order_ WHERE order_id = $1`, [fromIdentifier(orderId, "orderId")]);
    const row = r.rows[0];
    return row === undefined ? undefined : readOrder(row);
  }

  public async allOrders(): Promise<readonly OrderRecord[]> {
    const r = await this.#db.query<OrderRowShape>(
      `SELECT order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status
         FROM order_ ORDER BY order_id`);
    return r.rows.map(readOrder);
  }

  public async bestBid(): Promise<bigint | null> { return this.#best("buy"); }
  public async bestAsk(): Promise<bigint | null> { return this.#best("sell"); }

  async #best(side: Side): Promise<bigint | null> {
    const r = await this.#db.query<{ price: string }>(
      `SELECT price FROM order_ WHERE side = $1 AND open_qty > 0
        ORDER BY price ${side === "buy" ? "DESC" : "ASC"} LIMIT 1`, [side]);
    const row = r.rows[0];
    return row === undefined ? null : toBigInt(row.price, "price");
  }

  /** Price levels on one side, best first, order ids in time order. */
  public async bookLevels(side: Side): Promise<Array<{ price: bigint; orderIds: number[]; totalOpen: bigint }>> {
    // The output column is deliberately NOT named `price`.
    //
    // `SELECT price::text AS price ... ORDER BY price` sorts the TEXT alias,
    // not the numeric column, because an output name shadows the input one in
    // ORDER BY. That sorted bids lexicographically - "99000000" ranked above
    // "100000000" - so the best bid came last. Matching was unaffected (it
    // orders the raw column), but any client-facing book would have been wrong.
    // Found by the differential against the reference.
    const r = await this.#db.query<{ price_text: string; order_ids: string[]; total_open: string }>(
      `SELECT price::text AS price_text,
              array_agg(order_id ORDER BY order_id)::text[] AS order_ids,
              sum(open_qty)::text AS total_open
         FROM order_ WHERE side = $1 AND open_qty > 0
        GROUP BY price ORDER BY price ${side === "buy" ? "DESC" : "ASC"}`, [side]);
    return r.rows.map((row) => ({
      price: toBigInt(row.price_text, "price"),
      orderIds: row.order_ids.map((x) => toIdentifier(x, "order_id")),
      totalOpen: toBigInt(row.total_open, "total_open"),
    }));
  }

  /**
   * A coherent view of everything, for differential comparison.
   *
   * One REPEATABLE READ read-only transaction, so every query below sees the
   * same committed state even while other clients are writing.
   */
  public async snapshot(): Promise<PgSnapshot> {
    return this.#db.transaction(async (client) => {
      const counters = await client.query<{ s: string; o: string; t: string }>(
        `SELECT next_transaction_seq AS s, next_order_id AS o, next_trade_id AS t FROM counters WHERE only_row`);
      const accounts = await client.query<{ user_id: string }>(`SELECT user_id FROM account ORDER BY user_id`);
      const balances = await client.query<{ user_id: string; asset: string; available: string; locked: string }>(
        `SELECT user_id, asset, available, locked FROM balance ORDER BY user_id, asset`);
      const supply = await client.query<{ asset: string; credited: string }>(
        `SELECT asset, credited FROM asset_supply ORDER BY asset`);
      const orders = await client.query<OrderRowShape>(
        `SELECT order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status
           FROM order_ ORDER BY order_id`);
      const trades = await client.query<{ trade_id: string; transaction_seq: string; maker_order_id: string; taker_order_id: string; price: string; quantity: string; quote_amount: string; seq_in_transaction: string }>(
        `SELECT trade_id, transaction_seq, maker_order_id, taker_order_id, price, quantity, quote_amount, seq_in_transaction
           FROM trade ORDER BY trade_id`);
      const c = counters.rows[0] as NonNullable<(typeof counters.rows)[0]>;
      return {
        counters: {
          nextTransactionSeq: toIdentifier(c.s, "s"),
          nextOrderId: toIdentifier(c.o, "o"),
          nextTradeId: toIdentifier(c.t, "t"),
        },
        accounts: accounts.rows.map((x) => toIdentifier(x.user_id, "user_id")),
        balances: balances.rows.map((x) => ({
          userId: toIdentifier(x.user_id, "user_id"), asset: x.asset,
          available: toBigInt(x.available, "available"), locked: toBigInt(x.locked, "locked"),
        })),
        supply: supply.rows.map((x) => ({ asset: x.asset, credited: toBigInt(x.credited, "credited") })),
        orders: orders.rows.map(readOrder),
        trades: trades.rows.map((x) => ({
          tradeId: toIdentifier(x.trade_id, "trade_id"),
          transactionSeq: toIdentifier(x.transaction_seq, "transaction_seq"),
          makerOrderId: toIdentifier(x.maker_order_id, "maker_order_id"),
          takerOrderId: toIdentifier(x.taker_order_id, "taker_order_id"),
          price: toBigInt(x.price, "price"),
          quantity: toBigInt(x.quantity, "quantity"),
          quoteAmount: toBigInt(x.quote_amount, "quote_amount"),
          seqInTransaction: toCount(x.seq_in_transaction, "seq_in_transaction"),
        })),
      };
    }, { isolation: "repeatable read", readOnly: true });
  }

  /**
   * The Stage A invariant set, evaluated against the database.
   *
   * Runs in one REPEATABLE READ transaction for the same reason snapshot does:
   * an invariant checked across inconsistent snapshots proves nothing.
   */
  public async checkInvariants(): Promise<readonly string[]> {
    const m = this.#market;
    return this.#db.transaction(async (client) => {
      const failures: string[] = [];

      // I4/I5 — aggregate reservations, rebuilt from live orders.
      const res = await client.query<{ user_id: string; asset: string; locked: string; required: string }>(
        `WITH required AS (
           SELECT user_id,
                  CASE WHEN side = 'sell' THEN $1::text ELSE $2::text END AS asset,
                  sum(CASE WHEN side = 'sell' THEN open_qty
                           ELSE div(price * open_qty, pow(10::numeric, $3::int)) END) AS required
             FROM order_ WHERE open_qty > 0
            GROUP BY user_id, 2
         )
         SELECT COALESCE(b.user_id, r.user_id)::text AS user_id,
                COALESCE(b.asset, r.asset) AS asset,
                COALESCE(b.locked, 0)::text AS locked,
                COALESCE(r.required, 0)::text AS required
           FROM balance b FULL OUTER JOIN required r ON r.user_id = b.user_id AND r.asset = b.asset
          WHERE COALESCE(b.locked, 0) <> COALESCE(r.required, 0)`,
        [m.base, m.quote, m.baseDecimals]);
      for (const row of res.rows) {
        failures.push(`I4/I5: user ${row.user_id} has ${row.locked} ${row.asset} locked but its live orders require ${row.required}`);
      }

      // I6 — the committed book is not crossed.
      const cross = await client.query<{ bid: string | null; ask: string | null }>(
        `SELECT (SELECT max(price) FROM order_ WHERE side = 'buy'  AND open_qty > 0)::text AS bid,
                (SELECT min(price) FROM order_ WHERE side = 'sell' AND open_qty > 0)::text AS ask`);
      const cr = cross.rows[0];
      if (cr?.bid != null && cr.ask != null && toBigInt(cr.bid, "bid") >= toBigInt(cr.ask, "ask")) {
        failures.push(`I6: book is crossed: best bid ${cr.bid} >= best ask ${cr.ask}`);
      }

      // I7 — counters above every stored identifier.
      const ctr = await client.query<{ problem: string }>(
        `SELECT 'order id ' || o.order_id || ' is at or above next_order_id ' || c.next_order_id AS problem
           FROM order_ o CROSS JOIN counters c WHERE o.order_id >= c.next_order_id
          UNION ALL
         SELECT 'trade id ' || t.trade_id || ' is at or above next_trade_id ' || c.next_trade_id
           FROM trade t CROSS JOIN counters c WHERE t.trade_id >= c.next_trade_id
          UNION ALL
         SELECT 'transaction seq ' || l.transaction_seq || ' is at or above next_transaction_seq ' || c.next_transaction_seq
           FROM transaction_log l CROSS JOIN counters c WHERE l.transaction_seq >= c.next_transaction_seq`);
      for (const row of ctr.rows) failures.push(`I7: ${row.problem}`);

      // I8 — every order belongs to an existing account (the FK guarantees it,
      // so this is a check that the FK is present and trusted).
      const orphan = await client.query<{ order_id: string }>(
        `SELECT o.order_id::text FROM order_ o LEFT JOIN account a ON a.user_id = o.user_id WHERE a.user_id IS NULL`);
      for (const row of orphan.rows) failures.push(`I8: order ${row.order_id} belongs to an unknown account`);

      // I9 — lifecycle representation. The quantity identity and status
      // agreement are CHECK constraints, so a violation cannot be stored; this
      // confirms the constraints are in force rather than re-deriving them.
      const bad = await client.query<{ order_id: string }>(
        `SELECT order_id::text FROM order_
          WHERE original_qty <> executed_qty + cancelled_qty + open_qty`);
      for (const row of bad.rows) failures.push(`I9: order ${row.order_id} quantities do not close`);

      // I10 — credited supply equals everything held.
      const supply = await client.query<{ asset: string; held: string; credited: string }>(
        `SELECT s.asset,
                COALESCE((SELECT sum(available + locked) FROM balance b WHERE b.asset = s.asset), 0)::text AS held,
                s.credited::text AS credited
           FROM asset_supply s`);
      for (const row of supply.rows) {
        if (toBigInt(row.held, "held") !== toBigInt(row.credited, "credited")) {
          failures.push(`I10: ${row.asset}: accounts hold ${row.held} but ${row.credited} was credited`);
        }
      }

      return Object.freeze(failures);
    }, { isolation: "repeatable read", readOnly: true });
  }

  // ── Command entry points ──

  public async execute(raw: unknown): Promise<PgOutcome> {
    const validated = validateTradingCommand(this.#market, raw);
    if (!validated.ok) return { ok: false, kind: "rejected", code: validated.code, message: validated.message };
    return validated.value.kind === "place"
      ? this.#run((c, s, t) => this.#place(c, s, t, validated.value as PlaceLimitOrderCommand))
      : this.#run((c, s, t) => this.#cancel(c, s, t, validated.value as CancelOrderCommand));
  }

  public async executeAdmin(raw: unknown): Promise<PgOutcome> {
    const validated = validateAdminCommand(this.#market, raw);
    if (!validated.ok) return { ok: false, kind: "rejected", code: validated.code, message: validated.message };
    return this.#run((c, s, t) => this.#credit(c, s, t, validated.value));
  }

  /**
   * Round trips are counted PER COMMAND, in a counter created by #run and
   * threaded through every query.
   *
   * An instance-level counter was wrong, and the benchmark exposed it: with
   * concurrent commands interleaving, each command's before-and-after
   * difference absorbed every other command's queries, so the reported figure
   * grew with connection count - 7.4 at one connection, 80.7 at sixteen - for
   * work that is identical per command. The sequential numbers were right and
   * the concurrent ones were noise.
   */
  async #q<R extends pg.QueryResultRow>(
    client: pg.PoolClient, trips: { n: number }, text: string, values: readonly unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    trips.n++;
    return client.query<R>(text, values as unknown[]);
  }

  async #run(body: (client: pg.PoolClient, counters: Counters, trips: { n: number }) => Promise<ResolvedTransaction>): Promise<PgOutcome> {
    const trips = { n: 0 };
    const txnStart = performance.now();
    let gateWaitMs = 0;
    try {
      const transaction = await this.#db.transaction(async (client) => {
        // ── THE GATE. Its own statement, before any mutable-state read. ──
        //
        // Timed separately: this is where a concurrent client queues, and the
        // waiting is the architecture's cost. Reporting it is the point.
        const gateStart = performance.now();
        const gate = await this.#q<{ s: string; o: string; t: string }>(client, trips,
          `SELECT next_transaction_seq AS s, next_order_id AS o, next_trade_id AS t
             FROM counters WHERE only_row FOR UPDATE`);
        gateWaitMs = performance.now() - gateStart;
        const g = gate.rows[0];
        if (g === undefined) throw new DatabaseFault("counters row is missing; the database is not initialised", null);
        const counters: Counters = {
          nextTransactionSeq: toIdentifier(g.s, "next_transaction_seq"),
          nextOrderId: toIdentifier(g.o, "next_order_id"),
          nextTradeId: toIdentifier(g.t, "next_trade_id"),
        };
        return body(client, counters, trips);
      });
      // +2 for BEGIN and COMMIT, which the helper issues.
      return {
        ok: true, transaction,
        roundTrips: trips.n + 2,
        gateWaitMs,
        transactionMs: performance.now() - txnStart,
      };
    } catch (error) {
      if (error instanceof BusinessRejection) return { ok: false, kind: "rejected", code: error.code, message: error.message };
      if (error instanceof ConfirmedRollback) {
        // Nothing was written, so the engine is usable - but reporting this as
        // a business rejection would hide an implementation bug.
        return { ok: false, kind: "internal", code: "CONFIRMED_ROLLBACK", message: error.message };
      }
      if (error instanceof UnknownCommitOutcome) {
        return { ok: false, kind: "unknown", code: "UNKNOWN_COMMIT_OUTCOME", message: error.message };
      }
      if (error instanceof DatabaseFault) {
        return { ok: false, kind: "internal", code: error.sqlState ?? "DATABASE_FAULT", message: error.message };
      }
      return { ok: false, kind: "internal", code: "UNEXPECTED", message: (error as Error).message };
    }
  }

  #checkCounters(c: Counters, orderIds: number, tradeIds: number): void {
    const MAX = Number.MAX_SAFE_INTEGER;
    if (c.nextTransactionSeq >= MAX) throw new BusinessRejection("COUNTER_EXHAUSTED", `transaction sequence has reached ${MAX}`);
    if (c.nextOrderId + orderIds > MAX) throw new BusinessRejection("COUNTER_EXHAUSTED", `allocating ${orderIds} order id(s) would exceed ${MAX}`);
    if (c.nextTradeId + tradeIds > MAX) throw new BusinessRejection("COUNTER_EXHAUSTED", `allocating ${tradeIds} trade id(s) would exceed ${MAX}`);
  }

  // ── Administrative credit ──

  async #credit(client: pg.PoolClient, counters: Counters, trips: { n: number }, cmd: CreditBalanceCommand): Promise<ResolvedTransaction> {
    this.#checkCounters(counters, 0, 0);
    const seq = counters.nextTransactionSeq;

    const current = await this.#q<{ exists: boolean; available: string | null; locked: string | null; credited: string }>(client, trips,
      `SELECT (a.user_id IS NOT NULL) AS exists, b.available, b.locked, s.credited
         FROM asset_supply s
         LEFT JOIN account a ON a.user_id = $1
         LEFT JOIN balance b ON b.user_id = $1 AND b.asset = s.asset
        WHERE s.asset = $2`,
      [fromIdentifier(cmd.userId, "userId"), cmd.asset]);
    const row = current.rows[0];
    if (row === undefined) throw new BusinessRejection("UNSUPPORTED_ASSET", `${cmd.asset} is not a configured asset`);

    const available = row.available === null ? 0n : toBigInt(row.available, "available");
    const locked = row.locked === null ? 0n : toBigInt(row.locked, "locked");
    const credited = toBigInt(row.credited, "credited");
    if (available + locked + cmd.amount > MAX_BALANCE) {
      throw new BusinessRejection("BALANCE_LIMIT_EXCEEDED", `user ${cmd.userId}'s ${cmd.asset} would reach ${available + locked + cmd.amount}`);
    }
    if (credited + cmd.amount > MAX_SUPPLY) {
      throw new BusinessRejection("SUPPLY_LIMIT_EXCEEDED", `${cmd.asset} supply would reach ${credited + cmd.amount}`);
    }

    // The credit's net balance increase must equal the supply increase it is
    // authorised to mint - no more, no less. Checked through the same helper
    // as trading, with an expectation of `amount` rather than zero.
    const slots = new Map<string, Slot>([[`${cmd.userId}|${cmd.asset}`, {
      available: available + cmd.amount, locked,
      origAvailable: available, origLocked: locked,
    }]]);
    this.#assertConservative(slots, [{ userId: cmd.userId, asset: cmd.asset }],
      new Map([[cmd.asset, cmd.amount]]));
    if (available + cmd.amount + locked > MAX_BALANCE) {
      throw new DatabaseFault(`credit drives user ${cmd.userId}'s ${cmd.asset} above the balance limit`, null);
    }

    const created = row.exists === true ? [] : [cmd.userId];
    // One statement: account, log, balance, supply, counters. Each touches a
    // different table, so sibling CTEs cannot depend on one another's writes.
    await this.#q(client, trips,
      `WITH acct AS (
         INSERT INTO account (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING
       ), log AS (
         INSERT INTO transaction_log (transaction_seq, kind, user_id) VALUES ($2, 'credit', $1)
       ), bal AS (
         INSERT INTO balance (user_id, asset, available, locked) VALUES ($1, $3, $4, $5)
         ON CONFLICT (user_id, asset) DO UPDATE SET available = EXCLUDED.available, locked = EXCLUDED.locked
       ), sup AS (
         UPDATE asset_supply SET credited = $6 WHERE asset = $3
       )
       UPDATE counters SET next_transaction_seq = next_transaction_seq + 1 WHERE only_row`,
      [fromIdentifier(cmd.userId, "userId"), fromIdentifier(seq, "seq"), cmd.asset,
       fromBigInt(available + cmd.amount, "available"), fromBigInt(locked, "locked"),
       fromBigInt(credited + cmd.amount, "credited")]);

    return Object.freeze({
      kind: "credit" as const,
      transactionSeq: seq,
      expectedPredecessorSeq: seq - 1,
      userId: cmd.userId,
      acceptedOrder: null,
      orderUpdates: Object.freeze([]),
      trades: Object.freeze([]),
      // Each element frozen too, not just the arrays - the trading paths
      // freeze their nested objects and this one did not, so a caller could
      // mutate a credit's balance update but not a placement's.
      balanceUpdates: Object.freeze([Object.freeze({ userId: cmd.userId, asset: cmd.asset, availableAfter: available + cmd.amount, lockedAfter: locked })]),
      supplyUpdates: Object.freeze([Object.freeze({ asset: cmd.asset, supplyAfter: credited + cmd.amount })]),
      createdAccounts: Object.freeze(created),
      bookOperations: Object.freeze([]),
      countersAfter: Object.freeze({
        nextTransactionSeq: seq + 1, nextOrderId: counters.nextOrderId, nextTradeId: counters.nextTradeId,
      }),
      executedQty: 0n, restingQty: 0n, overReservationRefund: 0n,
    }) as ResolvedTransaction;
  }

  // ── Placement ──

  async #place(client: pg.PoolClient, counters: Counters, trips: { n: number }, cmd: PlaceLimitOrderCommand): Promise<ResolvedTransaction> {
    const { userId, side, price: limitPrice, quantity } = cmd;
    const m = this.#market;
    const spendAsset = side === "buy" ? m.quote : m.base;
    const takerOrderId = counters.nextOrderId;

    const own = await this.#q<{ exists: boolean; available: string | null; locked: string | null }>(client, trips,
      `SELECT (a.user_id IS NOT NULL) AS exists, b.available, b.locked
         FROM (SELECT 1) AS one
         LEFT JOIN account a ON a.user_id = $1
         LEFT JOIN balance b ON b.user_id = $1 AND b.asset = $2`,
      [fromIdentifier(userId, "userId"), spendAsset]);
    const o = own.rows[0];
    if (o === undefined || o.exists !== true) throw new BusinessRejection("UNKNOWN_ACCOUNT", `user ${userId} has no account`);

    const reserve = side === "buy" ? settle(m, limitPrice, quantity) : quantity;
    if (side === "buy" && reserve > m.maxNotional) {
      throw new BusinessRejection("NOTIONAL_LIMIT_EXCEEDED", `quote reserve ${reserve} exceeds ${m.maxNotional}`);
    }
    const takerSpendAvail = o.available === null ? 0n : toBigInt(o.available, "available");
    const takerSpendLocked = o.locked === null ? 0n : toBigInt(o.locked, "locked");
    if (takerSpendAvail < reserve) {
      throw new BusinessRejection("INSUFFICIENT_BALANCE", `user ${userId} needs ${reserve} ${spendAsset} available but holds ${takerSpendAvail}`);
    }

    // ── Transaction-local balance overlay, over rows read in THIS transaction.
    //
    // Each slot keeps the ORIGINAL values it was read with, so the net change
    // can be computed before the writes without re-reading anything. Dropping
    // them is what left the conservation assertion unable to do its job.
    const overlay = new Map<string, Slot>();
    const key = (u: UserId, a: string): string => `${u}|${a}`;
    overlay.set(key(userId, spendAsset), {
      available: takerSpendAvail, locked: takerSpendLocked,
      origAvailable: takerSpendAvail, origLocked: takerSpendLocked,
    });
    const touched: Array<{ userId: UserId; asset: string }> = [{ userId, asset: spendAsset }];

    const need = async (u: UserId, a: string): Promise<Slot> => {
      const k = key(u, a);
      const have = overlay.get(k);
      if (have !== undefined) return have;
      const r = await this.#q<{ available: string; locked: string }>(client, trips,
        `SELECT available, locked FROM balance WHERE user_id = $1 AND asset = $2`,
        [fromIdentifier(u, "userId"), a]);
      const row = r.rows[0];
      const available = row === undefined ? 0n : toBigInt(row.available, "available");
      const locked = row === undefined ? 0n : toBigInt(row.locked, "locked");
      const entry: Slot = { available, locked, origAvailable: available, origLocked: locked };
      overlay.set(k, entry);
      touched.push({ userId: u, asset: a });
      return entry;
    };

    // Reserve before matching.
    (overlay.get(key(userId, spendAsset)) as Slot).available -= reserve;
    (overlay.get(key(userId, spendAsset)) as Slot).locked += reserve;

    // ── Bounded, price-time-ordered, keyset-paginated maker retrieval ──
    const opposite: Side = side === "buy" ? "sell" : "buy";
    const trades: TradeRecord[] = [];
    const makerUpdates: Array<{ orderId: number; openQty: bigint; executedQty: bigint; cancelledQty: bigint; status: OrderStatus }> = [];
    let remaining = quantity;
    let quotePaid = 0n;
    let nextTradeId = counters.nextTradeId;
    let lastPrice: bigint | null = null;
    let lastOrderId: number | null = null;

    while (remaining > 0n) {
      const rows = await this.#fetchMakers(client, trips, opposite, limitPrice, lastPrice, lastOrderId);
      if (rows.length === 0) break;
      for (const row of rows) {
        if (remaining === 0n) break;
        const makerId = toIdentifier(row.order_id, "order_id");
        const makerUser = toIdentifier(row.user_id, "user_id");
        const makerPrice = toBigInt(row.price, "price");
        const makerOpen = toBigInt(row.open_qty, "open_qty");
        lastPrice = makerPrice;
        lastOrderId = makerId;

        const execQty = remaining < makerOpen ? remaining : makerOpen;
        const quoteAmount = settle(m, makerPrice, execQty);

        // Self-trading is permitted; the overlay accumulates both legs.
        if (side === "buy") {
          (await need(userId, m.quote)).locked -= quoteAmount;
          (await need(userId, m.base)).available += execQty;
          (await need(makerUser, m.base)).locked -= execQty;
          (await need(makerUser, m.quote)).available += quoteAmount;
        } else {
          (await need(userId, m.base)).locked -= execQty;
          (await need(userId, m.quote)).available += quoteAmount;
          (await need(makerUser, m.quote)).locked -= quoteAmount;
          (await need(makerUser, m.base)).available += execQty;
        }

        trades.push({
          tradeId: nextTradeId++, makerOrderId: makerId, takerOrderId: takerOrderId,
          buyerUserId: side === "buy" ? userId : makerUser,
          sellerUserId: side === "buy" ? makerUser : userId,
          buyOrderId: side === "buy" ? takerOrderId : makerId,
          sellOrderId: side === "buy" ? makerId : takerOrderId,
          price: makerPrice, quantity: execQty, quoteAmount,
        });
        const openAfter = makerOpen - execQty;
        makerUpdates.push({
          orderId: makerId, openQty: openAfter,
          executedQty: toBigInt(row.executed_qty, "executed_qty") + execQty,
          cancelledQty: toBigInt(row.cancelled_qty, "cancelled_qty"),
          status: openAfter === 0n ? "FILLED" : "PARTIALLY_FILLED",
        });
        remaining -= execQty;
        quotePaid += quoteAmount;
      }
      if (rows.length < MAKER_BATCH) break;   // the book is exhausted
    }

    const executedQty = quantity - remaining;
    this.#checkCounters(counters, 1, trades.length);

    let refund = 0n;
    if (side === "buy" && executedQty > 0n) {
      refund = settle(m, limitPrice, executedQty) - quotePaid;
      if (refund < 0n) throw new DatabaseFault(`refund ${refund} is negative: a fill executed above the taker's limit`, null);
      if (refund > 0n) {
        const b = overlay.get(key(userId, m.quote)) as Slot;
        b.locked -= refund; b.available += refund;
      }
    }

    const acceptedOrder: OrderRecord = {
      orderId: takerOrderId, userId, side, price: limitPrice,
      originalQty: quantity, openQty: remaining, executedQty, cancelledQty: 0n,
      status: remaining === 0n ? "FILLED" : executedQty > 0n ? "PARTIALLY_FILLED" : "OPEN",
    };

    // Test-only: corrupt one movement, so the assertion below can be shown to
    // fire. Never armed in production; see src/postgres/faults.ts.
    const injected = takeBalanceFault(this);
    if (injected !== null) {
      const slot = overlay.get(key(userId, injected.fault === "missing-debit" ? m.quote : m.base)) as Slot | undefined;
      if (slot !== undefined) slot.available += injected.amount;
    }

    // Zero net change per asset, computed from values already in hand. This
    // runs BEFORE any write, so a violation costs nothing but the transaction.
    this.#assertConservative(overlay, touched, new Map());
    const balanceUpdates = this.#collectBalances(overlay, touched);
    await this.#writeAll(client, trips, counters, "place", userId, acceptedOrder, makerUpdates, trades, balanceUpdates, [], 1, trades.length);

    return Object.freeze({
      kind: "place" as const,
      transactionSeq: counters.nextTransactionSeq,
      expectedPredecessorSeq: counters.nextTransactionSeq - 1,
      userId, acceptedOrder: Object.freeze(acceptedOrder),
      orderUpdates: Object.freeze(makerUpdates.map((u) => Object.freeze({
        orderId: u.orderId, executedQty: u.executedQty, openQty: u.openQty,
        cancelledQty: u.cancelledQty, status: u.status,
      }))),
      trades: Object.freeze(trades.map((t) => Object.freeze(t))),
      balanceUpdates: Object.freeze(balanceUpdates.map((b) => Object.freeze(b))),
      supplyUpdates: Object.freeze([]),
      createdAccounts: Object.freeze([]),
      bookOperations: Object.freeze([]),
      countersAfter: Object.freeze({
        nextTransactionSeq: counters.nextTransactionSeq + 1,
        nextOrderId: counters.nextOrderId + 1,
        nextTradeId,
      }),
      executedQty, restingQty: remaining, overReservationRefund: refund,
    }) as ResolvedTransaction;
  }

  /**
   * One bounded batch of makers, continuing from the keyset cursor.
   *
   * Price-time ordered. The cursor is (price, order_id), spelled out per side
   * because the bid side orders price DESC and order_id ASC, so a plain row
   * comparison does not express it. SKIP LOCKED is deliberately NOT used:
   * skipping a locked maker would hand execution to a lower-priority order.
   */
  async #fetchMakers(
    client: pg.PoolClient, trips: { n: number }, side: Side, limitPrice: bigint,
    lastPrice: bigint | null, lastOrderId: number | null,
  ): Promise<MakerRow[]> {
    const cols = `order_id, user_id, price, open_qty, executed_qty, cancelled_qty, original_qty`;
    if (side === "sell") {
      const cursor = lastPrice === null ? "" : ` AND (price > $3 OR (price = $3 AND order_id > $4))`;
      const params = lastPrice === null
        ? [fromBigInt(limitPrice, "limit"), MAKER_BATCH]
        : [fromBigInt(limitPrice, "limit"), MAKER_BATCH, fromBigInt(lastPrice, "lastPrice"), fromIdentifier(lastOrderId as number, "lastOrderId")];
      const r = await this.#q<MakerRow>(client, trips,
        `SELECT ${cols} FROM order_
          WHERE side = 'sell' AND open_qty > 0 AND price <= $1${cursor}
          ORDER BY price ASC, order_id ASC LIMIT $2`, params);
      return r.rows;
    }
    const cursor = lastPrice === null ? "" : ` AND (price < $3 OR (price = $3 AND order_id > $4))`;
    const params = lastPrice === null
      ? [fromBigInt(limitPrice, "limit"), MAKER_BATCH]
      : [fromBigInt(limitPrice, "limit"), MAKER_BATCH, fromBigInt(lastPrice, "lastPrice"), fromIdentifier(lastOrderId as number, "lastOrderId")];
    const r = await this.#q<MakerRow>(client, trips,
      `SELECT ${cols} FROM order_
        WHERE side = 'buy' AND open_qty > 0 AND price >= $1${cursor}
        ORDER BY price DESC, order_id ASC LIMIT $2`, params);
    return r.rows;
  }

  // ── Cancellation ──

  async #cancel(client: pg.PoolClient, counters: Counters, trips: { n: number }, cmd: CancelOrderCommand): Promise<ResolvedTransaction> {
    this.#checkCounters(counters, 0, 0);
    const m = this.#market;
    const r = await this.#q<{ user_id: string; side: Side; price: string; original_qty: string; open_qty: string; executed_qty: string; cancelled_qty: string; status: OrderStatus }>(client, trips,
      `SELECT user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status
         FROM order_ WHERE order_id = $1`, [fromIdentifier(cmd.orderId, "orderId")]);
    const row = r.rows[0];
    if (row === undefined) throw new BusinessRejection("UNKNOWN_ORDER", `no cancellable order ${cmd.orderId} for user ${cmd.userId}`);
    const owner = toIdentifier(row.user_id, "user_id");
    if (owner !== cmd.userId) throw new BusinessRejection("NOT_ORDER_OWNER", `no cancellable order ${cmd.orderId} for user ${cmd.userId}`);
    const openQty = toBigInt(row.open_qty, "open_qty");
    if (openQty === 0n) throw new BusinessRejection("ORDER_NOT_CANCELLABLE", `order ${cmd.orderId} is ${row.status} and has nothing open to cancel`);

    const asset = row.side === "buy" ? m.quote : m.base;
    const held = row.side === "buy" ? settle(m, toBigInt(row.price, "price"), openQty) : openQty;
    const b = await this.#q<{ available: string; locked: string }>(client, trips,
      `SELECT available, locked FROM balance WHERE user_id = $1 AND asset = $2`,
      [fromIdentifier(cmd.userId, "userId"), asset]);
    const bal = b.rows[0];
    if (bal === undefined) throw new DatabaseFault(`user ${cmd.userId} has a live ${row.side} order but no ${asset} balance row`, null);

    const balanceUpdates = [{
      userId: cmd.userId, asset,
      availableAfter: toBigInt(bal.available, "available") + held,
      lockedAfter: toBigInt(bal.locked, "locked") - held,
    }];
    if (balanceUpdates[0]!.lockedAfter < 0n) {
      throw new DatabaseFault(`releasing ${held} ${asset} would drive user ${cmd.userId}'s locked balance negative`, null);
    }

    // A cancellation moves value from locked to available WITHIN one account,
    // so its net is zero like any trading transaction.
    const slots = new Map<string, Slot>([[`${cmd.userId}|${asset}`, {
      available: balanceUpdates[0]!.availableAfter, locked: balanceUpdates[0]!.lockedAfter,
      origAvailable: toBigInt(bal.available, "available"), origLocked: toBigInt(bal.locked, "locked"),
    }]]);
    this.#assertConservative(slots, [{ userId: cmd.userId, asset }], new Map());

    const update = {
      orderId: cmd.orderId, openQty: 0n,
      executedQty: toBigInt(row.executed_qty, "executed_qty"),
      cancelledQty: toBigInt(row.cancelled_qty, "cancelled_qty") + openQty,
      status: "CANCELLED" as const,
    };
    await this.#writeAll(client, trips, counters, "cancel", cmd.userId, null, [update], [], balanceUpdates, [], 0, 0);

    return Object.freeze({
      kind: "cancel" as const,
      transactionSeq: counters.nextTransactionSeq,
      expectedPredecessorSeq: counters.nextTransactionSeq - 1,
      userId: cmd.userId, acceptedOrder: null,
      orderUpdates: Object.freeze([Object.freeze({
        orderId: update.orderId, executedQty: update.executedQty, openQty: 0n,
        cancelledQty: update.cancelledQty, status: update.status,
      })]),
      trades: Object.freeze([]),
      balanceUpdates: Object.freeze(balanceUpdates.map((x) => Object.freeze(x))),
      supplyUpdates: Object.freeze([]),
      createdAccounts: Object.freeze([]),
      bookOperations: Object.freeze([]),
      countersAfter: Object.freeze({
        nextTransactionSeq: counters.nextTransactionSeq + 1,
        nextOrderId: counters.nextOrderId, nextTradeId: counters.nextTradeId,
      }),
      executedQty: 0n, restingQty: 0n, overReservationRefund: 0n,
    }) as ResolvedTransaction;
  }

  // ── Shared helpers ──

  /** Final values, with the bounds checked BEFORE any write is issued. */
  #collectBalances(
    overlay: Map<string, Slot>,
    touched: ReadonlyArray<{ userId: UserId; asset: string }>,
  ): Array<{ userId: UserId; asset: string; availableAfter: bigint; lockedAfter: bigint }> {
    const out: Array<{ userId: UserId; asset: string; availableAfter: bigint; lockedAfter: bigint }> = [];
    for (const { userId, asset } of touched) {
      const v = overlay.get(`${userId}|${asset}`) as Slot;
      if (v.available < 0n || v.locked < 0n) {
        throw new DatabaseFault(`plan drives user ${userId}'s ${asset} negative (${v.available}/${v.locked})`, null);
      }
      if (v.available + v.locked > MAX_BALANCE) {
        throw new DatabaseFault(`plan drives user ${userId}'s ${asset} to ${v.available + v.locked}, above the balance limit`, null);
      }
      out.push({ userId, asset, availableAfter: v.available, lockedAfter: v.locked });
    }
    return out;
  }

  /**
   * Per-asset net change, computed from the values this transaction already
   * read. A violation is a FAULT, never a business rejection: the caller
   * cannot cause it, and it means this code's own arithmetic is wrong.
   *
   * For a trading transaction the expected net is zero for every asset - value
   * moves, it is never created. For an administrative credit the expected net
   * equals the authorised supply increase, which is why `expectedNet` is a
   * parameter rather than a hardcoded zero.
   *
   * No extra query is issued: every original value is already in the overlay.
   */
  #assertConservative(
    overlay: Map<string, Slot>,
    touched: ReadonlyArray<{ userId: UserId; asset: string }>,
    expectedNet: ReadonlyMap<string, bigint>,
  ): void {
    const net = new Map<string, bigint>();
    for (const { userId, asset } of touched) {
      const slot = overlay.get(`${userId}|${asset}`) as Slot;
      const delta = (slot.available + slot.locked) - (slot.origAvailable + slot.origLocked);
      net.set(asset, (net.get(asset) ?? 0n) + delta);
    }
    for (const [asset, delta] of net) {
      const want = expectedNet.get(asset) ?? 0n;
      if (delta !== want) {
        throw new DatabaseFault(
          `conservation violated: this transaction changes total ${asset} held by ${delta}, expected ${want}`, null);
      }
    }
    // An asset the transaction was supposed to mint but never touched.
    for (const [asset, want] of expectedNet) {
      if (want !== 0n && !net.has(asset)) {
        throw new DatabaseFault(`conservation violated: ${asset} should have increased by ${want} but no balance was touched`, null);
      }
    }
  }

  /**
   * Every write for one command, in ONE statement.
   *
   * Verified to work: a data-modifying CTE can insert the taker order and the
   * trades that reference it, because foreign keys are checked after the
   * statement completes. Sibling CTEs share one snapshot, so none of them may
   * depend on another's writes - here they touch different tables, or
   * different rows of order_ (makers update, taker inserts), so none does.
   */
  async #writeAll(
    client: pg.PoolClient, trips: { n: number }, counters: Counters,
    kind: "place" | "cancel", userId: UserId,
    acceptedOrder: OrderRecord | null,
    makerUpdates: ReadonlyArray<{ orderId: number; openQty: bigint; executedQty: bigint; cancelledQty: bigint; status: OrderStatus }>,
    trades: readonly TradeRecord[],
    balances: ReadonlyArray<{ userId: UserId; asset: string; availableAfter: bigint; lockedAfter: bigint }>,
    _supply: readonly never[],
    orderIdsUsed: number, tradeIdsUsed: number,
  ): Promise<void> {
    const seq = counters.nextTransactionSeq;
    const params: unknown[] = [
      fromIdentifier(seq, "seq"), kind, fromIdentifier(userId, "userId"),
      balances.map((b) => fromIdentifier(b.userId, "userId")),
      balances.map((b) => b.asset),
      balances.map((b) => fromBigInt(b.availableAfter, "available")),
      balances.map((b) => fromBigInt(b.lockedAfter, "locked")),
      makerUpdates.map((u) => fromIdentifier(u.orderId, "orderId")),
      makerUpdates.map((u) => fromBigInt(u.openQty, "openQty")),
      makerUpdates.map((u) => fromBigInt(u.executedQty, "executedQty")),
      makerUpdates.map((u) => fromBigInt(u.cancelledQty, "cancelledQty")),
      makerUpdates.map((u) => u.status),
      trades.map((t) => fromIdentifier(t.tradeId, "tradeId")),
      trades.map((t) => fromIdentifier(t.makerOrderId, "makerOrderId")),
      trades.map((t) => fromIdentifier(t.buyerUserId, "buyerUserId")),
      trades.map((t) => fromIdentifier(t.sellerUserId, "sellerUserId")),
      trades.map((t) => fromIdentifier(t.buyOrderId, "buyOrderId")),
      trades.map((t) => fromIdentifier(t.sellOrderId, "sellOrderId")),
      trades.map((t) => fromBigInt(t.price, "price")),
      trades.map((t) => fromBigInt(t.quantity, "quantity")),
      trades.map((t) => fromBigInt(t.quoteAmount, "quoteAmount")),
      trades.map((_t, i) => i),
      acceptedOrder === null ? null : fromIdentifier(acceptedOrder.orderId, "orderId"),
      acceptedOrder === null ? null : acceptedOrder.side,
      acceptedOrder === null ? null : fromBigInt(acceptedOrder.price, "price"),
      acceptedOrder === null ? null : fromBigInt(acceptedOrder.originalQty, "originalQty"),
      acceptedOrder === null ? null : fromBigInt(acceptedOrder.openQty, "openQty"),
      acceptedOrder === null ? null : fromBigInt(acceptedOrder.executedQty, "executedQty"),
      acceptedOrder === null ? null : acceptedOrder.status,
      orderIdsUsed, tradeIdsUsed,
    ];
    await this.#q(client, trips,
      `WITH log AS (
         INSERT INTO transaction_log (transaction_seq, kind, user_id) VALUES ($1, $2::transaction_kind, $3)
       ), bal AS (
         INSERT INTO balance (user_id, asset, available, locked)
         SELECT * FROM unnest($4::bigint[], $5::text[], $6::numeric[], $7::numeric[])
         ON CONFLICT (user_id, asset) DO UPDATE
           SET available = EXCLUDED.available, locked = EXCLUDED.locked
       ), mk AS (
         UPDATE order_ AS o
            SET open_qty = u.open_qty, executed_qty = u.executed_qty,
                cancelled_qty = u.cancelled_qty, status = u.status
           FROM unnest($8::bigint[], $9::numeric[], $10::numeric[], $11::numeric[], $12::order_status[])
                AS u(order_id, open_qty, executed_qty, cancelled_qty, status)
          WHERE o.order_id = u.order_id
       ), tk AS (
         -- Every parameter in a SELECT list needs an explicit type: PostgreSQL
         -- cannot infer one from position here, and reports 42P08 if asked to.
         INSERT INTO order_ (order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status, created_seq)
         SELECT $23::bigint, $3::bigint, $24::order_side, $25::numeric, $26::numeric,
                $27::numeric, $28::numeric, 0::numeric, $29::order_status, $1::bigint
          WHERE $23::bigint IS NOT NULL
       ), tr AS (
         INSERT INTO trade (trade_id, transaction_seq, maker_order_id, taker_order_id,
                            buyer_user_id, seller_user_id, buy_order_id, sell_order_id,
                            price, quantity, quote_amount, seq_in_transaction)
         SELECT t.tid, $1::bigint, t.mk, $23::bigint, t.buyer, t.seller, t.bo, t.so, t.price, t.qty, t.amount, t.i
           FROM unnest($13::bigint[], $14::bigint[], $15::bigint[], $16::bigint[],
                       $17::bigint[], $18::bigint[], $19::numeric[], $20::numeric[],
                       $21::numeric[], $22::int[])
                AS t(tid, mk, buyer, seller, bo, so, price, qty, amount, i)
       )
       UPDATE counters
          SET next_transaction_seq = next_transaction_seq + 1,
              next_order_id = next_order_id + $30,
              next_trade_id = next_trade_id + $31
        WHERE only_row`, params);

    // Test-only: a fault here lands after every write statement and before
    // COMMIT, which is exactly where rollback has the most to undo.
    checkWriteFault(this);
  }
}
