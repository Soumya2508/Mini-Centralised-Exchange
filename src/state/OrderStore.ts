/**
 * Canonical order records.
 *
 * OrderStore owns exactly one authoritative record for every order the
 * exchange has ever accepted, in every state including terminal ones. It does
 * not match, does not settle money, and does not index by price.
 *
 * ── Why this is separate from the order book ───────────────────
 *
 * An order record and an order-book entry are not the same thing. The store
 * holds all four states; the book holds only the ones that can still execute.
 *
 *     OrderStore    #101 OPEN   #102 FILLED   #103 PARTIAL   #104 CANCELLED
 *     OrderBook     #101        .             #103           .
 *
 * A filled or cancelled order still has history worth keeping, but it can
 * never participate in a match again.
 *
 * ── The ownership boundary with the future OrderBook ───────────
 *
 * There is ONE mutable record per order, and it lives here. The book will not
 * hold order objects - it will hold order IDs, plus a cache of the order's
 * IMMUTABLE identity fields (side and price), which cannot drift because
 * nothing can ever change them.
 *
 * The only mutable field the matching loop needs is `openQty`, and
 * `openQtyOf()` returns it as a primitive `bigint`. A primitive cannot alias,
 * so the book can read it on every visit without any shared mutable object
 * existing between the two modules. That is how two independently mutable
 * representations are avoided: there is only ever one.
 *
 * ── Two phases ─────────────────────────────────────────────────
 *
 * Same shape as Accounts: `stage` validates a whole batch and mutates
 * nothing; `commit` applies a single-use, instance-bound token. One invalid
 * entry rejects the entire batch, so a transaction touching several orders
 * can never leave the store half-updated.
 *
 * See docs/STAGE_A_LLD.md sections A.4, A.5 and F.
 */

import { isPriceAligned, isQuantityAligned, MAX_PRICE, MAX_QUANTITY } from "../domain/units.js";
import type { Market, Side } from "../domain/units.js";
import type { UserId } from "./Accounts.js";

export type OrderId = number;

export type OrderStatus = "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED";

/** FILLED and CANCELLED are terminal: no further update is legal. */
const TERMINAL: ReadonlySet<OrderStatus> = new Set<OrderStatus>(["FILLED", "CANCELLED"]);

/**
 * A complete order record.
 *
 * Identity fields - orderId, userId, side, price, originalQty - are fixed for
 * the order's lifetime. Lifecycle fields - executedQty, openQty, cancelledQty,
 * status - change, always subject to
 *
 *     originalQty === executedQty + openQty + cancelledQty
 */
export interface OrderRecord {
  /** Also the arrival priority: one counter serves both. */
  readonly orderId: OrderId;
  readonly userId: UserId;
  readonly side: Side;
  readonly price: bigint;
  readonly originalQty: bigint;
  readonly executedQty: bigint;
  readonly openQty: bigint;
  readonly cancelledQty: bigint;
  readonly status: OrderStatus;
}

/**
 * The mutable subset of an order, as absolute post-transaction values.
 *
 * TRUSTED INTERNAL REPRESENTATION. This is produced by the future Planner
 * from already-validated commands, not parsed from anything untrusted, so it
 * is not subject to the runtime input contract that governs `domain/validate`.
 * OrderStore still checks every rule it depends on, because a Planner bug is
 * exactly what these checks exist to catch.
 *
 * Note what is ABSENT: orderId aside, no identity field appears here. An
 * update therefore cannot change userId, side, price or originalQty - not
 * because that is rejected, but because there is no way to express it.
 */
export interface OrderStateAfter {
  readonly orderId: OrderId;
  readonly executedQty: bigint;
  readonly openQty: bigint;
  readonly cancelledQty: bigint;
  readonly status: OrderStatus;
}

