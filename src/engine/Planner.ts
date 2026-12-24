/**
 * The Planner: works out what a command WOULD do, and changes nothing.
 *
 * ── Why planning is separate from applying ──────────────────────
 *
 * A transaction must be decided before any of it is performed. If matching
 * mutated balances as it went, a command that turned out to be invalid
 * halfway through would leave the exchange in a state no rollback could undo.
 * So the Planner reads, computes, and hands back a description.
 *
 * ── Three outcomes, not two ─────────────────────────────────────
 *
 * Review 10 required business rejections and internal faults to stop being
 * the same thing. They now are not:
 *
 *   PlanRejected        the command was legitimately refused - unfunded,
 *                       unknown order, limits. The caller did something the
 *                       exchange declines. Expected; the engine stays usable.
 *   PlanInternalFailure an invariant the Planner relies on does not hold, or
 *                       its own arithmetic came out impossible. Never the
 *                       caller's fault, never an expected outcome. Tier 2:
 *                       nothing was mutated, so the engine remains usable,
 *                       but the condition is reported as a fault.
 *
 * Conflating them hides bugs behind plausible-looking rejections.
 *
 * ── The token question, settled ─────────────────────────────────
 *
 *   plan(...)    -> ResolvedTransaction + PlanContext
 *   prepare(...) -> staged batches and their tokens
 *
 * `plan` performs all arithmetic and touches no staging. The
 * ResolvedTransaction it produces is persistent data: deeply frozen, fully
 * serializable, destined for a write-ahead log. It contains no tokens.
 *
 * The PlanContext is the opposite: runtime-only, never serialized, never part
 * of the plan. It exists to answer one question at preparation time - is the
 * state still the state this plan was computed against?
 *
 * ── Stale plans ─────────────────────────────────────────────────
 *
 * Staging tokens protect the interval between staging and commit. They say
 * nothing about the interval between PLANNING and staging, and review 10
 * showed what fits in that gap: plan an order needing 100 more locked, cancel
 * an unrelated order, apply the cancellation, then prepare the stale plan. It
 * was accepted, leaving 200 locked behind orders requiring 0. Conservation
 * held throughout; the reservation was simply false.
 *
 * `prepare` therefore requires the PlanContext and refuses unless all three
 * component instances are identical, all three revisions are unchanged, and
 * the counters still match. These are runtime preconditions, not WAL data.
 *
 * ── Self-trading is PERMITTED ───────────────────────────────────
 *
 * Stage A allows an account to trade with itself. An earlier version rejected
 * it, which review 10 correctly identified as an unapproved product change.
 * There is no self-trade prevention here. The provisional overlay handles the
 * accounting: both legs land on the same account, in first-touch order, and
 * accumulate rather than overwrite.
 *
 * ── Who receives an over-reservation refund ─────────────────────
 *
 * Exactly one party, and the terminology matters. A sell taker can receive a
 * BETTER EXECUTION PRICE than its limit - that is not a refund, because it
 * never over-reserved: its reserve is denominated in base and is exact at any
 * price. Only a BUY taker over-reserves, because it reserves quote at its own
 * limit and may execute below it. Only a buy taker is refunded. A maker always
 * executes at the price it reserved against.
 *
 * ── Determinism ─────────────────────────────────────────────────
 *
 * No clock, no randomness, no output that depends on iteration order.
 * Identifiers are allocated from counters the Engine passes IN, which keeps
 * the Planner stateless without making it unable to name things.
 */

import type { AssetId, Market, Side } from "../domain/units.js";
import { settle } from "../domain/units.js";
import type {
  PlaceLimitOrderCommand, CancelOrderCommand, CreditBalanceCommand, TradingCommand,
} from "../domain/validate.js";
import type {
  Accounts, BalanceUpdate, BalanceView, SupplyUpdate, UserId, StagedBalances,
} from "../state/Accounts.js";
import type {
  OrderId, OrderRecord, OrderStateAfter, OrderStore, StagedOrders,
} from "../state/OrderStore.js";
import type { BookOperation, OrderBook, StagedBook } from "../state/OrderBook.js";

// ---------------------------------------------------------------------------
// Counters
// ---------------------------------------------------------------------------

/**
 * Identifier counters, owned by the Engine and passed in.
 *
 * Allocating provisional identifiers does not make the Planner stateful: it
 * reads these values, derives the next ones, and returns them. It never holds
 * them between calls.
 */
