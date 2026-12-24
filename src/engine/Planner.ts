/**
 * The Planner: works out what a command WOULD do, and changes nothing.
 *
 * ── Why planning is separate from applying ──────────────────────
 *
 * A transaction must be decided before any of it is performed. If matching
 * mutated balances as it went, a command that turned out to be invalid
 * halfway through would leave the exchange in a state no rollback could
 * undo - component staging detects a broken sequence, it cannot reverse one.
 * So the Planner reads, computes, and hands back a description. Nothing it
 * returns has touched the authoritative state.
 *
 * ── The token contradiction, resolved ───────────────────────────
 *
 * Review 09 noted that a "token-free" planner which returns tokens is a
 * contradiction. It is, so the two jobs are two functions:
 *
 *   plan(...)    -> TransactionPlan   pure arithmetic over reads. No tokens,
 *                                     no staging, no mutation of any kind.
 *   prepare(...) -> PreparedTransaction  calls each component's stage() and
 *                                     collects the tokens the Engine needs.
 *
 * `plan` is testable with no staging whatever, and its purity is mechanically
 * checkable: every fingerprint must be byte-identical afterwards. `prepare` is
 * a thin adapter with no arithmetic of its own, so there is nothing in it to
 * get subtly wrong.
 *
 * ── Reserve before matching ─────────────────────────────────────
 *
 * The taker's worst-case cost is moved from available to locked BEFORE the
 * book is consulted. A taker who cannot afford their own limit price is
 * rejected without any matching being attempted. This is what makes the
 * accounting safe when a sweep crosses many levels: the money was already set
 * aside at the worst price it could possibly pay.
 *
 * ── Who can receive price improvement ───────────────────────────
 *
 * Exactly one party, provably: the taker on a BUY.
 *
 *   - A buy taker reserves settle(limitPrice, quantity) in quote, then
 *     executes at maker prices at or below their limit. The difference is
 *     over-reservation and is released.
 *   - A sell taker reserves `quantity` in BASE. That is exact regardless of
 *     execution price, so there is nothing to release; they simply receive
 *     more quote than their limit implied.
 *   - A maker always executes at their own price, which is the price they
 *     reserved against. Never over-reserved, never released.
 *
 * ── The provisional overlay ─────────────────────────────────────
 *
 * Planning reads balances through a copy-on-read overlay rather than from
 * Accounts directly. Without it, a taker sweeping two orders from the same
 * maker would compute both fills against that maker's ORIGINAL balance and
 * the second would be wrong. Every read and write during planning goes
 * through the overlay, so each step sees the effects of the ones before it.
 *
 * ── Determinism ─────────────────────────────────────────────────
 *
 * No clock, no randomness, no iteration whose order depends on insertion
 * history in a way that reaches the output. The new order's id is an INPUT,
 * not something the Planner allocates, because allocating would make it
 * stateful. The same command against the same state yields the same plan,
 * byte for byte.
 */

import type { AssetId, Market, Side } from "../domain/units.js";
import { settle } from "../domain/units.js";
import type { PlaceLimitOrderCommand, CancelOrderCommand, TradingCommand } from "../domain/validate.js";
import type { Accounts, BalanceUpdate, BalanceView, UserId } from "../state/Accounts.js";
import type { OrderId, OrderRecord, OrderStateAfter, OrderStore, StagedOrders, StoreAccepted } from "../state/OrderStore.js";
import type { BookOperation, OrderBook, StagedBook } from "../state/OrderBook.js";

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

/** One execution against one resting order, at the resting order's price. */
export interface Fill {
  readonly makerOrderId: OrderId;
  readonly makerUserId: UserId;
  /** The MAKER's price. Never the taker's limit. */
  readonly price: bigint;
  /** Base units executed. */
  readonly quantity: bigint;
  /** settle(price, quantity) - quote units moved. */
  readonly quoteAmount: bigint;
}

/**
 * What a command would do. Absolute post-transaction values throughout, never
 * deltas, so that applying this twice is indistinguishable from applying it
 * once and so the future write-ahead log records state rather than intent.
 */
export interface TransactionPlan {
  readonly kind: "place" | "cancel";
  readonly userId: UserId;
  readonly fills: readonly Fill[];
  readonly balanceUpdates: readonly BalanceUpdate[];
  readonly orderCreations: readonly OrderRecord[];
  readonly orderUpdates: readonly OrderStateAfter[];
  readonly bookOperations: readonly BookOperation[];
  /** Base units executed across all fills. */
  readonly executedQty: bigint;
  /** Base units left resting. Zero for a fully-filled or non-resting order. */
  readonly restingQty: bigint;
  /** Quote released to the taker as price improvement. Buy takers only. */
  readonly priceImprovement: bigint;
}

