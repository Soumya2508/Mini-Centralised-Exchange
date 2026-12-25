/**
 * The exchange engine: one sequential, in-memory, non-durable matching engine.
 *
 * ── What it owns ────────────────────────────────────────────────
 *
 * Accounts, OrderStore and OrderBook, privately. None of them is reachable
 * through the public API, and neither is any staging token: a caller gets
 * resolved transactions and read-only views, never a handle it could commit.
 *
 * It also owns the three counters, because identity has to be allocated
 * somewhere and the Planner is deliberately stateless. The Engine reads them,
 * passes them into planning, and advances them only once application has
 * succeeded - so a rejected command consumes no order id.
 *
 * ── The execution path ──────────────────────────────────────────
 *
 *   validate -> plan -> prepare -> | -> commit accounts -> store -> book
 *   (pure)     (pure)   (stages)   |
 *                                  +-- everything left of this line is
 *                                      reversible by discarding; everything
 *                                      right of it is not.
 *
 * All expected validation finishes before the line. Nothing crosses it that
 * has not already been checked against the state as it is at that instant -
 * that is what PlanContext is for.
 *
 * Synchronous throughout. No await, no network, no filesystem, no database in
 * the critical section. Not because those are slow, but because an await is a
 * place where another command could interleave, and this engine's correctness
 * rests on there being no such place.
 *
 * ── Failure policy ──────────────────────────────────────────────
 *
 * | what happened | state | engine |
 * |---|---|---|
 * | business rejection | untouched; no id consumed | usable |
 * | internal fault before application | untouched | usable, fault reported |
 * | anything thrown once application began | partially applied | POISONED |
 *
 * Poisoned means: `execute` and `executeAdmin` refuse, and so does every
 * ordinary authoritative read, because the state no longer satisfies the
 * invariants those reads implicitly promise. Only `diagnosticSnapshot()` and
 * `checkInvariants()` remain, and both say plainly that what they return may
 * be inconsistent.
 *
 * No rollback is claimed. There is none to claim.
 */

import { createMarket, settle, snapshotPlainObject, type Market, type Side } from "../domain/units.js";
import { validateTradingCommand, validateAdminCommand } from "../domain/validate.js";
import { Accounts, type BalanceView, type UserId } from "../state/Accounts.js";
import { OrderStore, type OrderId, type OrderRecord } from "../state/OrderStore.js";
import { OrderBook, type LevelView } from "../state/OrderBook.js";
import {
  plan,
  planCredit,
  prepare,
  type Counters,
  type ResolvedTransaction,
  PlanContext,
  type PreparedTransaction,
} from "./Planner.js";
import { checkApplyFault } from "./faults.js";
import { reachCrash } from "../wal/crashpoints.js";

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

export interface ExecutionAccepted {
  readonly ok: true;
  readonly transaction: ResolvedTransaction;
}

/** The command was legitimately refused. Nothing changed; nothing consumed. */
export interface ExecutionRejected {
  readonly ok: false;
  readonly kind: "rejected";
  readonly code: string;
  readonly message: string;
}

/** A fault before application. Nothing changed; the engine is still usable. */
export interface ExecutionInternalFailure {
  readonly ok: false;
  readonly kind: "internal";
  readonly code: string;
  readonly message: string;
}

/** The engine is poisoned and will not act. */
export interface ExecutionRefused {
  readonly ok: false;
  readonly kind: "poisoned";
  readonly code: "ENGINE_POISONED";
  readonly message: string;
}

/**
 * A decision that has been planned, validated and staged but NOT applied.
 *
 * Opaque by design: it exposes the transaction (which a caller must log) and
 * nothing else. The staged tokens live in a module-private map keyed by this
 * handle, so a caller cannot reach into them, hand them to another engine, or
 * serialize them by accident. Runtime tokens must never become part of the
 * persistent record.
 */
export interface PreparedDecision {
  readonly transaction: ResolvedTransaction;
}

