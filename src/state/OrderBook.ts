/**
 * The order book: an index over orders that can still execute.
 *
 * ── What this is NOT ───────────────────────────────────────────
 *
 * OrderBook is not an owner of order state. `OrderStore` holds the single
 * canonical record for every order, including its lifecycle quantities. The
 * book holds order IDs, a cache of each order's IMMUTABLE identity fields
 * (side and price, which nothing can ever change), and one derived figure per
 * price level: `totalOpen`.
 *
 * `totalOpen` is the only cached quantity in the system, and invariant B6
 * checks it against the sum of the canonical open quantities, so it cannot
 * drift unnoticed.
 *
 * ── Structure ──────────────────────────────────────────────────
 *
 *   bidPrices  sorted DESCENDING  ─┐  prices[0] is the best price on both
 *   askPrices  sorted ASCENDING   ─┘  sides, so nothing branches on side
 *
 *   bidLevels / askLevels   Map<price, Level>
 *   Level                   { head, tail, count, totalOpen }  FIFO linked list
 *   nodes                   Map<orderId, Node>                O(1) cancel
 *
 * ── Staging against PROJECTED records ──────────────────────────
 *
 * The commit order for a transaction is Accounts, then OrderStore, then
 * OrderBook. Two consequences shape this file:
 *
 *   1. A newly accepted order does NOT exist in OrderStore while the book is
 *      being staged. So `stage` takes the resolved post-transaction records -
 *      OrderStore's `recordsAfter` - and validates against those.
 *
 *   2. By the time the book COMMITS, OrderStore has already committed, so
 *      reading the previous open quantity then would give the new value. All
 *      previous quantities are therefore captured during staging and carried
 *      in the token.
 *
 * ── The cross-component token contract ─────────────────────────
 *
 * A book token is instance-bound, single-use, and bound to the book's own
 * revision. That alone proved insufficient: it allowed the book to commit
 * BEFORE its OrderStore batch, or AFTER a different batch, or after an extra
 * store mutation - each of which leaves the two components describing
 * different worlds.
 *
 * So `stage` takes the OrderStore staging TOKEN and reads the projected
 * records from it, via OrderStore.recordsFor. An earlier version took the
 * whole `StoreAccepted` wrapper, which review 10 showed was not enough: a
 * caller could build a wrapper holding token A beside records B. With the
 * token as the only argument there is nothing left to mismatch.
 *
 * At commit the book requires:
 *
 *   1. its own revision is unchanged              (no other book commit)
 *   2. the store committed THAT EXACT batch       (not merely some batch)
 *   3. the store's revision advanced by exactly 1 (no extra mutation)
 *
 * Taking the whole result also makes it impossible to pair one batch's
 * records with another batch's token: there is only one argument.
 *
 * Component tokens still give NO whole-engine atomicity and no rollback. They
 * detect a broken sequence; they cannot undo one. That is the Engine's job:
 * stage every component before mutating any, allow nothing to intervene,
 * apply synchronously, and fail-stop if an unexpected error occurs once
 * application has begun.
 *
 * ── Actual complexity ─────────────────────────────────────────
 *
 * P is distinct price levels on a side, K the affected orders in a batch,
 * N the resting orders, H the total orders OrderStore has ever held.
 *
 *   bestBid / bestAsk               O(1)        array index
 *   walk(), per yield               O(1)        no allocation beyond the pair
 *   insert into an EXISTING level   O(1)        map lookup, then list append
 *   insert creating a NEW level     O(log P + P) binary search, then a splice
 *   reduce                          O(1)        cached total only
 *   remove, level survives          O(1)        unlink
 *   remove, level empties           O(log P + P) plus a splice out of the array
 *   stage() validation              O(K)        indexed both ways
 *   snapshot(side)                  O(N on that side), and it COPIES
 *   checkInvariants, structural     O(N)
 *   checkInvariants, cross-component O(N + H)   it walks OrderStore's active
 *                                               ids, which is historical state
 *
 * The splice terms are real: a batch creating or emptying many distinct
 * levels is O(K * P), not O(K). That is accepted for now because P is small
 * for one pair, and because the structure is not to be replaced before it has
 * been measured.
 *
 * See docs/STAGE_A_LLD.md sections C and F.
 */

import type { Market, Side } from "../domain/units.js";
import type { OrderId, OrderRecord, OrderStore, StagedOrders } from "./OrderStore.js";