export type OrderStoreRejectionCode =
  | "INVALID_ORDER_ID"
  | "INVALID_USER_ID"
  | "INVALID_SIDE"
  | "NOT_A_BIGINT"
  | "PRICE_NOT_POSITIVE"
  | "PRICE_ABOVE_BOUND"
  | "TICK_MISALIGNED"
  | "QUANTITY_NOT_POSITIVE"
  | "QUANTITY_ABOVE_BOUND"
  | "LOT_MISALIGNED"
  | "NEGATIVE_QUANTITY"
  | "QUANTITY_IDENTITY_VIOLATED"
  | "INVALID_STATUS"
  | "STATUS_INCONSISTENT"
  | "DUPLICATE_ORDER_ID"
  | "DUPLICATE_UPDATE"
  | "UNKNOWN_ORDER"
  | "ORDER_IS_TERMINAL"
  | "EXECUTED_DECREASED"
  | "CANCELLED_DECREASED"
  | "OPEN_INCREASED"
  | "FILL_AND_CANCEL_COMBINED"
  | "PARTIAL_CANCELLATION"
  | "NO_CHANGE"
  | "EMPTY_TRANSACTION"
  | "REVISION_EXHAUSTED";

export interface StoreRejected {
  readonly ok: false;
  readonly code: OrderStoreRejectionCode;
  readonly message: string;
}

export interface StoreAccepted {
  readonly ok: true;
  readonly staged: StagedOrders;
  /** Absolute post-transaction records, for the future TransactionPlan. */
  readonly recordsAfter: readonly OrderRecord[];
}

export type StoreStageResult = StoreAccepted | StoreRejected;

export class StaleStagedOrdersError extends Error {
  constructor(message: string) { super(message); this.name = "StaleStagedOrdersError"; }
}

export class OrderStoreError extends Error {
  constructor(message: string) { super(message); this.name = "OrderStoreError"; }
}

// ---------------------------------------------------------------------------
// Staging token - same mechanism as Accounts
// ---------------------------------------------------------------------------

/** Opaque, single-use, instance-bound. Runtime only; never part of a plan. */
export class StagedOrders {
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
  public toString(): string { return this.#brand ? "StagedOrders" : "StagedOrders"; }
}

interface StagedInternals {
  readonly owner: OrderStore;
  readonly revision: number;
  readonly records: readonly OrderRecord[];
  /** Set when commit() begins. A consumed token can never be reused. */
  consumed: boolean;
  /**
   * Set only after every write has completed.
   *
   * These are deliberately two flags. `consumed` goes up before the writes, so
   * that a token cannot be replayed even if the writes throw halfway. If
   * `hasCommitted` reported `consumed`, a downstream component would be told
   * the batch succeeded when it may have failed mid-write - so it reports
   * `committed` instead, which means the writes finished.
   */
  committed: boolean;
}

const stagedInternals = new WeakMap<StagedOrders, StagedInternals>();

// ---------------------------------------------------------------------------

function isValidId(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= Number.MAX_SAFE_INTEGER;
}

/**
 * Status must agree with the quantities, exactly.
 *
 * OPEN              open > 0, executed == 0, cancelled == 0
 * PARTIALLY_FILLED  executed > 0, open > 0, cancelled == 0
 * FILLED            executed == original, open == 0, cancelled == 0
 * CANCELLED         cancelled > 0, open == 0, executed retained as-is
 */
function statusMatchesQuantities(r: {
  originalQty: bigint; executedQty: bigint; openQty: bigint; cancelledQty: bigint; status: OrderStatus;
}): boolean {
  switch (r.status) {
    case "OPEN":
      return r.openQty > 0n && r.executedQty === 0n && r.cancelledQty === 0n;
    case "PARTIALLY_FILLED":
      return r.executedQty > 0n && r.openQty > 0n && r.cancelledQty === 0n;
    case "FILLED":
      return r.executedQty === r.originalQty && r.openQty === 0n && r.cancelledQty === 0n;
    case "CANCELLED":
      return r.cancelledQty > 0n && r.openQty === 0n;
    default:
      return false;
  }
}

export interface OrderStoreLimits {
  readonly maxRevision: number;
}

export const DEFAULT_ORDER_STORE_LIMITS: OrderStoreLimits = Object.freeze({
  maxRevision: Number.MAX_SAFE_INTEGER,
});

export class OrderStore {
  readonly #market: Market;
  readonly #limits: OrderStoreLimits;
  /** The single canonical record per order. Never handed out by reference. */
  readonly #orders = new Map<OrderId, OrderRecord>();
  #revision = 0;