/** Everything a checkpoint has to carry to rebuild an engine. */
export interface RestoredState {
  readonly accounts: ReadonlyArray<{
    readonly userId: UserId; readonly asset: string;
    readonly available: bigint; readonly locked: bigint;
  }>;
  readonly supply: ReadonlyArray<{ readonly asset: string; readonly supply: bigint }>;
  /** Every order ever created, terminal ones included. */
  readonly orders: readonly OrderRecord[];
  readonly counters: Counters;
}

export type DecisionOutcome =
  | { readonly ok: true; readonly decision: PreparedDecision }
  | { readonly ok: false; readonly kind: "rejected"; readonly code: string; readonly message: string }
  | { readonly ok: false; readonly kind: "internal"; readonly code: string; readonly message: string };

/**
 * Does this recorded transaction allocate identifiers exactly where the engine
 * is now?
 *
 * The codec checks relationships WITHIN a record. That is not enough: review
 * 15 reproduced a checksummed credit whose `countersAfter` advanced
 * `nextOrderId` from 1 to 500 and `nextTradeId` from 1 to 900. Every
 * row-local rule held, every final invariant passed, and recovery accepted
 * it - the next order placed then received id 500, with 499 identifiers
 * silently skipped. Nothing about a credit constrains those counters inside
 * its own record, so the constraint has to come from the engine's current
 * state.
 *
 * Returns null when the progression is correct, or a message describing the
 * first discrepancy.
 */
function checkIdentifierProgression(transaction: ResolvedTransaction, counters: Counters): string | null {
  const after = transaction.countersAfter;

  // ── Transaction sequence ──
  if (transaction.transactionSeq !== counters.nextTransactionSeq) {
    return `recorded transaction ${transaction.transactionSeq} does not follow the engine's next sequence ${counters.nextTransactionSeq}`;
  }
  if (transaction.expectedPredecessorSeq !== counters.nextTransactionSeq - 1) {
    return `recorded predecessor ${transaction.expectedPredecessorSeq} does not match the applied sequence ${counters.nextTransactionSeq - 1}`;
  }
  if (after.nextTransactionSeq !== counters.nextTransactionSeq + 1) {
    return `countersAfter.nextTransactionSeq ${after.nextTransactionSeq} must advance by exactly one from ${counters.nextTransactionSeq}`;
  }

  // ── Order identifiers ──
  //
  // A placement consumes exactly one, at the current value. Anything else -
  // a credit, a cancellation - consumes none, so the counter must be
  // untouched.
  if (transaction.acceptedOrder !== null) {
    if (transaction.acceptedOrder.orderId !== counters.nextOrderId) {
      return `recorded order id ${transaction.acceptedOrder.orderId} is not the engine's next order id ${counters.nextOrderId}`;
    }
    if (after.nextOrderId !== counters.nextOrderId + 1) {
      return `countersAfter.nextOrderId ${after.nextOrderId} must advance by exactly one from ${counters.nextOrderId}`;
    }
  } else if (after.nextOrderId !== counters.nextOrderId) {
    return `a ${transaction.kind} transaction allocates no order id, but countersAfter.nextOrderId moved from ${counters.nextOrderId} to ${after.nextOrderId}`;
  }

  // ── Trade identifiers ──
  //
  // One per fill, starting at the current value and contiguous. A
  // transaction with no fills must leave the counter alone.
  if (transaction.trades.length > 0) {
    const first = transaction.trades[0] as { tradeId: number };
    if (first.tradeId !== counters.nextTradeId) {
      return `recorded first trade id ${first.tradeId} is not the engine's next trade id ${counters.nextTradeId}`;
    }
    for (let i = 0; i < transaction.trades.length; i++) {
      const t = transaction.trades[i] as { tradeId: number };
      if (t.tradeId !== counters.nextTradeId + i) {
        return `recorded trade ids are not contiguous from ${counters.nextTradeId}: entry ${i} is ${t.tradeId}`;
      }
    }
    if (after.nextTradeId !== counters.nextTradeId + transaction.trades.length) {
      return `countersAfter.nextTradeId ${after.nextTradeId} does not account for ${transaction.trades.length} trade(s) from ${counters.nextTradeId}`;
    }
  } else if (after.nextTradeId !== counters.nextTradeId) {
    return `a transaction with no trades must not move countersAfter.nextTradeId, but it went from ${counters.nextTradeId} to ${after.nextTradeId}`;
  }

  // ── Headroom ──
  //
  // Every counter is a JS number used as an integer. Past 2^53 an increment
  // can silently fail to change the value, so the exchange must stop long
  // before that rather than discover it mid-transaction.
  for (const [name, value] of [
    ["nextTransactionSeq", after.nextTransactionSeq],
    ["nextOrderId", after.nextOrderId],
    ["nextTradeId", after.nextTradeId],
  ] as const) {
    if (!Number.isSafeInteger(value) || value >= Number.MAX_SAFE_INTEGER) {
      return `countersAfter.${name} is ${value}, at or beyond the safe-integer limit; identifiers can no longer be allocated reliably`;
    }
  }

  return null;
}