export interface Counters {
  /** The sequence this transaction will occupy. Every accepted command uses one. */
  readonly nextTransactionSeq: number;
  /** Consumed only by an accepted placement. */
  readonly nextOrderId: number;
  /** One consumed per fill. */
  readonly nextTradeId: number;
}

/** JS integers are exact only to 2^53-1; allocations must stay inside that. */
export const MAX_COUNTER = Number.MAX_SAFE_INTEGER;

// ---------------------------------------------------------------------------
// The resolved transaction - persistent, serializable, token-free
// ---------------------------------------------------------------------------

export type TransactionKind = "credit" | "place" | "cancel";

/** One execution, at the maker's price. */
export interface TradeRecord {
  readonly tradeId: number;
  readonly makerOrderId: OrderId;
  readonly takerOrderId: OrderId;
  readonly buyerUserId: UserId;
  readonly sellerUserId: UserId;
  readonly buyOrderId: OrderId;
  readonly sellOrderId: OrderId;
  /** The MAKER's price. Never the taker's limit. */
  readonly price: bigint;
  readonly quantity: bigint;
  /** settle(price, quantity). */
  readonly quoteAmount: bigint;
}

/**
 * The complete result of one accepted command.
 *
 * Absolute post-transaction values throughout, never deltas. That makes the
 * record self-describing, but note what it does NOT give: absolute values do
 * not by themselves make replay idempotent. Applying this twice would advance
 * counters twice and could re-create an order. Sequence checking and
 * duplicate suppression remain necessary and are the WAL's job, not this
 * type's.
 */
export interface ResolvedTransaction {
  readonly kind: TransactionKind;
  readonly transactionSeq: number;
  /** The sequence that must already be applied. Equals transactionSeq - 1. */
  readonly expectedPredecessorSeq: number;
  readonly userId: UserId;
  /** The complete incoming order record. Null for credit and cancel. */
  readonly acceptedOrder: OrderRecord | null;
  /** Absolute post-transaction state of every pre-existing order touched. */
  readonly orderUpdates: readonly OrderStateAfter[];
  readonly trades: readonly TradeRecord[];
  readonly balanceUpdates: readonly BalanceUpdate[];
  readonly supplyUpdates: readonly SupplyUpdate[];
  readonly createdAccounts: readonly UserId[];
  readonly bookOperations: readonly BookOperation[];
  /** Counter values once this transaction has been applied. */
  readonly countersAfter: Counters;
  readonly executedQty: bigint;
  readonly restingQty: bigint;
  /**
   * Quote returned to a BUY taker that reserved at its limit and executed
   * below it. Never a sell taker's better execution price, which is not a
   * refund because nothing was over-reserved.
   */
  readonly overReservationRefund: bigint;
}

// ---------------------------------------------------------------------------
// The runtime context - never serialized, never part of the plan
// ---------------------------------------------------------------------------

/**
 * Proof of what a plan was computed against.
 *
 * Holds the component instances themselves plus the revision each was at.
 * `prepare` refuses a plan whose context no longer matches, which closes the
 * plan-to-stage window that staging tokens leave open.
 */
export class PlanContext {
  /**
   * The exact transaction this context was produced for.
   *
   * Private and compared by identity. Review 11 found that a context proving
   * the state had not moved proved nothing about WHICH transaction it
   * belonged to: two plans made against one state share identical instances,
   * revisions and counters, so either context accepted either transaction. A
   * 1 BTC plan's context authorised a 50 BTC transaction.
   *
   * The link runs one way only. The context points at the transaction; the
   * transaction knows nothing of the context, so the persistent record stays
   * free of runtime state.
   */
  readonly #transaction: ResolvedTransaction;

  public constructor(
    transaction: ResolvedTransaction,
    public readonly accounts: Accounts,
    public readonly store: OrderStore,
    public readonly book: OrderBook,
    public readonly accountsRevision: number,
    public readonly storeRevision: number,
    public readonly bookRevision: number,
    public readonly counters: Counters,
  ) {
    this.#transaction = transaction;
    Object.freeze(this);
  }

  /** Identity, not equality: only the very object planned alongside it. */
  public isFor(transaction: ResolvedTransaction): boolean {
    return this.#transaction === transaction;
  }
}