  public constructor(market: Market, limits: OrderStoreLimits = DEFAULT_ORDER_STORE_LIMITS) {
    this.#market = market;
    if (typeof limits !== "object" || limits === null) {
      throw new OrderStoreError("limits must be an object");
    }
    const mr = (limits as unknown as Record<string, unknown>)["maxRevision"];
    if (typeof mr !== "number" || !Number.isInteger(mr) || mr < 1 || mr > Number.MAX_SAFE_INTEGER) {
      throw new OrderStoreError(`limits.maxRevision must be an integer in 1..2^53-1, got ${String(mr)}`);
    }
    this.#limits = Object.freeze({ maxRevision: mr });
  }

  // ── Lookup ───────────────────────────────────────────────────

  public has(orderId: OrderId): boolean {
    return this.#orders.has(orderId);
  }

  public get size(): number {
    return this.#orders.size;
  }

  public get revision(): number {
    return this.#revision;
  }

  /**
   * Did THIS store commit THAT exact staged batch?
   *
   * Exists so a downstream component - OrderBook - can confirm that the
   * specific batch its own staging was validated against actually went
   * through, rather than merely observing that the revision moved. A token
   * from another OrderStore instance returns false.
   *
   * This is a read, not a capability: the token's contents stay private.
   */
  public ownsBatch(staged: StagedOrders): boolean {
    return stagedInternals.get(staged)?.owner === this;
  }

  public hasCommitted(staged: StagedOrders): boolean {
    const internals = stagedInternals.get(staged);
    return internals !== undefined && internals.owner === this && internals.committed;
  }

  /**
   * The post-transaction records bound to this exact token.
   *
   * Exists so OrderBook can obtain the projected records from the token
   * itself rather than being handed them alongside it. When they travel as
   * two arguments a caller can pair token A with records B, and the book has
   * no way to tell; when the token IS the argument, the mismatch cannot be
   * expressed. Returns undefined for a foreign or already-consumed token.
   *
   * This is a read. It confers no ability to commit anything.
   */
  public recordsFor(staged: StagedOrders): readonly OrderRecord[] | undefined {
    const internals = stagedInternals.get(staged);
    if (internals === undefined || internals.owner !== this || internals.consumed) return undefined;
    return internals.records;
  }

  public get limits(): OrderStoreLimits {
    return this.#limits;
  }

  /**
   * A frozen copy of the canonical record, or undefined if unknown.
   *
   * A copy, so no caller can reach the authoritative object. The records in
   * the Map are themselves frozen too, which makes the copy belt and braces -
   * but the copy is what guarantees a future refactor cannot accidentally
   * start handing out the live object.
   */
  public view(orderId: OrderId): OrderRecord | undefined {
    const r = this.#orders.get(orderId);
    return r === undefined ? undefined : Object.freeze({ ...r });
  }

  /**
   * The order's remaining open quantity, as a primitive.
   *
   * This is the single mutable field the future OrderBook needs during
   * matching. Returning a `bigint` rather than a record means the book can
   * read it on every node visit with no allocation and no shared mutable
   * object - the ownership boundary described at the top of this file.
   *
   * @throws OrderStoreError for an unknown order, which only a bug can ask for.
   */
  public openQtyOf(orderId: OrderId): bigint {
    const r = this.#orders.get(orderId);
    if (r === undefined) throw new OrderStoreError(`unknown order ${orderId}`);
    return r.openQty;
  }

  // ── Staging ──────────────────────────────────────────────────