/** Handle -> staged work. Private to this module; single use. */
const PREPARED = new WeakMap<PreparedDecision, { engine: ExchangeEngine; prepared: PreparedTransaction }>();

export type ExecutionOutcome =
  | ExecutionAccepted | ExecutionRejected | ExecutionInternalFailure | ExecutionRefused;

export type ApplyStep = "accounts" | "store" | "book" | "counters";

/**
 * What poisoned the engine, and how far application had got.
 *
 * `completed` lists the steps that finished, which is the question forensics
 * actually asks. A single "phase" field could not answer it: recording
 * "accounts" left it ambiguous whether the accounts commit had failed or had
 * succeeded and the next step failed.
 */
export interface PoisonRecord {
  readonly transactionSeq: number;
  readonly completed: readonly ApplyStep[];
  /** The step that was being attempted when it threw. */
  readonly failedAt: ApplyStep;
  readonly message: string;
}

export interface DiagnosticSnapshot {
  /** Always true in this type: a snapshot is only meaningful as a warning. */
  readonly potentiallyInconsistent: boolean;
  readonly poisoned: boolean;
  readonly poison: PoisonRecord | null;
  readonly counters: Counters;
  readonly accountsFingerprint: string;
  readonly storeFingerprint: string;
  readonly bookFingerprint: string;
  readonly accountCount: number;
  readonly orderCount: number;
  readonly restingCount: number;
  readonly invariantFailures: readonly string[];
}

export class EnginePoisonedError extends Error {
  constructor(message: string) { super(message); this.name = "EnginePoisonedError"; }
}

// ---------------------------------------------------------------------------
// Initial counters
// ---------------------------------------------------------------------------

const COUNTER_FIELDS = ["nextTransactionSeq", "nextOrderId", "nextTradeId"] as const;

/**
 * Validate a caller-supplied counter set.
 *
 * ── What initialCounters is NOT ────────────────────────────────
 *
 * It is not state resumption and it is not recovery. It sets where a FRESH,
 * EMPTY engine starts counting, and nothing else: no balances, no orders, no
 * book. An engine constructed with high counters and no state is not a
 * recovered engine, it is a new engine that happens to number things from
 * further along. Real resumption needs the write-ahead log, which does not
 * exist yet.
 *
 * It exists so counter exhaustion can be tested without issuing 2^53 commands,
 * and because a resumed engine will eventually need exactly this entry point.
 *
 * ── Why the previous version was not enough ────────────────────
 *
 * It iterated Object.entries and checked each value, which says nothing about
 * values that are absent. `{}` passed, every counter became undefined, and
 * `undefined + 1` is NaN - so a transaction record carried NaN counters, which
 * JSON writes as null. A future WAL would have persisted that.
 */