export type PlanRejectionCode =
  | "INSUFFICIENT_BALANCE"
  | "UNKNOWN_ACCOUNT"
  | "UNKNOWN_ORDER"
  | "DUPLICATE_ORDER_ID"
  | "NOT_ORDER_OWNER"
  | "ORDER_NOT_CANCELLABLE"
  | "NOTIONAL_LIMIT_EXCEEDED"
  | "BALANCE_LIMIT_EXCEEDED"
  | "SUPPLY_LIMIT_EXCEEDED"
  | "COUNTER_EXHAUSTED"
  | "REVISION_EXHAUSTED";

/** The command was legitimately refused. Expected; the engine stays usable. */
export interface PlanRejected {
  readonly ok: false;
  readonly fault: false;
  readonly code: PlanRejectionCode;
  readonly message: string;
}

export type PlanFaultCode =
  | "BOOK_REFERENCES_UNKNOWN_ORDER"
  | "PLAN_NOT_CONSERVATIVE"
  | "NEGATIVE_BALANCE_PLANNED"
  | "EXECUTION_OUTSIDE_LIMIT";

/**
 * An invariant the Planner relies on does not hold. Not a business outcome and
 * never the caller's fault. Nothing was mutated, so this is tier 2.
 */
export interface PlanInternalFailure {
  readonly ok: false;
  readonly fault: true;
  readonly code: PlanFaultCode;
  readonly message: string;
}

export interface PlanAccepted {
  readonly ok: true;
  readonly transaction: ResolvedTransaction;
  /** Runtime only. Hand it to `prepare`; never serialize it. */
  readonly context: PlanContext;
}

export type PlanResult = PlanAccepted | PlanRejected | PlanInternalFailure;

export interface PlanningState {
  readonly accounts: Accounts;
  readonly store: OrderStore;
  readonly book: OrderBook;
}

// ---------------------------------------------------------------------------
// Deep immutability
// ---------------------------------------------------------------------------

/**
 * Freeze an object graph.
 *
 * TypeScript's `readonly` is erased at runtime and guarantees nothing once the
 * value has left the compiler. Review 10 showed what that cost: the previous
 * plan was shallowly frozen, so `plan.balanceUpdates[0].availableAfter = ...`
 * and `plan.bookOperations.push(...)` both succeeded. The values staged,
 * committed, returned and eventually logged could diverge by ordinary
 * assignment.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    deepFreeze((value as unknown as Record<string, unknown>)[key]);
  }
  return value;
}

// ---------------------------------------------------------------------------
// The provisional balance overlay
// ---------------------------------------------------------------------------

/**
 * Copy-on-read balances for one transaction, keyed `userId|asset`.
 *
 * This is what makes self-trading work. When both legs of a fill land on the
 * same account, each read sees the effect of every write before it, so the
 * legs accumulate instead of the second overwriting the first. The same
 * mechanism handles one maker filled twice in a sweep.
 */
class BalanceOverlay {
  readonly #accounts: Accounts;
  readonly #touched = new Map<string, { available: bigint; locked: bigint }>();
  readonly #order: string[] = [];

  public constructor(accounts: Accounts) { this.#accounts = accounts; }

  static #key(userId: UserId, asset: AssetId): string { return `${userId}|${asset}`; }

  public get(userId: UserId, asset: AssetId): BalanceView {
    const b = this.#mutable(userId, asset);
    return { available: b.available, locked: b.locked };
  }

  public lock(userId: UserId, asset: AssetId, amount: bigint): void {
    const b = this.#mutable(userId, asset);
    b.available -= amount; b.locked += amount;
  }

  public release(userId: UserId, asset: AssetId, amount: bigint): void {
    const b = this.#mutable(userId, asset);
    b.locked -= amount; b.available += amount;
  }

  public spendLocked(userId: UserId, asset: AssetId, amount: bigint): void {
    this.#mutable(userId, asset).locked -= amount;
  }

  public receive(userId: UserId, asset: AssetId, amount: bigint): void {
    this.#mutable(userId, asset).available += amount;
  }

  #mutable(userId: UserId, asset: AssetId): { available: bigint; locked: bigint } {
    const key = BalanceOverlay.#key(userId, asset);
    let entry = this.#touched.get(key);
    if (entry === undefined) {
      const a = this.#accounts.balanceOf(userId, asset);
      entry = { available: a.available, locked: a.locked };
      this.#touched.set(key, entry);
      this.#order.push(key);
    }
    return entry;
  }