export type PlanRejectionCode =
  | "INSUFFICIENT_BALANCE"
  | "SELF_TRADE"
  | "UNKNOWN_ORDER"
  | "DUPLICATE_ORDER_ID"
  | "NOT_ORDER_OWNER"
  | "ORDER_NOT_CANCELLABLE"
  | "NOTIONAL_LIMIT_EXCEEDED"
  | "BALANCE_LIMIT_EXCEEDED"
  | "REVISION_EXHAUSTED"
  | "PLAN_NOT_CONSERVATIVE";

export interface PlanRejected {
  readonly ok: false;
  readonly code: PlanRejectionCode;
  readonly message: string;
}

export interface PlanAccepted {
  readonly ok: true;
  readonly plan: TransactionPlan;
}

export type PlanResult = PlanAccepted | PlanRejected;

/** The authoritative state the Planner reads. Read-only by construction. */
export interface PlanningState {
  readonly accounts: Accounts;
  readonly store: OrderStore;
  readonly book: OrderBook;
}

export interface PlanOptions {
  /**
   * The id the new order would receive. An input, so the Planner stays
   * stateless. The Engine allocates; `plan` only arranges.
   */
  readonly newOrderId: OrderId;
}

// ---------------------------------------------------------------------------
// The provisional balance overlay
// ---------------------------------------------------------------------------

/**
 * Copy-on-read balances for one transaction.
 *
 * Keys are `userId|asset`. The separator cannot occur in a userId (an integer)
 * so two distinct pairs cannot collide on one key.
 */
class BalanceOverlay {
  readonly #accounts: Accounts;
  readonly #touched = new Map<string, { available: bigint; locked: bigint }>();
  readonly #order: string[] = [];

  public constructor(accounts: Accounts) {
    this.#accounts = accounts;
  }

  static #key(userId: UserId, asset: AssetId): string {
    return `${userId}|${asset}`;
  }

  public get(userId: UserId, asset: AssetId): BalanceView {
    const key = BalanceOverlay.#key(userId, asset);
    const existing = this.#touched.get(key);
    if (existing !== undefined) return { available: existing.available, locked: existing.locked };
    const authoritative = this.#accounts.balanceOf(userId, asset);
    this.#touched.set(key, { available: authoritative.available, locked: authoritative.locked });
    this.#order.push(key);
    return { available: authoritative.available, locked: authoritative.locked };
  }

  /** Move `amount` from available to locked. The caller has checked funding. */
  public lock(userId: UserId, asset: AssetId, amount: bigint): void {
    const b = this.#mutable(userId, asset);
    b.available -= amount;
    b.locked += amount;
  }

  /** Move `amount` from locked back to available. */
  public release(userId: UserId, asset: AssetId, amount: bigint): void {
    const b = this.#mutable(userId, asset);
    b.locked -= amount;
    b.available += amount;
  }

  /** Spend `amount` out of locked. It leaves this account entirely. */
  public spendLocked(userId: UserId, asset: AssetId, amount: bigint): void {
    this.#mutable(userId, asset).locked -= amount;
  }

  /** Receive `amount` into available, from another account. */
  public receive(userId: UserId, asset: AssetId, amount: bigint): void {
    this.#mutable(userId, asset).available += amount;
  }

  #mutable(userId: UserId, asset: AssetId): { available: bigint; locked: bigint } {
    this.get(userId, asset);
    return this.#touched.get(BalanceOverlay.#key(userId, asset)) as { available: bigint; locked: bigint };
  }

  /**
   * Absolute post-transaction values for every account this transaction
   * touched, in first-touch order so the output is deterministic.
   */
  public updates(): BalanceUpdate[] {
    const out: BalanceUpdate[] = [];
    for (const key of this.#order) {
      const b = this.#touched.get(key) as { available: bigint; locked: bigint };
      const sep = key.indexOf("|");
      const userId = Number(key.slice(0, sep));
      const asset = key.slice(sep + 1);
      const before = this.#accounts.balanceOf(userId, asset);
      if (b.available === before.available && b.locked === before.locked) continue;
      out.push({ userId, asset, availableAfter: b.available, lockedAfter: b.locked });
    }
    return out;
  }

  /**
   * Per-asset net change across every touched account. Must be zero for every
   * asset: a transaction moves value, it never creates or destroys it.
   */
  public netByAsset(): Map<AssetId, bigint> {
    const net = new Map<AssetId, bigint>();
    for (const key of this.#order) {
      const b = this.#touched.get(key) as { available: bigint; locked: bigint };
      const sep = key.indexOf("|");
      const userId = Number(key.slice(0, sep));
      const asset = key.slice(sep + 1);
      const before = this.#accounts.balanceOf(userId, asset);
      const delta = (b.available + b.locked) - (before.available + before.locked);
      net.set(asset, (net.get(asset) ?? 0n) + delta);
    }
    return net;
  }
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