function validateInitialCounters(raw: unknown): Counters {
  // Descriptor-based, so a configuration object with accessors is rejected
  // without its getters being executed. The same gate the command path uses.
  const o = snapshotPlainObject(raw, 8);
  if (o === null) {
    throw new RangeError("initialCounters must be a plain object with data properties only");
  }
  for (const key of Object.keys(o)) {
    if (!(COUNTER_FIELDS as readonly string[]).includes(key)) {
      throw new RangeError(`initialCounters has an unknown property "${key}"`);
    }
  }
  const out: Record<string, number> = {};
  for (const field of COUNTER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(o, field)) {
      throw new RangeError(`initialCounters.${field} is required`);
    }
    const value = o[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`initialCounters.${field} must be a positive safe integer, got ${String(value)}`);
    }
    out[field] = value;
  }
  // A frozen copy, so a later mutation of the caller's object changes nothing.
  return Object.freeze({
    nextTransactionSeq: out["nextTransactionSeq"] as number,
    nextOrderId: out["nextOrderId"] as number,
    nextTradeId: out["nextTradeId"] as number,
  });
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

export class ExchangeEngine {
  readonly #market: Market;
  readonly #accounts: Accounts;
  readonly #store: OrderStore;
  readonly #book: OrderBook;

  #counters: Counters = Object.freeze({ nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });
  #poison: PoisonRecord | null = null;
  /** The highest counters ever observed, for the monotonicity invariant. */
  #highWater: Counters = Object.freeze({ nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });

  /**
   * `marketInput` goes through createMarket, which validates it and freezes
   * the result - including the exactness condition that makes settlement
   * arithmetic exact. An engine therefore cannot exist with a market whose
   * arithmetic does not close.
   */
  public constructor(marketInput: unknown, initialCounters?: unknown) {
    this.#market = createMarket(marketInput);
    if (initialCounters !== undefined) {
      this.#counters = validateInitialCounters(initialCounters);
      this.#highWater = this.#counters;
    }
    this.#accounts = new Accounts(this.#market);
    this.#store = new OrderStore(this.#market);
    this.#book = new OrderBook(this.#market, this.#store);
  }

  // ── Ordinary reads. Refused when poisoned. ──