  #split(key: string): { userId: UserId; asset: AssetId } {
    const sep = key.indexOf("|");
    return { userId: Number(key.slice(0, sep)), asset: key.slice(sep + 1) };
  }

  /** Absolute post-transaction values, first-touch order, unchanged omitted. */
  public updates(): BalanceUpdate[] {
    const out: BalanceUpdate[] = [];
    for (const key of this.#order) {
      const b = this.#touched.get(key) as { available: bigint; locked: bigint };
      const { userId, asset } = this.#split(key);
      const before = this.#accounts.balanceOf(userId, asset);
      if (b.available === before.available && b.locked === before.locked) continue;
      out.push({ userId, asset, availableAfter: b.available, lockedAfter: b.locked });
    }
    return out;
  }

  /** Per-asset net change. Zero for every asset, or the plan is wrong. */
  public netByAsset(): Map<AssetId, bigint> {
    const net = new Map<AssetId, bigint>();
    for (const key of this.#order) {
      const b = this.#touched.get(key) as { available: bigint; locked: bigint };
      const { userId, asset } = this.#split(key);
      const before = this.#accounts.balanceOf(userId, asset);
      net.set(asset, (net.get(asset) ?? 0n) + (b.available + b.locked) - (before.available + before.locked));
    }
    return net;
  }
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

const reject = (code: PlanRejectionCode, message: string): PlanRejected =>
  ({ ok: false, fault: false, code, message });
const fault = (code: PlanFaultCode, message: string): PlanInternalFailure =>
  ({ ok: false, fault: true, code, message });

function crosses(side: Side, limitPrice: bigint, restingPrice: bigint): boolean {
  return side === "buy" ? restingPrice <= limitPrice : restingPrice >= limitPrice;
}

function checkCounterHeadroom(counters: Counters, orderIds: number, tradeIds: number): PlanRejected | null {
  if (counters.nextTransactionSeq >= MAX_COUNTER) {
    return reject("COUNTER_EXHAUSTED", `transaction sequence has reached ${MAX_COUNTER}`);
  }
  if (counters.nextOrderId + orderIds > MAX_COUNTER) {
    return reject("COUNTER_EXHAUSTED", `allocating ${orderIds} order id(s) would exceed ${MAX_COUNTER}`);
  }
  if (counters.nextTradeId + tradeIds > MAX_COUNTER) {
    return reject("COUNTER_EXHAUSTED", `allocating ${tradeIds} trade id(s) would exceed ${MAX_COUNTER}`);
  }
  return null;
}

function checkRevisionHeadroom(state: PlanningState): PlanRejected | null {
  // The components' own configured bounds, not a hardcoded constant. Note that
  // passing these checks does NOT guarantee staging will succeed - `prepare`
  // validates again against the state as it then is.
  if (state.accounts.revision >= state.accounts.limits.maxRevision) {
    return reject("REVISION_EXHAUSTED", "Accounts revision counter is exhausted");
  }
  if (state.store.revision >= state.store.limits.maxRevision) {
    return reject("REVISION_EXHAUSTED", "OrderStore revision counter is exhausted");
  }
  if (state.book.revision >= state.book.limits.maxRevision) {
    return reject("REVISION_EXHAUSTED", "OrderBook revision counter is exhausted");
  }
  return null;
}

function contextFor(state: PlanningState, transaction: ResolvedTransaction, counters: Counters): PlanContext {
  return new PlanContext(
    transaction, state.accounts, state.store, state.book,
    state.accounts.revision, state.store.revision, state.book.revision, counters,
  );
}

/** Plan a trading command: place or cancel. */
export function plan(
  market: Market,
  state: PlanningState,
  command: TradingCommand,
  counters: Counters,
): PlanResult {
  const rev = checkRevisionHeadroom(state);
  if (rev !== null) return rev;
  return command.kind === "place"
    ? planPlace(market, state, command, counters)
    : planCancel(market, state, command, counters);
}

/**
 * Plan an administrative credit. Structurally separate from trading.
 *
 * Takes no Market: Accounts already holds one and validates the asset against
 * it, so a second copy here would be a second source of truth.
 */