// ---------------------------------------------------------------------------
// Operations
//
// Deliberately non-overlapping, and each names exactly one transition:
//
//   insert   a newly active order with positive final open quantity
//   reduce   a resting order whose open quantity falls but stays positive
//   remove   a resting order whose open quantity reaches zero
//   (none)   a newly accepted order that filled completely on arrival
// ---------------------------------------------------------------------------

export interface BookInsert {
  readonly kind: "insert";
  readonly orderId: OrderId;
  readonly side: Side;
  readonly price: bigint;
  /** Must equal the projected record's open quantity, and be > 0. */
  readonly openQty: bigint;
}

export interface BookReduce {
  readonly kind: "reduce";
  readonly orderId: OrderId;
  /** Must equal the projected open quantity, be > 0, and be strictly lower. */
  readonly openQtyAfter: bigint;
}

export interface BookRemove {
  readonly kind: "remove";
  readonly orderId: OrderId;
}

export type BookOperation = BookInsert | BookReduce | BookRemove;

export type BookRejectionCode =
  | "EMPTY_TRANSACTION"
  | "INVALID_STORE_BATCH"
  | "FOREIGN_STORE_BATCH"
  | "STORE_BATCH_ALREADY_COMMITTED"
  | "UNKNOWN_OPERATION_KIND"
  | "DUPLICATE_OPERATION"
  | "DUPLICATE_PROJECTED_RECORD"
  | "NO_PROJECTED_RECORD"
  | "ALREADY_RESTING"
  | "NOT_RESTING"
  | "SIDE_MISMATCH"
  | "PRICE_MISMATCH"
  | "QUANTITY_MISMATCH"
  | "QUANTITY_NOT_POSITIVE"
  | "QUANTITY_NOT_ZERO"
  | "QUANTITY_DID_NOT_DECREASE"
  | "TERMINAL_ORDER"
  | "FIFO_VIOLATION"
  | "MISSING_BOOK_OPERATION"
  | "UNEXPECTED_BOOK_OPERATION"
  | "REVISION_EXHAUSTED";

export interface BookRejected {
  readonly ok: false;
  readonly code: BookRejectionCode;
  readonly message: string;
}

export interface BookAccepted {
  readonly ok: true;
  readonly staged: StagedBook;
}

export type BookStageResult = BookAccepted | BookRejected;

export class StaleStagedBookError extends Error {
  constructor(message: string) { super(message); this.name = "StaleStagedBookError"; }
}

export class OrderBookError extends Error {
  constructor(message: string) { super(message); this.name = "OrderBookError"; }
}

/** Opaque, single-use, instance-bound. Runtime only; never part of a plan. */
export class StagedBook {
  /**
   * A private field, present only to make this type NOMINAL.
   *
   * Without it the class is structurally empty, so TypeScript accepts any
   * object where a token is expected - including a wrapper that merely
   * contains one. Review 10's mismatched-wrapper defect typechecked
   * cleanly for exactly this reason. The runtime WeakMap lookup always
   * caught it; now the compiler does too.
   */
  readonly #brand = true;
  public constructor() { Object.freeze(this); }
  /** Never called. Exists so #brand is not reported as unused. */
  public toString(): string { return this.#brand ? "StagedBook" : "StagedBook"; }
}

/** A resolved operation, with the previous quantity captured at stage time. */
interface ResolvedOp {
  readonly kind: "insert" | "reduce" | "remove";
  readonly orderId: OrderId;
  readonly side: Side;
  readonly price: bigint;
  /** Open quantity before this transaction. 0 for an insert. */
  readonly openBefore: bigint;
  /** Open quantity after. 0 for a remove. */
  readonly openAfter: bigint;
}

interface StagedInternals {
  readonly owner: OrderBook;
  readonly revision: number;
  readonly ops: readonly ResolvedOp[];
  /** The exact OrderStore batch this staging was validated against. */
  readonly storeBatch: StagedOrders;
  /** OrderStore's revision when this was staged; it must advance by exactly 1. */
  readonly storeRevision: number;
  consumed: boolean;
}

const stagedInternals = new WeakMap<StagedBook, StagedInternals>();

// ---------------------------------------------------------------------------
// Internal structure
// ---------------------------------------------------------------------------

interface BookNode {
  readonly orderId: OrderId;
  /** Cached IMMUTABLE identity. Cannot drift, because nothing can change it. */
  readonly side: Side;
  readonly price: bigint;
  prev: BookNode | null;
  next: BookNode | null;
}

interface PriceLevel {
  readonly price: bigint;
  head: BookNode | null;
  tail: BookNode | null;
  count: number;
  /** The only cached quantity. Verified against OrderStore by invariant B6. */
  totalOpen: bigint;
}

/** One entry of a level, as handed to callers. Plain immutable data. */
export interface LevelView {
  readonly price: bigint;
  readonly orderIds: readonly OrderId[];
  readonly totalOpen: bigint;
}

export interface OrderBookLimits {
  readonly maxRevision: number;
}

export const DEFAULT_ORDER_BOOK_LIMITS: OrderBookLimits = Object.freeze({
  maxRevision: Number.MAX_SAFE_INTEGER,
});

export class OrderBook {
  readonly #market: Market;
  readonly #store: OrderStore;
  readonly #limits: OrderBookLimits;