  public get market(): Market { this.#requireUsable("market"); return this.#market; }
  public get counters(): Counters { this.#requireUsable("counters"); return this.#counters; }

  public balanceOf(userId: UserId, asset: string): BalanceView {
    this.#requireUsable("balanceOf");
    return this.#accounts.balanceOf(userId, asset);
  }

  public supplyOf(asset: string): bigint {
    this.#requireUsable("supplyOf");
    return this.#accounts.supplyOf(asset);
  }

  public orderOf(orderId: OrderId): OrderRecord | undefined {
    this.#requireUsable("orderOf");
    return this.#store.view(orderId);
  }

  public bestBid(): bigint | null { this.#requireUsable("bestBid"); return this.#book.bestBid(); }
  public bestAsk(): bigint | null { this.#requireUsable("bestAsk"); return this.#book.bestAsk(); }

  public bookSnapshot(side: Side): readonly LevelView[] {
    this.#requireUsable("bookSnapshot");
    return this.#book.snapshot(side);
  }

  public knownAccounts(): readonly UserId[] {
    this.#requireUsable("knownAccounts");
    return this.#accounts.knownAccounts();
  }

  public allOrders(): readonly OrderRecord[] {
    this.#requireUsable("allOrders");
    return this.#store.all();
  }

  // ── Diagnostics. Permitted when poisoned; that is their purpose. ──

  public get poisoned(): boolean { return this.#poison !== null; }

  /**
   * State for forensics. Everything here may be inconsistent when the engine
   * is poisoned, which is exactly when it is worth reading - hence the flag,
   * which is always true rather than conditionally true: a snapshot is a
   * warning by nature.
   */
  public diagnosticSnapshot(): DiagnosticSnapshot {
    return Object.freeze({
      potentiallyInconsistent: true,
      poisoned: this.poisoned,
      poison: this.#poison,
      counters: this.#counters,
      accountsFingerprint: this.#accounts.fingerprint(),
      storeFingerprint: this.#store.fingerprint(),
      bookFingerprint: this.#book.fingerprint(),
      accountCount: this.#accounts.knownAccounts().length,
      orderCount: this.#store.size,
      restingCount: this.#book.size,
      invariantFailures: this.checkInvariants(),
    });
  }

  // ── Execution ──

  /** Trading commands. Administrative credit is structurally unreachable here. */
  public execute(raw: unknown): ExecutionOutcome {
    if (this.#poison !== null) return this.#refuse();
    const validated = validateTradingCommand(this.#market, raw);
    if (!validated.ok) return { ok: false, kind: "rejected", code: validated.code, message: validated.message };
    return this.#run((counters) => plan(this.#market, this.#state(), validated.value, counters));
  }

  /** Administrative commands. The only path that can mint supply. */
  public executeAdmin(raw: unknown): ExecutionOutcome {
    if (this.#poison !== null) return this.#refuse();
    const validated = validateAdminCommand(this.#market, raw);
    if (!validated.ok) return { ok: false, kind: "rejected", code: validated.code, message: validated.message };
    return this.#run((counters) => planCredit(this.#state(), validated.value, counters));
  }

  #state(): { accounts: Accounts; store: OrderStore; book: OrderBook } {
    return { accounts: this.#accounts, store: this.#store, book: this.#book };
  }

  #refuse(): ExecutionRefused {
    return {
      ok: false, kind: "poisoned", code: "ENGINE_POISONED",
      message: `engine is poisoned at transaction ${this.#poison?.transactionSeq}: `
        + `completed [${this.#poison?.completed.join(", ")}], failed at ${this.#poison?.failedAt}. `
        + `No further commands are accepted.`,
    };
  }

  #requireUsable(operation: string): void {
    if (this.#poison === null) return;
    throw new EnginePoisonedError(
      `${operation} is unavailable: the engine is poisoned and its state may be inconsistent. ` +
      `Use diagnosticSnapshot() or checkInvariants().`,
    );
  }

  /**
   * Plan, prepare, then apply. The split between the reversible part and the
   * irreversible part is the whole design of this method.
   */
  /**
   * Plan and prepare, WITHOUT applying anything.
   *
   * This is the durability boundary: everything here is reversible, so a
   * write-ahead log can record the decision before any authoritative state
   * moves. The split is not new machinery - Stage A already separated planning
   * from application for exactly this purpose; D2 only exposes the seam.
   *
   * The returned handle is opaque and bound to this engine. It holds the
   * staged tokens, which are runtime objects and are deliberately NOT part of
   * the persistent record: the log stores the transaction, never a token.
   */
  /**
   * Build an engine from a checkpoint. **Not** a replay.
   *
   * `initialCounters` sets where identifiers resume and nothing else - using it
   * as if it restored an engine would produce an exchange with the right
   * counters and no accounts, orders or book at all. This restores each
   * component through its own validated path and then rebuilds the resting
   * book from the order records, which already hold the authoritative price
   * and open quantity.
   *
   * The integrated invariants are checked before the engine is handed back, so
   * a checkpoint that restores without error but describes an inconsistent
   * exchange is refused here rather than discovered later.
   */
  public static restore(marketInput: unknown, state: RestoredState): ExchangeEngine {
    const engine = new ExchangeEngine(marketInput, state.counters);
    engine.#accounts.restore(state.accounts, state.supply);
    engine.#store.restore(state.orders);
    engine.#book.restore();
    const failures = engine.checkInvariants();
    if (failures.length > 0) {
      throw new Error(
        `the restored state fails ${failures.length} invariant(s): ${failures.join("; ")}`,
      );
    }
    return engine;
  }

    public decide(raw: unknown): DecisionOutcome {
    this.#requireUsable("decide");
    const validated = validateTradingCommand(this.#market, raw);
    if (!validated.ok) return { ok: false, kind: "rejected", code: validated.code, message: validated.message };
    return this.#decide((counters) => plan(this.#market, this.#state(), validated.value, counters));
  }

  public decideAdmin(raw: unknown): DecisionOutcome {
    this.#requireUsable("decideAdmin");
    const validated = validateAdminCommand(this.#market, raw);
    if (!validated.ok) return { ok: false, kind: "rejected", code: validated.code, message: validated.message };
    return this.#decide((counters) => planCredit(this.#state(), validated.value, counters));
  }

  /**
   * Prepare a transaction that was already decided and recorded.
   *
   * Recovery's entry point. The recorded result is RE-STAGED through the same
   * `prepare` the live path uses, so every component check applies - balance
   * conservation, the order quantity identity, the book's two-directional
   * resting check - but the matching algorithm is never re-run. Which matters:
   * were matching re-run, a later change to the matching rules would silently
   * rewrite acknowledged history.
   *
   * Counter progression is checked for free, because `prepare` refuses a
   * transaction whose counters do not match the engine's current ones.
   */
  public prepareRecorded(transaction: ResolvedTransaction): DecisionOutcome {
    this.#requireUsable("prepareRecorded");
    const counters = this.#counters;
    const progression = checkIdentifierProgression(transaction, counters);
    if (progression !== null) {
      return { ok: false, kind: "internal", code: "RECOVERY_IDENTIFIER_PROGRESSION", message: progression };
    }
    const state = this.#state();
    const context = new PlanContext(
      transaction, state.accounts, state.store, state.book,
      state.accounts.revision, state.store.revision, state.book.revision, counters,
    );
    return this.#decide(() => ({ ok: true, transaction, context }));
  }

  #decide(planner: (counters: Counters) => ReturnType<typeof plan>): DecisionOutcome {
    const counters = this.#counters;
    try {
      checkApplyFault(this, "planning");
      const planned = planner(counters);
      if (!planned.ok) {
        return planned.fault
          ? { ok: false, kind: "internal", code: planned.code, message: planned.message }
          : { ok: false, kind: "rejected", code: planned.code, message: planned.message };
      }
      checkApplyFault(this, "preparation");
      const p = prepare(this.#state(), planned, counters);
      if (!p.ok) {
        return { ok: false, kind: "internal", code: `${p.stage}/${p.code}`, message: p.message };
      }
      const handle: PreparedDecision = Object.freeze({ transaction: p.prepared.transaction });
      PREPARED.set(handle, { engine: this, prepared: p.prepared });
      return { ok: true, decision: handle };
    } catch (error) {
      return {
        ok: false, kind: "internal", code: "PLANNING_THREW",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Apply a prepared decision. **Irreversible from the first commit.**
   *
   * A handle may be applied once, by the engine that produced it. Both are
   * enforced: a replayed handle would re-apply absolute balances that are no
   * longer correct, and a foreign handle would commit another engine's staged
   * tokens into this one.
   */
  public applyPrepared(decision: PreparedDecision): ExecutionOutcome {
    const entry = PREPARED.get(decision);
    if (entry === undefined) {
      return { ok: false, kind: "internal", code: "UNKNOWN_DECISION", message: "this decision handle is not recognised, or has already been applied" };
    }
    if (entry.engine !== this) {
      return { ok: false, kind: "internal", code: "FOREIGN_DECISION", message: "this decision was prepared by a different engine" };
    }
    PREPARED.delete(decision);                 // single use
    if (this.#poison !== null) return this.#refuse();
    return this.#apply(entry.prepared);
  }

  #run(planner: (counters: Counters) => ReturnType<typeof plan>): ExecutionOutcome {
    const counters = this.#counters;

    // ── Reversible: nothing here touches authoritative state ──
    let prepared;
    try {
      checkApplyFault(this, "planning");
      const planned = planner(counters);
      if (!planned.ok) {
        return planned.fault
          ? { ok: false, kind: "internal", code: planned.code, message: planned.message }
          : { ok: false, kind: "rejected", code: planned.code, message: planned.message };
      }
      checkApplyFault(this, "preparation");
      // One argument, so the transaction and its context cannot be separated.
      const p = prepare(this.#state(), planned, counters);
      if (!p.ok) {
        // The Planner promised something the components refused. Not the
        // caller's fault, and nothing was mutated: tier 2.
        return { ok: false, kind: "internal", code: `${p.stage}/${p.code}`, message: p.message };
      }
      prepared = p.prepared;
    } catch (error) {
      return {
        ok: false, kind: "internal", code: "PLANNING_THREW",
        message: error instanceof Error ? error.message : String(error),
      };
    }

    return this.#apply(prepared);
  }

  #apply(prepared: PreparedTransaction): ExecutionOutcome {
    // ── Irreversible: from the first commit, any throw poisons ──
    const seq = prepared.transaction.transactionSeq;
    const completed: ApplyStep[] = [];
    let failedAt: ApplyStep = "accounts";
    try {
      this.#accounts.commit(prepared.stagedBalances);
      completed.push("accounts");
      failedAt = "store";
      checkApplyFault(this, "afterAccounts");
      reachCrash("applyAccounts");

      if (prepared.stagedOrders !== null) this.#store.commit(prepared.stagedOrders);
      completed.push("store");
      failedAt = "book";
      checkApplyFault(this, "afterStore");
      reachCrash("applyStore");

      if (prepared.stagedBook !== null) this.#book.commit(prepared.stagedBook);
      completed.push("book");
      failedAt = "counters";
      checkApplyFault(this, "afterBook");
      reachCrash("applyBook");

      // Counters advance ONLY here, once every component has accepted.
      this.#counters = prepared.transaction.countersAfter;
      this.#highWater = Object.freeze({
        nextTransactionSeq: Math.max(this.#highWater.nextTransactionSeq, this.#counters.nextTransactionSeq),
        nextOrderId: Math.max(this.#highWater.nextOrderId, this.#counters.nextOrderId),
        nextTradeId: Math.max(this.#highWater.nextTradeId, this.#counters.nextTradeId),
      });
    } catch (error) {
      this.#poison = Object.freeze({
        transactionSeq: seq,
        completed: Object.freeze([...completed]),
        failedAt,
        message: error instanceof Error ? error.message : String(error),
      });
      return this.#refuse();
    }

    return { ok: true, transaction: prepared.transaction };
  }

  // ── Integrated invariants ──

  /**
   * The ten checks review 10 requires. Full-state and deliberately NOT on the
   * transaction path: it walks every account, every order and the whole book.
   *
   * Checks 4 and 5 are the ones conservation could never give. Conservation
   * says no asset was created; it says nothing about whether the locked
   * amounts correspond to any outstanding obligation. These reconstruct every
   * account's required reservation from its own open orders and compare.
   */
  public checkInvariants(): readonly string[] {
    const failures: string[] = [];
    const tag = (n: number, m: string): void => { failures.push(`I${n}: ${m}`); };

    // 1-3. Delegate to each component.
    for (const m of this.#accounts.checkInvariants()) tag(1, m);
    for (const m of this.#store.checkInvariants()) tag(2, m);
    for (const m of this.#book.checkInvariants({ crossComponent: true })) tag(3, m);

    // 4-5. Aggregate reservations, rebuilt from the orders themselves.
    const needBase = new Map<UserId, bigint>();
    const needQuote = new Map<UserId, bigint>();
    for (const o of this.#store.all()) {
      if (o.openQty === 0n) continue;
      if (o.side === "sell") {
        needBase.set(o.userId, (needBase.get(o.userId) ?? 0n) + o.openQty);
      } else {
        needQuote.set(o.userId, (needQuote.get(o.userId) ?? 0n) + settle(this.#market, o.price, o.openQty));
      }
      // 8. Every active order belongs to an existing account.
      if (!this.#accounts.exists(o.userId)) tag(8, `order ${o.orderId} belongs to unknown account ${o.userId}`);
    }
    const everyone = new Set<UserId>([...this.#accounts.knownAccounts(), ...needBase.keys(), ...needQuote.keys()]);
    for (const u of everyone) {
      const lockedBase = this.#accounts.balanceOf(u, this.#market.base).locked;
      const lockedQuote = this.#accounts.balanceOf(u, this.#market.quote).locked;
      const wantBase = needBase.get(u) ?? 0n;
      const wantQuote = needQuote.get(u) ?? 0n;
      if (lockedBase !== wantBase) {
        tag(4, `user ${u} has ${lockedBase} ${this.#market.base} locked but its active sells require ${wantBase}`);
      }
      if (lockedQuote !== wantQuote) {
        tag(5, `user ${u} has ${lockedQuote} ${this.#market.quote} locked but its active buys require ${wantQuote}`);
      }
    }

    // 6. The committed book is never crossed.
    const bid = this.#book.bestBid();
    const ask = this.#book.bestAsk();
    if (bid !== null && ask !== null && bid >= ask) {
      tag(6, `book is crossed: best bid ${bid} >= best ask ${ask}`);
    }

    // 7. Counter validity and monotonicity.
    for (const [name, value] of Object.entries(this.#counters)) {
      if (!Number.isSafeInteger(value) || value < 1) tag(7, `${name} is not a positive safe integer: ${value}`);
    }
    if (this.#counters.nextTransactionSeq < this.#highWater.nextTransactionSeq
      || this.#counters.nextOrderId < this.#highWater.nextOrderId
      || this.#counters.nextTradeId < this.#highWater.nextTradeId) {
      tag(7, `counters went backwards: now ${JSON.stringify(this.#counters)}, high water ${JSON.stringify(this.#highWater)}`);
    }
    for (const o of this.#store.all()) {
      if (o.orderId >= this.#counters.nextOrderId) {
        tag(7, `order ${o.orderId} exists at or above nextOrderId ${this.#counters.nextOrderId}`);
      }
    }

    // 9. Lifecycle representation: open means resting, terminal means not.
    for (const o of this.#store.all()) {
      const resting = this.#book.isResting(o.orderId);
      const shouldRest = o.openQty > 0n;
      if (shouldRest && !resting) tag(9, `order ${o.orderId} is ${o.status} with ${o.openQty} open but is not in the book`);
      if (!shouldRest && resting) tag(9, `order ${o.orderId} is ${o.status} with nothing open but is still in the book`);
      if (o.originalQty !== o.executedQty + o.cancelledQty + o.openQty) {
        tag(9, `order ${o.orderId} quantities do not close: ${o.originalQty} != ${o.executedQty}+${o.cancelledQty}+${o.openQty}`);
      }
      if ((o.status === "FILLED") !== (o.executedQty === o.originalQty && o.openQty === 0n)) {
        tag(9, `order ${o.orderId} status ${o.status} disagrees with its quantities`);
      }
    }

    // 10. Credited supply equals everything held.
    for (const asset of [this.#market.base, this.#market.quote]) {
      let held = 0n;
      for (const u of this.#accounts.knownAccounts()) {
        const b = this.#accounts.balanceOf(u, asset);
        held += b.available + b.locked;
      }
      const credited = this.#accounts.supplyOf(asset);
      if (held !== credited) tag(10, `${asset}: accounts hold ${held} but ${credited} was credited`);
    }

    return Object.freeze(failures);
  }
}