export function planCredit(
  state: PlanningState,
  command: CreditBalanceCommand,
  counters: Counters,
): PlanResult {
  const rev = checkRevisionHeadroom(state);
  if (rev !== null) return rev;
  const head = checkCounterHeadroom(counters, 0, 0);
  if (head !== null) return head;

  // Credit is planned by asking Accounts what its intent-based staging would
  // produce, then NOT committing. That keeps stageCredit the single authority
  // on credit semantics - review 07's split exists precisely so credit cannot
  // be expressed as a balance rewrite - while still yielding a plan. `prepare`
  // re-stages the same intent and checks the results agree exactly.
  const staged = state.accounts.stageCredit({
    userId: command.userId, asset: command.asset, amount: command.amount,
  });
  if (!staged.ok) {
    const code: PlanRejectionCode =
      staged.code === "SUPPLY_LIMIT_EXCEEDED" ? "SUPPLY_LIMIT_EXCEEDED"
      : staged.code === "BALANCE_LIMIT_EXCEEDED" ? "BALANCE_LIMIT_EXCEEDED"
      : staged.code === "REVISION_EXHAUSTED" ? "REVISION_EXHAUSTED"
      : "INSUFFICIENT_BALANCE";
    return reject(code, staged.message);
  }

  const transaction = deepFreeze({
      kind: "credit" as const,
      transactionSeq: counters.nextTransactionSeq,
      expectedPredecessorSeq: counters.nextTransactionSeq - 1,
      userId: command.userId,
      acceptedOrder: null,
      orderUpdates: [],
      trades: [],
      balanceUpdates: staged.balancesAfter.map((b) => ({ ...b })),
      supplyUpdates: staged.supplyAfter.map((s) => ({ ...s })),
      createdAccounts: [...staged.createdAccounts],
      bookOperations: [],
      countersAfter: {
        nextTransactionSeq: counters.nextTransactionSeq + 1,
        nextOrderId: counters.nextOrderId,
        nextTradeId: counters.nextTradeId,
      },
      executedQty: 0n,
      restingQty: 0n,
      overReservationRefund: 0n,
  });
  return { ok: true, transaction, context: contextFor(state, transaction, counters) };
}