const reject = (code: PlanRejectionCode, message: string): PlanRejected => ({ ok: false, code, message });

/**
 * Does `incoming` cross `resting`? Checked BEFORE the first candidate is
 * fetched, so a non-crossing order never walks the book at all.
 */
function crosses(side: Side, limitPrice: bigint, restingPrice: bigint): boolean {
  return side === "buy" ? restingPrice <= limitPrice : restingPrice >= limitPrice;
}

export function plan(
  market: Market,
  state: PlanningState,
  command: TradingCommand,
  options: PlanOptions,
): PlanResult {
  // Counters are READ, never advanced. Checking headroom here means `prepare`
  // cannot fail for exhaustion after planning has already succeeded.
  if (state.accounts.revision >= state.accounts.limits.maxRevision) {
    return reject("REVISION_EXHAUSTED", "Accounts revision counter is exhausted");
  }
  if (state.store.revision >= Number.MAX_SAFE_INTEGER) {
    return reject("REVISION_EXHAUSTED", "OrderStore revision counter is exhausted");
  }
  if (state.book.revision >= Number.MAX_SAFE_INTEGER) {
    return reject("REVISION_EXHAUSTED", "OrderBook revision counter is exhausted");
  }
  // The id the Engine allocated must be free. Without this, `plan` would
  // accept and `prepare` would then fail at the store - exactly the "cannot
  // fail after planning succeeded" property the headroom checks exist for.
  if (command.kind === "place" && state.store.has(options.newOrderId)) {
    return reject("DUPLICATE_ORDER_ID", `order id ${options.newOrderId} is already in use`);
  }
  return command.kind === "place"
    ? planPlace(market, state, command, options)
    : planCancel(market, state, command);
}