  /**
   * Validate a batch of creations and updates. Mutates nothing.
   *
   * Cost is proportional to the batch, not to the number of stored orders.
   */
  public stage(
    creations: readonly OrderRecord[],
    updates: readonly OrderStateAfter[],
  ): StoreStageResult {
    const reject = (code: OrderStoreRejectionCode, message: string): StoreRejected =>
      ({ ok: false, code, message });

    if (this.#revision >= this.#limits.maxRevision) {
      return reject("REVISION_EXHAUSTED", `revision counter has reached its bound of ${this.#limits.maxRevision}`);
    }
    if (creations.length === 0 && updates.length === 0) {
      return reject("EMPTY_TRANSACTION", "a batch must contain at least one creation or update");
    }

    const touched = new Set<OrderId>();
    const resulting: OrderRecord[] = [];

    // ── creations ──
    for (const c of creations) {
      if (!isValidId(c.orderId)) return reject("INVALID_ORDER_ID", `orderId must be an integer in 1..2^53-1, got ${String(c.orderId)}`);
      if (touched.has(c.orderId)) return reject("DUPLICATE_ORDER_ID", `order ${c.orderId} appears twice in this batch`);
      if (this.#orders.has(c.orderId)) return reject("DUPLICATE_ORDER_ID", `order ${c.orderId} already exists`);
      touched.add(c.orderId);

      if (!isValidId(c.userId)) return reject("INVALID_USER_ID", `userId must be an integer in 1..2^53-1, got ${String(c.userId)}`);
      if (c.side !== "buy" && c.side !== "sell") return reject("INVALID_SIDE", `side must be "buy" or "sell", got ${String(c.side)}`);

      for (const [field, v] of [["price", c.price], ["originalQty", c.originalQty], ["executedQty", c.executedQty],
                                ["openQty", c.openQty], ["cancelledQty", c.cancelledQty]] as const) {
        if (typeof v !== "bigint") return reject("NOT_A_BIGINT", `${field} must be a bigint, got ${typeof v}`);
      }

      if (c.price <= 0n) return reject("PRICE_NOT_POSITIVE", `price must be > 0, got ${c.price}`);
      if (c.price > MAX_PRICE) return reject("PRICE_ABOVE_BOUND", `price must be <= ${MAX_PRICE}, got ${c.price}`);
      if (c.price % this.#market.tickSize !== 0n) {
        return reject("TICK_MISALIGNED", `price ${c.price} is not a multiple of tickSize ${this.#market.tickSize}`);
      }
      if (c.originalQty <= 0n) return reject("QUANTITY_NOT_POSITIVE", `originalQty must be > 0, got ${c.originalQty}`);
      if (c.originalQty > MAX_QUANTITY) return reject("QUANTITY_ABOVE_BOUND", `originalQty must be <= ${MAX_QUANTITY}, got ${c.originalQty}`);
      if (c.originalQty % this.#market.lotSize !== 0n) {
        return reject("LOT_MISALIGNED", `originalQty ${c.originalQty} is not a multiple of lotSize ${this.#market.lotSize}`);
      }
      if (c.executedQty < 0n || c.openQty < 0n || c.cancelledQty < 0n) {
        return reject("NEGATIVE_QUANTITY", `order ${c.orderId} has a negative quantity`);
      }
      if (c.executedQty + c.openQty + c.cancelledQty !== c.originalQty) {
        return reject(
          "QUANTITY_IDENTITY_VIOLATED",
          `order ${c.orderId}: ${c.executedQty} + ${c.openQty} + ${c.cancelledQty} != ${c.originalQty}`,
        );
      }
      // Every LIFECYCLE quantity must also respect market granularity, not
      // just originalQty. Checking the total alone let an order be split into
      // sub-lot pieces - executed 1, open 99_999 of an original 100_000 -
      // which satisfies the identity and the status rules while violating the
      // lot size the market is configured with.
      for (const [field, v] of [["executedQty", c.executedQty], ["openQty", c.openQty],
                                ["cancelledQty", c.cancelledQty]] as const) {
        if (v % this.#market.lotSize !== 0n) {
          return reject("LOT_MISALIGNED", `order ${c.orderId}: ${field} ${v} is not a multiple of lotSize ${this.#market.lotSize}`);
        }
      }
      // An accepted order arrives OPEN, PARTIALLY_FILLED or FILLED. It cannot
      // be born cancelled: cancellation is an action on an existing order.
      if (c.status === "CANCELLED") {
        return reject("INVALID_STATUS", `order ${c.orderId} cannot be created in the CANCELLED state`);
      }
      if (!statusMatchesQuantities(c)) {
        return reject("STATUS_INCONSISTENT", `order ${c.orderId}: status ${String(c.status)} does not match its quantities`);
      }

      resulting.push(Object.freeze({
        orderId: c.orderId, userId: c.userId, side: c.side, price: c.price,
        originalQty: c.originalQty, executedQty: c.executedQty,
        openQty: c.openQty, cancelledQty: c.cancelledQty, status: c.status,
      }));
    }

    // ── updates ──
    for (const u of updates) {
      if (!isValidId(u.orderId)) return reject("INVALID_ORDER_ID", `orderId must be an integer in 1..2^53-1, got ${String(u.orderId)}`);
      if (touched.has(u.orderId)) return reject("DUPLICATE_UPDATE", `order ${u.orderId} appears twice in this batch`);
      touched.add(u.orderId);

      const before = this.#orders.get(u.orderId);
      if (before === undefined) return reject("UNKNOWN_ORDER", `order ${u.orderId} does not exist`);
      if (TERMINAL.has(before.status)) {
        return reject("ORDER_IS_TERMINAL", `order ${u.orderId} is ${before.status} and cannot be modified`);
      }

      for (const [field, v] of [["executedQty", u.executedQty], ["openQty", u.openQty],
                                ["cancelledQty", u.cancelledQty]] as const) {
        if (typeof v !== "bigint") return reject("NOT_A_BIGINT", `${field} must be a bigint, got ${typeof v}`);
      }
      if (u.executedQty < 0n || u.openQty < 0n || u.cancelledQty < 0n) {
        return reject("NEGATIVE_QUANTITY", `order ${u.orderId} has a negative quantity`);
      }

      // Identity is not in OrderStateAfter at all, so it cannot be changed
      // through this path. The quantity identity still has to hold against
      // the order's own, unchanged originalQty.
      if (u.executedQty + u.openQty + u.cancelledQty !== before.originalQty) {
        return reject(
          "QUANTITY_IDENTITY_VIOLATED",
          `order ${u.orderId}: ${u.executedQty} + ${u.openQty} + ${u.cancelledQty} != ${before.originalQty}`,
        );
      }
      for (const [field, v] of [["executedQty", u.executedQty], ["openQty", u.openQty],
                                ["cancelledQty", u.cancelledQty]] as const) {
        if (v % this.#market.lotSize !== 0n) {
          return reject("LOT_MISALIGNED", `order ${u.orderId}: ${field} ${v} is not a multiple of lotSize ${this.#market.lotSize}`);
        }
      }

      const dExec = u.executedQty - before.executedQty;
      const dCanc = u.cancelledQty - before.cancelledQty;
      const dOpen = u.openQty - before.openQty;

      if (dExec < 0n) return reject("EXECUTED_DECREASED", `order ${u.orderId}: executed would fall from ${before.executedQty} to ${u.executedQty}`);
      if (dCanc < 0n) return reject("CANCELLED_DECREASED", `order ${u.orderId}: cancelled would fall from ${before.cancelledQty} to ${u.cancelledQty}`);
      // Amendment is unsupported, so an order can never gain open quantity.
      if (dOpen > 0n) return reject("OPEN_INCREASED", `order ${u.orderId}: open would rise from ${before.openQty} to ${u.openQty}`);
      if (dExec === 0n && dCanc === 0n) return reject("NO_CHANGE", `order ${u.orderId} would not change`);

      // A fill and a cancellation are different commands and never share one
      // update. Allowing both would make the transaction ambiguous about how
      // much was traded versus withdrawn.
      if (dExec > 0n && dCanc > 0n) {
        return reject("FILL_AND_CANCEL_COMBINED", `order ${u.orderId} would be filled and cancelled in one update`);
      }
      // Cancellation withdraws the WHOLE remaining quantity; there is no
      // partial cancel command.
      if (dCanc > 0n && (dCanc !== before.openQty || u.openQty !== 0n)) {
        return reject(
          "PARTIAL_CANCELLATION",
          `order ${u.orderId}: a cancellation must withdraw all ${before.openQty} remaining, not ${dCanc}`,
        );
      }
      if (!statusMatchesQuantities({ ...u, originalQty: before.originalQty })) {
        return reject("STATUS_INCONSISTENT", `order ${u.orderId}: status ${String(u.status)} does not match its quantities`);
      }

      resulting.push(Object.freeze({
        orderId: before.orderId, userId: before.userId, side: before.side,
        price: before.price, originalQty: before.originalQty,
        executedQty: u.executedQty, openQty: u.openQty,
        cancelledQty: u.cancelledQty, status: u.status,
      }));
    }

    const token = new StagedOrders();
    const frozen = Object.freeze(resulting);
    stagedInternals.set(token, { owner: this, revision: this.#revision, records: frozen, consumed: false, committed: false });
    return { ok: true, staged: token, recordsAfter: frozen };
  }

  // ── Commit ───────────────────────────────────────────────────

  /**
   * Apply a staged batch.
   *
   * As with Accounts: every expected failure was caught during staging, which
   * is not the same as "cannot fail". An unexpected internal error remains
   * possible and the Engine must then fail-stop; no rollback is attempted.
   *
   * @throws StaleStagedOrdersError for a forged, foreign, used or stale
   *   token - always before any mutation.
   */
  public commit(staged: StagedOrders): void {
    const internals = stagedInternals.get(staged);
    if (internals === undefined) throw new StaleStagedOrdersError("not a staged batch produced by this module");
    if (internals.owner !== this) throw new StaleStagedOrdersError("staged against a different OrderStore instance");
    if (internals.consumed) throw new StaleStagedOrdersError("this staged batch has already been committed");
    if (internals.revision !== this.#revision) {
      throw new StaleStagedOrdersError(`staged against revision ${internals.revision}, current revision is ${this.#revision}`);
    }
    if (this.#revision >= this.#limits.maxRevision) {
      throw new StaleStagedOrdersError(`revision counter is exhausted at ${this.#revision}`);
    }

    internals.consumed = true;
    for (const r of internals.records) this.#orders.set(r.orderId, r);
    this.#revision++;
    internals.committed = true;
  }

  // ── Inspection ───────────────────────────────────────────────

  /** Frozen copies of every record, ordered by order id. */
  /**
   * Restore historical order records from a checkpoint. **Empty instance only.**
   *
   * Terminal orders are included deliberately: a later WAL record may update or
   * reference an order that is already filled or cancelled, and a store that
   * had forgotten it would reject that record as unknown.
   */
  public restore(records: readonly OrderRecord[]): void {
    if (this.#orders.size > 0) {
      throw new Error("OrderStore.restore may only be called on an empty instance");
    }
    for (const r of records) {
      if (this.#orders.has(r.orderId)) throw new Error(`restore: duplicate order ${r.orderId}`);
      if (!Number.isSafeInteger(r.orderId) || r.orderId < 1) throw new Error(`restore: invalid order id ${String(r.orderId)}`);
      if (r.originalQty !== r.executedQty + r.cancelledQty + r.openQty) {
        throw new Error(`restore: order ${r.orderId} breaks the quantity identity`);
      }
      const agrees =
        r.status === "OPEN" ? r.openQty === r.originalQty && r.executedQty === 0n && r.cancelledQty === 0n
        : r.status === "PARTIALLY_FILLED" ? r.openQty > 0n && r.executedQty > 0n && r.cancelledQty === 0n
        : r.status === "FILLED" ? r.openQty === 0n && r.executedQty === r.originalQty && r.cancelledQty === 0n
        : r.openQty === 0n && r.cancelledQty > 0n;
      if (!agrees) throw new Error(`restore: order ${r.orderId} status ${r.status} contradicts its quantities`);
      if (!isPriceAligned(this.#market, r.price)) throw new Error(`restore: order ${r.orderId} price is misaligned`);
      if (!isQuantityAligned(this.#market, r.originalQty)) throw new Error(`restore: order ${r.orderId} quantity is misaligned`);
      this.#orders.set(r.orderId, Object.freeze({ ...r }));
    }
    this.#revision++;
  }

  public all(): readonly OrderRecord[] {
    return Object.freeze(
      [...this.#orders.values()]
        .sort((a, b) => a.orderId - b.orderId)
        .map((r) => Object.freeze({ ...r })),
    );
  }

  /** Order ids whose orders can still execute, in arrival order. */
  public activeOrderIds(): readonly OrderId[] {
    return Object.freeze(
      [...this.#orders.values()]
        .filter((r) => !TERMINAL.has(r.status))
        .map((r) => r.orderId)
        .sort((a, b) => a - b),
    );
  }

  public fingerprint(): string {
    const rows = [...this.#orders.values()]
      .sort((a, b) => a.orderId - b.orderId)
      .map((r) =>
        `${r.orderId}:${r.userId}:${r.side}:${r.price.toString()}:` +
        `${r.originalQty.toString()}/${r.executedQty.toString()}/${r.openQty.toString()}/` +
        `${r.cancelledQty.toString()}:${r.status}`);
    return `rev:${this.#revision}|orders:[${rows.join(",")}]`;
  }

  /** Full-state check, for tests and diagnostics only. O(orders). */
  public checkInvariants(): readonly string[] {
    const failures: string[] = [];
    for (const [storedKey, r] of this.#orders) {
      const at = `order ${r.orderId}`;

      // identity
      if (storedKey !== r.orderId) failures.push(`map key ${storedKey} does not match ${at}`);
      if (!isValidId(r.orderId)) failures.push(`${at}: invalid order id`);
      if (!isValidId(r.userId)) failures.push(`${at}: invalid user id ${String(r.userId)}`);
      if (r.side !== "buy" && r.side !== "sell") failures.push(`${at}: invalid side ${String(r.side)}`);

      // price
      if (typeof r.price !== "bigint") failures.push(`${at}: price is not a bigint`);
      else {
        if (r.price <= 0n) failures.push(`${at}: price ${r.price} is not positive`);
        if (r.price > MAX_PRICE) failures.push(`${at}: price ${r.price} above bound`);
        if (r.price % this.#market.tickSize !== 0n) failures.push(`O7 ${at}: price misaligned`);
      }

      // quantities
      if (r.originalQty <= 0n) failures.push(`${at}: originalQty not positive`);
      if (r.originalQty > MAX_QUANTITY) failures.push(`${at}: originalQty above bound`);
      if (r.executedQty < 0n || r.openQty < 0n || r.cancelledQty < 0n) failures.push(`O2 ${at}: negative quantity`);
      if (r.executedQty > r.originalQty) failures.push(`O2 ${at}: executed exceeds original`);
      if (r.executedQty + r.openQty + r.cancelledQty !== r.originalQty) {
        failures.push(`O1 ${at}: quantity identity broken`);
      }
      for (const [field, v] of [["originalQty", r.originalQty], ["executedQty", r.executedQty],
                                ["openQty", r.openQty], ["cancelledQty", r.cancelledQty]] as const) {
        if (v % this.#market.lotSize !== 0n) failures.push(`O7 ${at}: ${field} ${v} misaligned to lotSize`);
      }

      // status and ownership
      if (!statusMatchesQuantities(r)) failures.push(`O4 ${at}: status ${String(r.status)} inconsistent`);
      if (!Object.isFrozen(r)) failures.push(`${at}: canonical record is not frozen`);
    }
    return Object.freeze(failures);
  }
}