  /** Descending: index 0 is the highest bid. */
  readonly #bidPrices: bigint[] = [];
  /** Ascending: index 0 is the lowest ask. */
  readonly #askPrices: bigint[] = [];
  readonly #bidLevels = new Map<bigint, PriceLevel>();
  readonly #askLevels = new Map<bigint, PriceLevel>();
  readonly #nodes = new Map<OrderId, BookNode>();

  #revision = 0;

  public constructor(market: Market, store: OrderStore, limits: OrderBookLimits = DEFAULT_ORDER_BOOK_LIMITS) {
    this.#market = market;
    this.#store = store;
    if (typeof limits !== "object" || limits === null) throw new OrderBookError("limits must be an object");
    const mr = (limits as unknown as Record<string, unknown>)["maxRevision"];
    if (typeof mr !== "number" || !Number.isInteger(mr) || mr < 1 || mr > Number.MAX_SAFE_INTEGER) {
      throw new OrderBookError(`limits.maxRevision must be an integer in 1..2^53-1, got ${String(mr)}`);
    }
    this.#limits = Object.freeze({ maxRevision: mr });
  }

  // ── Side helpers ─────────────────────────────────────────────

  #pricesFor(side: Side): bigint[] { return side === "buy" ? this.#bidPrices : this.#askPrices; }
  #levelsFor(side: Side): Map<bigint, PriceLevel> { return side === "buy" ? this.#bidLevels : this.#askLevels; }