function planPlace(
  market: Market,
  state: PlanningState,
  command: PlaceLimitOrderCommand,
  options: PlanOptions,
): PlanResult {
  const { userId, side, price: limitPrice, quantity } = command;
  const overlay = new BalanceOverlay(state.accounts);

  // ── 1. Reserve the worst case, before looking at the book ──
  //
  // A buy reserves quote at its own limit - the most it could ever pay. A
  // sell reserves the base it is offering, which is exact.
  const spendAsset: AssetId = side === "buy" ? market.quote : market.base;
  const reserve = side === "buy" ? settle(market, limitPrice, quantity) : quantity;
  // UNREACHABLE for any validated command, and deliberately kept.
  //
  // Validation bounds price at market.maxAlignedPrice and quantity at
  // market.maxAlignedQuantity, and createMarket derives maxNotional such that
  //   settle(maxAlignedPrice, maxAlignedQuantity) === maxNotional
  // exactly - verified in test 29 for baseDecimals 8 and for 6, the smallest
  // the exactness condition allows. So this cannot fire from the outside. It
  // is a tier-2 assertion against validation and market construction drifting
  // apart, and it mutates nothing if it ever does.
  if (reserve > market.maxNotional) {
    return reject("NOTIONAL_LIMIT_EXCEEDED", `reserve ${reserve} exceeds the market's maximum notional ${market.maxNotional}`);
  }
  const takerSpend = overlay.get(userId, spendAsset);
  if (takerSpend.available < reserve) {
    return reject(
      "INSUFFICIENT_BALANCE",
      `user ${userId} needs ${reserve} ${spendAsset} available but holds ${takerSpend.available}`,
    );
  }
  overlay.lock(userId, spendAsset, reserve);

  // ── 2. Match, lazily, best price first ──
  const oppositeSide: Side = side === "buy" ? "sell" : "buy";
  const best = side === "buy" ? state.book.bestAsk() : state.book.bestBid();

  const fills: Fill[] = [];
  const orderUpdates: OrderStateAfter[] = [];
  const bookOperations: BookOperation[] = [];
  let remaining = quantity;
  let quotePaid = 0n;

  // The crossing test happens here, before any traversal begins. An order
  // that does not cross the best opposing price costs one comparison.
  if (best !== null && crosses(side, limitPrice, best)) {
    for (const entry of state.book.walk(oppositeSide)) {
      if (remaining === 0n) break;
      if (!crosses(side, limitPrice, entry.price)) break; // price-ordered, so done

      const maker = state.store.view(entry.orderId);
      if (maker === undefined) {
        // The book indexes an order the store does not hold. The
        // cross-component checks make this unreachable; if it happens, the
        // invariant has already been broken and planning must not paper over
        // it by silently skipping.
        return reject("UNKNOWN_ORDER", `book references order ${entry.orderId}, which OrderStore does not hold`);
      }

      // Self-trade: the same account on both sides of one execution. Rejected
      // outright rather than skipped, so the taker's intent is never silently
      // altered. (Real venues offer cancel-newest, cancel-oldest and
      // cancel-both instead; those need a policy input and are deferred.)
      if (maker.userId === userId) {
        return reject("SELF_TRADE", `order would execute against user ${userId}'s own resting order ${maker.orderId}`);
      }

      const execQty = remaining < maker.openQty ? remaining : maker.openQty;
      const execPrice = maker.price; // maker-price execution
      const quoteAmount = settle(market, execPrice, execQty);

      // ── Move the value. Both legs, both parties. ──
      if (side === "buy") {
        overlay.spendLocked(userId, market.quote, quoteAmount);   // taker pays quote
        overlay.receive(userId, market.base, execQty);            // taker gets base
        overlay.spendLocked(maker.userId, market.base, execQty);  // maker gives base
        overlay.receive(maker.userId, market.quote, quoteAmount); // maker gets quote
      } else {
        overlay.spendLocked(userId, market.base, execQty);        // taker gives base
        overlay.receive(userId, market.quote, quoteAmount);       // taker gets quote
        overlay.spendLocked(maker.userId, market.quote, quoteAmount); // maker pays quote
        overlay.receive(maker.userId, market.base, execQty);      // maker gets base
      }

      fills.push({ makerOrderId: maker.orderId, makerUserId: maker.userId, price: execPrice, quantity: execQty, quoteAmount });

      const makerOpenAfter = maker.openQty - execQty;
      orderUpdates.push({
        orderId: maker.orderId,
        executedQty: maker.executedQty + execQty,
        openQty: makerOpenAfter,
        cancelledQty: maker.cancelledQty,
        status: makerOpenAfter === 0n ? "FILLED" : "PARTIALLY_FILLED",
      });
      bookOperations.push(makerOpenAfter === 0n
        ? { kind: "remove", orderId: maker.orderId }
        : { kind: "reduce", orderId: maker.orderId, openQtyAfter: makerOpenAfter });

      remaining -= execQty;
      quotePaid += quoteAmount;
    }
  }

  const executedQty = quantity - remaining;

  // ── 3. Release over-reservation (buy takers only; see the header) ──
  //
  // settle is exactly distributive over lot-aligned quantities, so
  //   settle(limit, quantity) = settle(limit, executed) + settle(limit, resting)
  // and the locked remainder is exactly the reserve for what still rests.
  let improvement = 0n;
  if (side === "buy" && executedQty > 0n) {
    improvement = settle(market, limitPrice, executedQty) - quotePaid;
    if (improvement < 0n) {
      return reject("PLAN_NOT_CONSERVATIVE", `negative price improvement ${improvement}: a fill executed above the taker's limit`);
    }
    if (improvement > 0n) overlay.release(userId, market.quote, improvement);
  }

  // ── 4. The remainder rests ──
  const orderCreations: OrderRecord[] = [];
  if (remaining > 0n) {
    orderCreations.push({
      orderId: options.newOrderId,
      userId,
      side,
      price: limitPrice,
      originalQty: quantity,
      openQty: remaining,
      executedQty,
      cancelledQty: 0n,
      status: executedQty > 0n ? "PARTIALLY_FILLED" : "OPEN",
    });
    bookOperations.push({ kind: "insert", orderId: options.newOrderId, side, price: limitPrice, openQty: remaining });
  } else {
    // Fully filled on arrival: it is recorded, but never rests.
    orderCreations.push({
      orderId: options.newOrderId,
      userId,
      side,
      price: limitPrice,
      originalQty: quantity,
      openQty: 0n,
      executedQty,
      cancelledQty: 0n,
      status: "FILLED",
    });
  }

  return finish(market, state, overlay, {
    kind: "place", userId, fills, orderCreations, orderUpdates, bookOperations,
    executedQty, restingQty: remaining, priceImprovement: improvement,
  });
}