function planPlace(
  market: Market,
  state: PlanningState,
  command: PlaceLimitOrderCommand,
  counters: Counters,
): PlanResult {
  const { userId, side, price: limitPrice, quantity } = command;

  // An account must exist before it can trade. Relying on zero balances would
  // reject with INSUFFICIENT_BALANCE, which misdescribes the problem.
  if (!state.accounts.exists(userId)) {
    return reject("UNKNOWN_ACCOUNT", `user ${userId} has no account`);
  }

  const newOrderId = counters.nextOrderId;
  if (state.store.has(newOrderId)) {
    return reject("DUPLICATE_ORDER_ID", `order id ${newOrderId} is already in use`);
  }

  const overlay = new BalanceOverlay(state.accounts);

  // ── 1. Reserve the worst case, before looking at the book ──
  const spendAsset: AssetId = side === "buy" ? market.quote : market.base;
  const reserve = side === "buy" ? settle(market, limitPrice, quantity) : quantity;

  // The notional bound is denominated in QUOTE units, so it applies only to a
  // quote reserve. Review 10 found the previous version comparing a base-unit
  // sell reserve against it, which wrongly rejected a funded sell in a market
  // with baseDecimals 18. Restricted to buys, where it is dimensionally
  // meaningful - and where it is also unreachable for validated input, since
  // settle(maxAlignedPrice, maxAlignedQuantity) === maxNotional exactly. It
  // stays as a tier-2 guard against validation and market construction
  // drifting apart.
  if (side === "buy" && reserve > market.maxNotional) {
    return reject("NOTIONAL_LIMIT_EXCEEDED", `quote reserve ${reserve} exceeds the market's maximum notional ${market.maxNotional}`);
  }

  if (overlay.get(userId, spendAsset).available < reserve) {
    return reject(
      "INSUFFICIENT_BALANCE",
      `user ${userId} needs ${reserve} ${spendAsset} available but holds ${overlay.get(userId, spendAsset).available}`,
    );
  }
  overlay.lock(userId, spendAsset, reserve);

  // ── 2. Match, lazily, best price first ──
  const oppositeSide: Side = side === "buy" ? "sell" : "buy";
  const best = side === "buy" ? state.book.bestAsk() : state.book.bestBid();

  const trades: TradeRecord[] = [];
  const orderUpdates: OrderStateAfter[] = [];
  const bookOperations: BookOperation[] = [];
  let remaining = quantity;
  let quotePaid = 0n;
  let nextTradeId = counters.nextTradeId;

  if (best !== null && crosses(side, limitPrice, best)) {
    for (const entry of state.book.walk(oppositeSide)) {
      if (remaining === 0n) break;
      if (!crosses(side, limitPrice, entry.price)) break;

      const maker = state.store.view(entry.orderId);
      if (maker === undefined) {
        return fault("BOOK_REFERENCES_UNKNOWN_ORDER", `book references order ${entry.orderId}, which OrderStore does not hold`);
      }

      // Self-trading is permitted. maker.userId === userId is an ordinary
      // case: the overlay accumulates both legs on the one account.

      const execQty = remaining < maker.openQty ? remaining : maker.openQty;
      const execPrice = maker.price;
      const quoteAmount = settle(market, execPrice, execQty);

      if (side === "buy") {
        overlay.spendLocked(userId, market.quote, quoteAmount);
        overlay.receive(userId, market.base, execQty);
        overlay.spendLocked(maker.userId, market.base, execQty);
        overlay.receive(maker.userId, market.quote, quoteAmount);
      } else {
        overlay.spendLocked(userId, market.base, execQty);
        overlay.receive(userId, market.quote, quoteAmount);
        overlay.spendLocked(maker.userId, market.quote, quoteAmount);
        overlay.receive(maker.userId, market.base, execQty);
      }

      if (nextTradeId >= MAX_COUNTER) {
        return reject("COUNTER_EXHAUSTED", `trade id counter reached ${MAX_COUNTER} mid-transaction`);
      }
      trades.push({
        tradeId: nextTradeId++,
        makerOrderId: maker.orderId,
        takerOrderId: newOrderId,
        buyerUserId: side === "buy" ? userId : maker.userId,
        sellerUserId: side === "buy" ? maker.userId : userId,
        buyOrderId: side === "buy" ? newOrderId : maker.orderId,
        sellOrderId: side === "buy" ? maker.orderId : newOrderId,
        price: execPrice,
        quantity: execQty,
        quoteAmount,
      });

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

  const head = checkCounterHeadroom(counters, 1, trades.length);
  if (head !== null) return head;

  // ── 3. Refund the buy taker's over-reservation ──
  let refund = 0n;
  if (side === "buy" && executedQty > 0n) {
    refund = settle(market, limitPrice, executedQty) - quotePaid;
    if (refund < 0n) {
      return fault("EXECUTION_OUTSIDE_LIMIT", `refund ${refund} is negative: a fill executed above the taker's limit`);
    }
    if (refund > 0n) overlay.release(userId, market.quote, refund);
  }

  // ── 4. The complete incoming order record ──
  const acceptedOrder: OrderRecord = {
    orderId: newOrderId,
    userId,
    side,
    price: limitPrice,
    originalQty: quantity,
    openQty: remaining,
    executedQty,
    cancelledQty: 0n,
    status: remaining === 0n ? "FILLED" : executedQty > 0n ? "PARTIALLY_FILLED" : "OPEN",
  };
  if (remaining > 0n) {
    bookOperations.push({ kind: "insert", orderId: newOrderId, side, price: limitPrice, openQty: remaining });
  }

  return finish(state, overlay, {
    kind: "place",
    transactionSeq: counters.nextTransactionSeq,
    expectedPredecessorSeq: counters.nextTransactionSeq - 1,
    userId,
    acceptedOrder,
    orderUpdates,
    trades,
    supplyUpdates: [],
    createdAccounts: [],
    bookOperations,
    countersAfter: {
      nextTransactionSeq: counters.nextTransactionSeq + 1,
      nextOrderId: counters.nextOrderId + 1,
      nextTradeId,
    },
    executedQty,
    restingQty: remaining,
    overReservationRefund: refund,
  }, counters);
}

function planCancel(
  market: Market,
  state: PlanningState,
  command: CancelOrderCommand,
  counters: Counters,
): PlanResult {
  const { userId, orderId } = command;
  const head = checkCounterHeadroom(counters, 0, 0);
  if (head !== null) return head;

  const order = state.store.view(orderId);
  if (order === undefined) return reject("UNKNOWN_ORDER", `no cancellable order ${orderId} for user ${userId}`);
  if (order.userId !== userId) {
    // The code distinguishes these cases internally. The MESSAGE does not, but
    // that is not a confidentiality guarantee: the codes are externally
    // visible, so a caller can still tell existence from ownership. Hiding it
    // properly is an API-surface decision, deferred to the HTTP layer.
    return reject("NOT_ORDER_OWNER", `no cancellable order ${orderId} for user ${userId}`);
  }
  if (order.openQty === 0n) {
    return reject("ORDER_NOT_CANCELLABLE", `order ${orderId} is ${order.status} and has nothing open to cancel`);
  }

  const overlay = new BalanceOverlay(state.accounts);
  const asset: AssetId = order.side === "buy" ? market.quote : market.base;
  const held = order.side === "buy" ? settle(market, order.price, order.openQty) : order.openQty;
  overlay.release(userId, asset, held);

  return finish(state, overlay, {
    kind: "cancel",
    transactionSeq: counters.nextTransactionSeq,
    expectedPredecessorSeq: counters.nextTransactionSeq - 1,
    userId,
    acceptedOrder: null,
    orderUpdates: [{
      orderId,
      executedQty: order.executedQty,
      openQty: 0n,
      cancelledQty: order.cancelledQty + order.openQty,
      status: "CANCELLED",
    }],
    trades: [],
    supplyUpdates: [],
    createdAccounts: [],
    bookOperations: [{ kind: "remove", orderId }],
    countersAfter: {
      nextTransactionSeq: counters.nextTransactionSeq + 1,
      nextOrderId: counters.nextOrderId,
      nextTradeId: counters.nextTradeId,
    },
    executedQty: 0n,
    restingQty: 0n,
    overReservationRefund: 0n,
  }, counters);
}

function finish(
  state: PlanningState,
  overlay: BalanceOverlay,
  draft: Omit<ResolvedTransaction, "balanceUpdates">,
  counters: Counters,
): PlanResult {
  // Conservation and sign checks are FAULTS, not rejections: the caller cannot
  // cause them, and if one fires the Planner's own arithmetic is wrong.
  for (const [asset, delta] of overlay.netByAsset()) {
    if (delta !== 0n) {
      return fault("PLAN_NOT_CONSERVATIVE", `plan changes total ${asset} by ${delta}; a transaction must only move value`);
    }
  }

  const balanceUpdates = overlay.updates();
  for (const u of balanceUpdates) {
    if (u.availableAfter < 0n || u.lockedAfter < 0n) {
      return fault("NEGATIVE_BALANCE_PLANNED", `plan drives user ${u.userId}'s ${u.asset} negative (${u.availableAfter}/${u.lockedAfter})`);
    }
    // This one IS a rejection: a legitimate transaction can be refused because
    // a participant would exceed the balance cap.
    if (u.availableAfter + u.lockedAfter > state.accounts.limits.maxBalance) {
      return reject("BALANCE_LIMIT_EXCEEDED", `user ${u.userId}'s ${u.asset} would reach ${u.availableAfter + u.lockedAfter}, above the limit`);
    }
  }

  const transaction = deepFreeze({ ...draft, balanceUpdates }) as ResolvedTransaction;
  return { ok: true, transaction, context: contextFor(state, transaction, counters) };
}

// ---------------------------------------------------------------------------
// Preparation: the only part that touches staging
// ---------------------------------------------------------------------------

export interface PreparedTransaction {
  readonly transaction: ResolvedTransaction;
  readonly stagedBalances: StagedBalances;
  /** Null when the transaction stages no orders, as an admin credit does. */
  readonly stagedOrders: StagedOrders | null;
  /** Null when the transaction touches no price level. */
  readonly stagedBook: StagedBook | null;
}

export interface PrepareFailed {
  readonly ok: false;
  readonly stage: "context" | "accounts" | "store" | "book";
  readonly code: string;
  readonly message: string;
}

export type PrepareResult =
  | { readonly ok: true; readonly prepared: PreparedTransaction }
  | PrepareFailed;

/**
 * Turn a resolved transaction into staged, committable batches.
 *
 * Has no arithmetic: every number it passes along was computed by `plan`, so a
 * bug here can only be a wiring bug. Staging order matters - OrderStore before
 * OrderBook, because the book's token is bound to the store's batch and
 * verifies at commit that the store committed first.
 */
export function prepare(
  state: PlanningState,
  accepted: PlanAccepted,
  counters: Counters,
): PrepareResult {
  const { transaction, context } = accepted;
  // ── The staleness gate ──
  //
  // Everything below was computed against a specific state. If any of it has
  // moved, the absolute values in this transaction describe a world that no
  // longer exists - and they will still conserve, still stage, and still be
  // wrong.
  const stale = (what: string): PrepareFailed =>
    ({ ok: false, stage: "context", code: "STALE_PLAN", message: `plan was computed against a different ${what}` });

  // Identity first: everything below is about whether the WORLD moved, and
  // none of it matters if this context never described this transaction.
  if (!context.isFor(transaction)) {
    return { ok: false, stage: "context", code: "CONTEXT_MISMATCH", message: "the context was produced for a different transaction" };
  }
  if (context.accounts !== state.accounts) return stale("Accounts instance");
  if (context.store !== state.store) return stale("OrderStore instance");
  if (context.book !== state.book) return stale("OrderBook instance");
  if (context.accountsRevision !== state.accounts.revision) return stale(`Accounts revision (planned at ${context.accountsRevision}, now ${state.accounts.revision})`);
  if (context.storeRevision !== state.store.revision) return stale(`OrderStore revision (planned at ${context.storeRevision}, now ${state.store.revision})`);
  if (context.bookRevision !== state.book.revision) return stale(`OrderBook revision (planned at ${context.bookRevision}, now ${state.book.revision})`);
  if (context.counters.nextTransactionSeq !== counters.nextTransactionSeq
    || context.counters.nextOrderId !== counters.nextOrderId
    || context.counters.nextTradeId !== counters.nextTradeId) {
    return stale("counter set");
  }

  // ── Balances ──
  let balances;
  if (transaction.kind === "credit") {
    // Re-stage the ORIGINAL INTENT, so stageCredit's guarantees apply rather
    // than being re-expressed as a balance rewrite - then check the staged
    // result agrees with the plan exactly.
    const bu = transaction.balanceUpdates[0];
    const su = transaction.supplyUpdates[0];
    if (bu === undefined || su === undefined) {
      return { ok: false, stage: "accounts", code: "MALFORMED_CREDIT_PLAN", message: "a credit transaction must carry one balance and one supply update" };
    }
    const before = state.accounts.balanceOf(bu.userId, bu.asset);
    const amount = (bu.availableAfter + bu.lockedAfter) - (before.available + before.locked);
    balances = state.accounts.stageCredit({ userId: bu.userId, asset: bu.asset, amount });
    if (balances.ok) {
      const agree =
        balances.balancesAfter.length === transaction.balanceUpdates.length &&
        balances.supplyAfter.length === transaction.supplyUpdates.length &&
        balances.createdAccounts.length === transaction.createdAccounts.length &&
        balances.balancesAfter.every((b, i) => {
          const t = transaction.balanceUpdates[i];
          return t !== undefined && b.userId === t.userId && b.asset === t.asset
            && b.availableAfter === t.availableAfter && b.lockedAfter === t.lockedAfter;
        }) &&
        balances.supplyAfter.every((s, i) => {
          const t = transaction.supplyUpdates[i];
          return t !== undefined && s.asset === t.asset && s.supplyAfter === t.supplyAfter;
        }) &&
        balances.createdAccounts.every((u, i) => u === transaction.createdAccounts[i]);
      if (!agree) {
        return { ok: false, stage: "accounts", code: "CREDIT_PLAN_DISAGREES", message: "re-staging the credit intent produced a different result from the plan" };
      }
    }
  } else {
    balances = state.accounts.stageTrade(transaction.balanceUpdates);
  }
  if (!balances.ok) return { ok: false, stage: "accounts", code: balances.code, message: balances.message };

  // ── Orders ──
  const creations = transaction.acceptedOrder === null ? [] : [transaction.acceptedOrder];
  if (creations.length === 0 && transaction.orderUpdates.length === 0) {
    return {
      ok: true,
      prepared: { transaction, stagedBalances: balances.staged, stagedOrders: null, stagedBook: null },
    };
  }
  const orders = state.store.stage(creations, transaction.orderUpdates);
  if (!orders.ok) return { ok: false, stage: "store", code: orders.code, message: orders.message };

  // ── Book ──
  //
  // Staged UNCONDITIONALLY once any order record changed, even when no book
  // operations were supplied. Review 11 found the hole: skipping on an empty
  // operation list let a malformed transaction create a live resting order
  // with no insert, which OrderStore accepted and the book never saw. The
  // order existed, was OPEN with its quantity outstanding, and was absent
  // from the book - caught only by a diagnostic invariant run afterwards.
  //
  // The book's two-directional check is precisely the right place to catch
  // this: every projected record that must rest needs an operation, and an
  // empty list supplies none. An administrative credit still skips both
  // components, because it changes no order record at all.
  const book = state.book.stage(transaction.bookOperations, orders.staged);
  if (!book.ok) return { ok: false, stage: "book", code: book.code, message: book.message };

  return {
    ok: true,
    prepared: { transaction, stagedBalances: balances.staged, stagedOrders: orders.staged, stagedBook: book.staged },
  };
}