  /**
   * Index of `price` in the side's sorted array, or where it would be
   * inserted. Bids sort descending and asks ascending, so index 0 is the best
   * price on both sides and no caller has to branch on side.
   */
  #findIndex(side: Side, price: bigint): { index: number; found: boolean } {
    const arr = this.#pricesFor(side);
    const better = side === "buy"
      ? (a: bigint, b: bigint): boolean => a > b      // higher bid is better
      : (a: bigint, b: bigint): boolean => a < b;     // lower ask is better
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const at = arr[mid] as bigint;
      if (at === price) return { index: mid, found: true };
      if (better(at, price)) lo = mid + 1; else hi = mid;
    }
    return { index: lo, found: false };
  }

  // ── Inspection (immutable snapshots) ─────────────────────────

  public get limits(): OrderBookLimits { return this.#limits; }
  public get size(): number { return this.#nodes.size; }
  public get revision(): number { return this.#revision; }

  public bestBid(): bigint | null { return this.#bidPrices[0] ?? null; }
  public bestAsk(): bigint | null { return this.#askPrices[0] ?? null; }

  public isResting(orderId: OrderId): boolean { return this.#nodes.has(orderId); }

  public restingOrderIds(): readonly OrderId[] {
    return Object.freeze([...this.#nodes.keys()].sort((a, b) => a - b));
  }

  /** Prices on one side, best first. A copy. */
  public pricesOf(side: Side): readonly bigint[] {
    return Object.freeze([...this.#pricesFor(side)]);
  }

  /**
   * A full snapshot of one side, best price first, with each level's FIFO
   * order ids materialised.
   *
   * This COPIES. It is for tests, diagnostics and future read APIs. The
   * matching path must use `walk()` instead - see below.
   */
  public snapshot(side: Side): readonly LevelView[] {
    const out: LevelView[] = [];
    for (const price of this.#pricesFor(side)) {
      const level = this.#levelsFor(side).get(price);
      if (level === undefined) continue;
      const ids: OrderId[] = [];
      let n = level.head, guard = 0;
      while (n !== null && guard++ <= level.count) { ids.push(n.orderId); n = n.next; }
      out.push(Object.freeze({ price, orderIds: Object.freeze(ids), totalOpen: level.totalOpen }));
    }
    return Object.freeze(out);
  }

  public levelTotalOpen(side: Side, price: bigint): bigint | null {
    return this.#levelsFor(side).get(price)?.totalOpen ?? null;
  }

  /**
   * Lazy traversal in strict price-then-FIFO order, one order id at a time.
   *
   * This is what the future Planner's matching cursor uses. `snapshot()`
   * would materialise every id at every level before a single fill happened -
   * a one-lot order crossing a level holding ten thousand resting orders
   * would copy ten thousand ids it never looks at. This yields them.
   *
   * Nothing mutable is exposed: each yield is a frozen pair of primitives.
   *
   * ITERATOR VALIDITY. Stage A is synchronous and single-writer, so no
   * mutation can occur while a generator is suspended - the planner reads,
   * finishes, and only then does the engine commit. Mutating the book during
   * an active traversal is outside the contract and is not done anywhere.
   */
  public *walk(side: Side): Generator<{ readonly price: bigint; readonly orderId: OrderId }> {
    const prices = this.#pricesFor(side);
    const levels = this.#levelsFor(side);
    for (let i = 0; i < prices.length; i++) {
      const price = prices[i] as bigint;
      const level = levels.get(price);
      if (level === undefined) continue;
      let n = level.head;
      let guard = 0;
      while (n !== null) {
        if (guard++ > level.count) throw new OrderBookError(`malformed level at ${price}: traversal exceeded count`);
        yield Object.freeze({ price, orderId: n.orderId });
        n = n.next;
      }
    }
  }

  // ── Staging ──────────────────────────────────────────────────

  /**
   * Validate book operations against the resolved post-transaction records.
   *
   * @param ops       what the caller intends to do to the book
   * @param projected OrderStore's `recordsAfter` for this transaction
   *
   * Both directions are checked: every operation must be justified by a
   * projected record, and every projected record must be accompanied by the
   * operation it requires. An omitted update and an invented one are both
   * rejected.
   *
   * Validation is O(K) in the affected orders: both directions are indexed
   * by order id, so nothing is searched repeatedly. Note that this covers
   * VALIDATION only - applying the batch at commit time can additionally cost
   * a sorted-array splice per distinct level created or emptied.
   *
   * The full membership cross-check against OrderStore lives in
   * `checkInvariants`, which is deliberately not on this path.
   */
  public stage(ops: readonly BookOperation[], storeBatch: StagedOrders): BookStageResult {
    const reject = (code: BookRejectionCode, message: string): BookRejected => ({ ok: false, code, message });

    if (this.#revision >= this.#limits.maxRevision) {
      return reject("REVISION_EXHAUSTED", `revision counter has reached its bound of ${this.#limits.maxRevision}`);
    }
    if (typeof storeBatch !== "object" || storeBatch === null) {
      return reject("INVALID_STORE_BATCH", "stage requires an OrderStore staging token");
    }
    if (!this.#store.ownsBatch(storeBatch)) {
      return reject("FOREIGN_STORE_BATCH", "the staged batch belongs to a different OrderStore instance");
    }
    if (this.#store.hasCommitted(storeBatch)) {
      return reject("STORE_BATCH_ALREADY_COMMITTED", "the OrderStore batch has already been committed; stage the book first");
    }

    // The records come from the TOKEN, never from the caller.
    //
    // They used to arrive as a second argument, and review 10 found the hole:
    // a caller could pass batch A's token with batch B's records and the book
    // had no way to notice. Now there is no second argument to disagree with
    // the first, so the mismatch cannot be expressed at all.
    const projected = this.#store.recordsFor(storeBatch);
    if (projected === undefined) {
      return reject("INVALID_STORE_BATCH", "the staging token has been consumed, or belongs to another OrderStore");
    }
    const byId = new Map<OrderId, OrderRecord>();
    for (const r of projected) {
      if (byId.has(r.orderId)) return reject("DUPLICATE_PROJECTED_RECORD", `order ${r.orderId} appears twice in the projected records`);
      byId.set(r.orderId, r);
    }

    const seen = new Set<OrderId>();
    const resolved: ResolvedOp[] = [];
    // Indexed, not searched. The previous version called resolved.find() once
    // per projected record, which is O(K^2) for a K-order batch.
    const resolvedById = new Map<OrderId, ResolvedOp>();
    /** Highest id inserted at each (side, price) within this batch, for FIFO. */
    const batchTail = new Map<string, OrderId>();

    for (const op of ops) {
      if (seen.has(op.orderId)) return reject("DUPLICATE_OPERATION", `order ${op.orderId} has two book operations`);
      seen.add(op.orderId);

      const rec = byId.get(op.orderId);
      if (rec === undefined) {
        return reject("NO_PROJECTED_RECORD", `book operation for order ${op.orderId} has no projected record`);
      }

      switch (op.kind) {
        case "insert": {
          if (this.#nodes.has(op.orderId)) return reject("ALREADY_RESTING", `order ${op.orderId} is already in the book`);
          if (rec.status === "FILLED" || rec.status === "CANCELLED") {
            return reject("TERMINAL_ORDER", `order ${op.orderId} is ${rec.status} and cannot rest`);
          }
          if (op.side !== rec.side) return reject("SIDE_MISMATCH", `order ${op.orderId}: operation says ${String(op.side)}, record says ${rec.side}`);
          if (op.price !== rec.price) return reject("PRICE_MISMATCH", `order ${op.orderId}: operation says ${String(op.price)}, record says ${rec.price}`);
          if (op.openQty <= 0n) return reject("QUANTITY_NOT_POSITIVE", `order ${op.orderId}: an inserted order must have positive open quantity`);
          if (op.openQty !== rec.openQty) return reject("QUANTITY_MISMATCH", `order ${op.orderId}: operation says ${op.openQty}, record says ${rec.openQty}`);

          // FIFO: ids are allocated monotonically, so an insert may never land
          // behind a newer order at the same price. Rejected, never silently
          // reordered.
          const levelKey = `${rec.side}:${rec.price.toString()}`;
          const existingTail = this.#levelsFor(rec.side).get(rec.price)?.tail?.orderId;
          const inBatch = batchTail.get(levelKey);
          const predecessor = inBatch !== undefined ? inBatch : existingTail;
          if (predecessor !== undefined && op.orderId <= predecessor) {
            return reject("FIFO_VIOLATION",
              `order ${op.orderId} cannot be appended at ${rec.price} behind order ${predecessor}, which is newer or the same`);
          }
          batchTail.set(levelKey, op.orderId);

          resolved.push({ kind: "insert", orderId: op.orderId, side: rec.side, price: rec.price, openBefore: 0n, openAfter: op.openQty });

          resolvedById.set(op.orderId, resolved[resolved.length - 1] as ResolvedOp);
          break;
        }

        case "reduce": {
          const node = this.#nodes.get(op.orderId);
          if (node === undefined) return reject("NOT_RESTING", `order ${op.orderId} is not in the book`);
          if (node.side !== rec.side) return reject("SIDE_MISMATCH", `order ${op.orderId}: book says ${node.side}, record says ${rec.side}`);
          if (node.price !== rec.price) return reject("PRICE_MISMATCH", `order ${op.orderId}: book says ${node.price}, record says ${rec.price}`);
          if (rec.status === "FILLED" || rec.status === "CANCELLED") {
            return reject("TERMINAL_ORDER", `order ${op.orderId} is ${rec.status}; it must be removed, not reduced`);
          }
          if (op.openQtyAfter <= 0n) return reject("QUANTITY_NOT_POSITIVE", `order ${op.orderId}: a reduction must leave a positive quantity`);
          if (op.openQtyAfter !== rec.openQty) return reject("QUANTITY_MISMATCH", `order ${op.orderId}: operation says ${op.openQtyAfter}, record says ${rec.openQty}`);

          // Captured NOW, during staging, because by commit time OrderStore
          // will already hold the new value.
          const before = this.#store.openQtyOf(op.orderId);
          if (op.openQtyAfter >= before) {
            return reject("QUANTITY_DID_NOT_DECREASE", `order ${op.orderId}: open quantity would go from ${before} to ${op.openQtyAfter}`);
          }
          resolved.push({ kind: "reduce", orderId: op.orderId, side: node.side, price: node.price, openBefore: before, openAfter: op.openQtyAfter });
          resolvedById.set(op.orderId, resolved[resolved.length - 1] as ResolvedOp);
          break;
        }

        case "remove": {
          const node = this.#nodes.get(op.orderId);
          if (node === undefined) return reject("NOT_RESTING", `order ${op.orderId} is not in the book`);
          if (node.side !== rec.side) return reject("SIDE_MISMATCH", `order ${op.orderId}: book says ${node.side}, record says ${rec.side}`);
          if (node.price !== rec.price) return reject("PRICE_MISMATCH", `order ${op.orderId}: book says ${node.price}, record says ${rec.price}`);
          if (rec.openQty !== 0n) return reject("QUANTITY_NOT_ZERO", `order ${op.orderId}: a removed order must have zero open quantity, record says ${rec.openQty}`);

          const before = this.#store.openQtyOf(op.orderId);
          resolved.push({ kind: "remove", orderId: op.orderId, side: node.side, price: node.price, openBefore: before, openAfter: 0n });
          resolvedById.set(op.orderId, resolved[resolved.length - 1] as ResolvedOp);
          break;
        }

        default:
          return reject("UNKNOWN_OPERATION_KIND", `unknown book operation kind ${String((op as { kind: unknown }).kind)}`);
      }
    }

    // ── The other direction: every record must have the op it requires ──
    for (const rec of byId.values()) {
      const wasResting = this.#nodes.has(rec.orderId);
      const required: ResolvedOp["kind"] | null =
        !wasResting && rec.openQty > 0n ? "insert"
        : !wasResting ? null                       // filled on arrival; never rests
        : rec.openQty > 0n ? "reduce"
        : "remove";

      const provided = resolvedById.get(rec.orderId);
      if (required === null) {
        if (provided !== undefined) {
          return reject("UNEXPECTED_BOOK_OPERATION",
            `order ${rec.orderId} filled completely on arrival and must not touch the book, but a ${provided.kind} was supplied`);
        }
      } else if (provided === undefined) {
        return reject("MISSING_BOOK_OPERATION", `order ${rec.orderId} requires a ${required} but none was supplied`);
      } else if (provided.kind !== required) {
        return reject("UNEXPECTED_BOOK_OPERATION",
          `order ${rec.orderId} requires a ${required} but a ${provided.kind} was supplied`);
      }
    }

    if (resolved.length === 0 && projected.length === 0) {
      return reject("EMPTY_TRANSACTION", "a book transaction must contain at least one operation or projected record");
    }

    const token = new StagedBook();
    stagedInternals.set(token, {
      owner: this, revision: this.#revision, ops: Object.freeze(resolved),
      storeBatch, storeRevision: this.#store.revision, consumed: false,
    });
    return { ok: true, staged: token };
  }

  // ── Commit ───────────────────────────────────────────────────

  /**
   * Apply a staged batch.
   *
   * Removals are applied before insertions so that a level emptied and then
   * refilled at the same price in one batch behaves predictably.
   *
   * As elsewhere: expected failures were caught during staging, which is not
   * the same as "cannot fail". The Engine fail-stops on an unexpected error
   * after application begins. No rollback is attempted or claimed.
   */
  /**
   * Rebuild the resting book from the store's own order records.
   *
   * No separate persistent book representation exists, and none should: the
   * order records already hold the authoritative price and open quantity, so
   * a second copy could only disagree with them. Priority is reconstructed
   * from the order id, which IS the arrival sequence - one counter serves
   * both, so ascending id is exact price-time order within a level.
   */
  public restore(): void {
    if (this.#nodes.size > 0) {
      throw new Error("OrderBook.restore may only be called on an empty instance");
    }
    const resting = this.#store.all()
      .filter((o) => o.openQty > 0n)
      .slice()
      .sort((a, b) => (a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0));
    for (const order of resting) {
      if (order.status !== "OPEN" && order.status !== "PARTIALLY_FILLED") {
        throw new Error(`restore: order ${order.orderId} is ${order.status} yet has ${order.openQty} open`);
      }
      this.#append({
        kind: "insert", orderId: order.orderId, side: order.side, price: order.price,
        openBefore: 0n, openAfter: order.openQty,
      });
    }
    this.#revision++;
  }

  public commit(staged: StagedBook): void {
    const internals = stagedInternals.get(staged);
    if (internals === undefined) throw new StaleStagedBookError("not a staged batch produced by this module");
    if (internals.owner !== this) throw new StaleStagedBookError("staged against a different OrderBook instance");
    if (internals.consumed) throw new StaleStagedBookError("this staged batch has already been committed");
    if (internals.revision !== this.#revision) {
      throw new StaleStagedBookError(`staged against revision ${internals.revision}, current revision is ${this.#revision}`);
    }
    if (this.#revision >= this.#limits.maxRevision) {
      throw new StaleStagedBookError(`revision counter is exhausted at ${this.#revision}`);
    }

    // ── Cross-component sequencing ──
    // The corresponding OrderStore batch must have gone through already, and
    // it must be the only thing that did.
    if (!this.#store.hasCommitted(internals.storeBatch)) {
      throw new StaleStagedBookError(
        "the corresponding OrderStore batch has not been committed; the store must commit before the book",
      );
    }
    if (this.#store.revision !== internals.storeRevision + 1) {
      throw new StaleStagedBookError(
        `OrderStore moved from revision ${internals.storeRevision} to ${this.#store.revision}; ` +
        `exactly one commit was expected, so another transaction intervened`,
      );
    }

    internals.consumed = true;

    for (const op of internals.ops) if (op.kind === "remove") this.#unlink(op);
    for (const op of internals.ops) if (op.kind === "reduce") this.#adjust(op);
    for (const op of internals.ops) if (op.kind === "insert") this.#append(op);

    this.#revision++;
  }

  #append(op: ResolvedOp): void {
    const levels = this.#levelsFor(op.side);
    let level = levels.get(op.price);
    if (level === undefined) {
      level = { price: op.price, head: null, tail: null, count: 0, totalOpen: 0n };
      levels.set(op.price, level);
      const { index } = this.#findIndex(op.side, op.price);
      this.#pricesFor(op.side).splice(index, 0, op.price);
    }
    const node: BookNode = { orderId: op.orderId, side: op.side, price: op.price, prev: level.tail, next: null };
    if (level.tail === null) level.head = node; else level.tail.next = node;
    level.tail = node;
    level.count++;
    level.totalOpen += op.openAfter;
    this.#nodes.set(op.orderId, node);
  }

  #adjust(op: ResolvedOp): void {
    const level = this.#levelsFor(op.side).get(op.price);
    if (level === undefined) throw new OrderBookError(`no level at ${op.price} for order ${op.orderId}`);
    // The node keeps its position: a partial fill never loses FIFO priority.
    level.totalOpen += op.openAfter - op.openBefore;
  }

  #unlink(op: ResolvedOp): void {
    const node = this.#nodes.get(op.orderId);
    if (node === undefined) throw new OrderBookError(`order ${op.orderId} is not in the book`);
    const levels = this.#levelsFor(op.side);
    const level = levels.get(op.price);
    if (level === undefined) throw new OrderBookError(`no level at ${op.price} for order ${op.orderId}`);

    if (node.prev === null) level.head = node.next; else node.prev.next = node.next;
    if (node.next === null) level.tail = node.prev; else node.next.prev = node.prev;
    node.prev = null;
    node.next = null;

    level.count--;
    // Subtracted exactly once, using the quantity captured at stage time.
    level.totalOpen -= op.openBefore;
    this.#nodes.delete(op.orderId);

    if (level.count === 0) {
      levels.delete(op.price);
      const { index, found } = this.#findIndex(op.side, op.price);
      if (found) this.#pricesFor(op.side).splice(index, 1);
    }
  }

  // ── Fingerprint and invariants ───────────────────────────────

  public fingerprint(): string {
    const sideStr = (side: Side): string =>
      this.snapshot(side)
        .map((l) => `${l.price.toString()}:${l.totalOpen.toString()}:[${l.orderIds.join(",")}]`)
        .join(",");
    return `rev:${this.#revision}|bids:[${sideStr("buy")}]|asks:[${sideStr("sell")}]`;
  }

  /**
   * Structural and cross-component diagnostic checks.
   *
   * Structural checks are O(resting orders). The cross-component pass is
   * O(resting + total orders ever stored), because it walks OrderStore's
   * active ids - historical state, not just the book. Diagnostics only.
   *
   * STANDALONE STRUCTURAL checks need nothing but the book: ordering, level
   * correspondence, linked-list integrity, index membership, FIFO.
   *
   * CROSS-COMPONENT checks compare against OrderStore: side, price, cached
   * totals, and that active records and book membership agree. These are only
   * meaningful once both components have committed, so a caller inspecting a
   * deliberately isolated book should pass `{ crossComponent: false }`.
   *
   * The absence of a crossed book is NOT checked here. It is a property of
   * matching, not of this index, and belongs to whole-engine invariants.
   */
  public checkInvariants(options: { crossComponent?: boolean } = {}): readonly string[] {
    const crossComponent = options.crossComponent ?? true;
    const failures: string[] = [];
    const seenIds = new Set<OrderId>();

    for (const side of ["buy", "sell"] as const) {
      const prices = this.#pricesFor(side);
      const levels = this.#levelsFor(side);

      for (let i = 1; i < prices.length; i++) {
        const prev = prices[i - 1] as bigint, cur = prices[i] as bigint;
        const ordered = side === "buy" ? prev > cur : prev < cur;
        if (!ordered) failures.push(`B2 ${side} prices not strictly ordered at index ${i}: ${prev} then ${cur}`);
      }
      if (prices.length !== levels.size) {
        failures.push(`B2 ${side}: ${prices.length} prices but ${levels.size} levels`);
      }
      for (const p of prices) if (!levels.has(p)) failures.push(`B2 ${side}: price ${p} has no level`);
      for (const p of levels.keys()) {
        const { found } = this.#findIndex(side, p);
        if (!found) failures.push(`B2 ${side}: level ${p} missing from the sorted array`);
      }

      for (const [price, level] of levels) {
        if (level.price !== price) failures.push(`${side} level keyed ${price} holds price ${level.price}`);
        if (level.count === 0) failures.push(`B3 ${side}: empty level at ${price}`);
        if (level.head !== null && level.head.prev !== null) failures.push(`B10 ${side} ${price}: head has a prev`);
        if (level.tail !== null && level.tail.next !== null) failures.push(`B10 ${side} ${price}: tail has a next`);

        let n = level.head, walked = 0, sum = 0n, lastId = -1, last: BookNode | null = null;
        while (n !== null) {
          // Bounded so a cycle terminates the diagnostic instead of hanging.
          if (++walked > level.count) { failures.push(`B12 ${side} ${price}: traversal exceeded count ${level.count} - cycle or bad count`); break; }
          if (n.side !== side) failures.push(`${side} ${price}: node ${n.orderId} cached side ${n.side}`);
          if (n.price !== price) failures.push(`${side} ${price}: node ${n.orderId} cached price ${n.price}`);
          if (n.next !== null && n.next.prev !== n) failures.push(`B10 ${side} ${price}: next.prev broken at ${n.orderId}`);
          if (n.prev !== null && n.prev.next !== n) failures.push(`B10 ${side} ${price}: prev.next broken at ${n.orderId}`);
          if (n.orderId <= lastId) failures.push(`B7 ${side} ${price}: FIFO broken, ${n.orderId} follows ${lastId}`);
          lastId = n.orderId;
          if (seenIds.has(n.orderId)) failures.push(`order ${n.orderId} appears in more than one level`);
          seenIds.add(n.orderId);
          if (this.#nodes.get(n.orderId) !== n) failures.push(`B5 index does not point at the node for order ${n.orderId}`);

          if (crossComponent) {
            const rec = this.#store.view(n.orderId);
            if (rec === undefined) failures.push(`B5 resting order ${n.orderId} is unknown to OrderStore`);
            else {
              if (rec.side !== n.side) failures.push(`side disagrees with OrderStore for order ${n.orderId}`);
              if (rec.price !== n.price) failures.push(`price disagrees with OrderStore for order ${n.orderId}`);
              if (rec.openQty <= 0n) failures.push(`B4 resting order ${n.orderId} has open quantity ${rec.openQty}`);
              if (rec.status === "FILLED" || rec.status === "CANCELLED") {
                failures.push(`terminal order ${n.orderId} (${rec.status}) is still in the book`);
              }
              sum += rec.openQty;
            }
          }
          last = n;
          n = n.next;
        }
        if (walked !== level.count) failures.push(`B11 ${side} ${price}: walked ${walked} nodes but count is ${level.count}`);
        if (last !== level.tail) failures.push(`B10 ${side} ${price}: tail is not the last node reached`);
        if (crossComponent && sum !== level.totalOpen) {
          failures.push(`B6 ${side} ${price}: cached totalOpen ${level.totalOpen} but canonical sum is ${sum}`);
        }
      }
    }

    if (seenIds.size !== this.#nodes.size) {
      failures.push(`B5 index holds ${this.#nodes.size} orders but ${seenIds.size} were reachable`);
    }
    for (const id of this.#nodes.keys()) if (!seenIds.has(id)) failures.push(`B5 indexed order ${id} is not reachable from any level`);

    if (crossComponent) {
      for (const id of this.#store.activeOrderIds()) {
        if (!this.#nodes.has(id)) failures.push(`B5 active order ${id} is missing from the book`);
      }
    }

    return Object.freeze(failures);
  }

  /** Exposed for diagnostics; the market is shared, not owned. */
  public get market(): Market { return this.#market; }
}