function planCancel(market: Market, state: PlanningState, command: CancelOrderCommand): PlanResult {
  const { userId, orderId } = command;
  const order = state.store.view(orderId);
  if (order === undefined) return reject("UNKNOWN_ORDER", `no order ${orderId}`);
  if (order.userId !== userId) {
    // Deliberately the same message shape as UNKNOWN_ORDER would give, so a
    // caller cannot probe for the existence of other users' orders.
    return reject("NOT_ORDER_OWNER", `no order ${orderId}`);
  }
  if (order.openQty === 0n) {
    return reject("ORDER_NOT_CANCELLABLE", `order ${orderId} is ${order.status} and has nothing open to cancel`);
  }

  const overlay = new BalanceOverlay(state.accounts);
  // Release exactly what this order still has reserved: for a resting buy,
  // the quote behind its open quantity at its own price; for a sell, the base.
  const asset: AssetId = order.side === "buy" ? market.quote : market.base;
  const held = order.side === "buy" ? settle(market, order.price, order.openQty) : order.openQty;
  overlay.release(userId, asset, held);

  return finish(market, state, overlay, {
    kind: "cancel",
    userId,
    fills: [],
    orderCreations: [],
    orderUpdates: [{
      orderId,
      executedQty: order.executedQty,
      openQty: 0n,
      cancelledQty: order.cancelledQty + order.openQty,
      status: "CANCELLED",
    }],
    bookOperations: [{ kind: "remove", orderId }],
    executedQty: 0n,
    restingQty: 0n,
    priceImprovement: 0n,
  });
}

/**
 * Final checks every plan must pass before it is handed back.
 *
 * Conservation here is about the PLAN, not the engine: a plan whose balance
 * updates do not net to zero per asset is arithmetically wrong and must never
 * reach staging, where it would be accepted (Accounts validates bounds and
 * existence, not whether a transaction made sense - review 07's lesson).
 */
function finish(
  market: Market,
  state: PlanningState,
  overlay: BalanceOverlay,
  draft: Omit<TransactionPlan, "balanceUpdates">,
): PlanResult {
  for (const [asset, delta] of overlay.netByAsset()) {
    if (delta !== 0n) {
      return reject("PLAN_NOT_CONSERVATIVE", `plan changes total ${asset} by ${delta}; a transaction must only move value`);
    }
  }

  const balanceUpdates = overlay.updates();
  for (const u of balanceUpdates) {
    if (u.availableAfter < 0n || u.lockedAfter < 0n) {
      return reject("PLAN_NOT_CONSERVATIVE", `plan drives user ${u.userId}'s ${u.asset} negative (${u.availableAfter}/${u.lockedAfter})`);
    }
    if (u.availableAfter + u.lockedAfter > state.accounts.limits.maxBalance) {
      return reject("BALANCE_LIMIT_EXCEEDED", `user ${u.userId}'s ${u.asset} would reach ${u.availableAfter + u.lockedAfter}, above the limit`);
    }
  }
  void market;

  return { ok: true, plan: Object.freeze({ ...draft, balanceUpdates: Object.freeze(balanceUpdates) }) };
}

// ---------------------------------------------------------------------------
// Preparation: the only part that touches staging
// ---------------------------------------------------------------------------

export interface PreparedTransaction {
  readonly plan: TransactionPlan;
  readonly stagedBalances: ReturnType<Accounts["stageTrade"]> extends { ok: true; staged: infer S } ? S : never;
  readonly storeBatch: StoreAccepted;
  readonly stagedOrders: StagedOrders;
  readonly stagedBook: StagedBook;
}

export interface PrepareFailed {
  readonly ok: false;
  readonly stage: "accounts" | "store" | "book";
  readonly code: string;
  readonly message: string;
}

export type PrepareResult = { readonly ok: true; readonly prepared: PreparedTransaction } | PrepareFailed;

/**
 * Turn a plan into staged, committable batches.
 *
 * Deliberately has no arithmetic. Every number it passes along was computed by
 * `plan`, so a bug here can only be a wiring bug, not a financial one. Staging
 * order matters: OrderStore before OrderBook, because the book's token is
 * bound to the store's batch and verifies that the store commits first.
 */
export function prepare(state: PlanningState, plan: TransactionPlan): PrepareResult {
  const balances = state.accounts.stageTrade(plan.balanceUpdates);
  if (!balances.ok) return { ok: false, stage: "accounts", code: balances.code, message: balances.message };

  const orders = state.store.stage(plan.orderCreations, plan.orderUpdates);
  if (!orders.ok) return { ok: false, stage: "store", code: orders.code, message: orders.message };

  const book = state.book.stage(plan.bookOperations, orders);
  if (!book.ok) return { ok: false, stage: "book", code: book.code, message: book.message };

  return {
    ok: true,
    prepared: {
      plan,
      stagedBalances: balances.staged as PreparedTransaction["stagedBalances"],
      storeBatch: orders,
      stagedOrders: orders.staged,
      stagedBook: book.staged,
    },
  };
}
