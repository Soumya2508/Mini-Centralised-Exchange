/**
 * Authoritative balance state.
 *
 * Accounts owns every balance, the credited supply of each asset, and which
 * accounts exist. It owns nothing else: it has never heard of an order, a
 * price level or a match, and it does not know what a reservation is *for*.
 * It knows only that some quantity is available and some quantity is locked.
 *
 * ── Two operations, not one ────────────────────────────────────
 *
 * There is no general-purpose `stage(kind, ...)`. There are two methods:
 *
 *   stageCredit()  mints assets into exactly one account's available balance
 *   stageTrade()   moves value between accounts and cannot mint anything
 *
 * This is deliberate, and it is a correction. An earlier version took a
 * `kind` discriminator and validated only that the accounting equation
 * balanced. Conservation turns out to be necessary but nowhere near
 * sufficient: a "credit" that minted 100 units while quietly moving 800 from
 * one user to another conserved perfectly and was accepted. A system can
 * satisfy every accounting invariant and still execute an invalid business
 * transaction.
 *
 * Splitting the methods makes the invalid shapes unrepresentable rather than
 * merely rejected. `stageTrade` has no supply parameter at all, so a trade
 * cannot change supply however it is called, and there is no runtime
 * discriminator left to get wrong.
 *
 * ── Two phases ─────────────────────────────────────────────────
 *
 *   stage*()  reads state, validates completely, mutates NOTHING, and returns
 *             either a rejection or a single-use runtime token.
 *   commit()  applies a token. Every expected failure was already caught.
 *
 * This is what lets the future Planner stay pure: it works out what a
 * transaction would do, asks Accounts whether that is legal, and puts the
 * answer in its plan - all before anything is written. One invalid update
 * rejects the whole transaction, so no partial state can exist.
 *
 * See docs/STAGE_A_LLD.md sections B.3 and F.
 */

import { MAX_BALANCE, MAX_SUPPLY, MAX_QUANTITY } from "../domain/units.js";
import type { AssetId, Market } from "../domain/units.js";

export type UserId = number;

// ---------------------------------------------------------------------------
// Inputs and outputs
// ---------------------------------------------------------------------------

/** An administrative credit, expressed as intent rather than as a result. */
export interface CreditRequest {
  readonly userId: UserId;
  readonly asset: AssetId;
  /** Strictly positive, at most MAX_QUANTITY. */
  readonly amount: bigint;
}

/** One account's absolute post-transaction balance in one asset. */
export interface BalanceUpdate {
  readonly userId: UserId;
  readonly asset: AssetId;
  readonly availableAfter: bigint;
  readonly lockedAfter: bigint;
}

export interface SupplyUpdate {
  readonly asset: AssetId;
  readonly supplyAfter: bigint;
}

export interface BalanceView {
  readonly available: bigint;
  readonly locked: bigint;
}

export type AccountsRejectionCode =
  | "INVALID_USER_ID"
  | "UNSUPPORTED_ASSET"
  | "NOT_A_BIGINT"
  | "AMOUNT_NOT_POSITIVE"
  | "AMOUNT_ABOVE_COMMAND_LIMIT"
  | "DUPLICATE_BALANCE_UPDATE"
  | "NEGATIVE_AVAILABLE"
  | "NEGATIVE_LOCKED"
  | "BALANCE_LIMIT_EXCEEDED"
  | "SUPPLY_LIMIT_EXCEEDED"
  | "UNKNOWN_ACCOUNT"
  | "CONSERVATION_VIOLATED"
  | "EMPTY_TRANSACTION"
  | "REVISION_EXHAUSTED";

export interface StageRejected {
  readonly ok: false;
  readonly code: AccountsRejectionCode;
  readonly message: string;
}

export interface StageAccepted {
  readonly ok: true;
  readonly staged: StagedBalances;
  /**
   * Accounts this transaction will bring into existence on commit. Only a
   * credit can create one. Plain serializable data, unlike the token, because
   * account creation is authoritative state that the future TransactionPlan
   * must record explicitly.
   */
  readonly createdAccounts: readonly UserId[];
  /** Absolute post-transaction values, for the future TransactionPlan. */
  readonly balancesAfter: readonly BalanceUpdate[];
  readonly supplyAfter: readonly SupplyUpdate[];
}

export type StageResult = StageAccepted | StageRejected;

/** Thrown when a token is forged, foreign, stale or already used. */
export class StaleStagedBalancesError extends Error {
  constructor(message: string) { super(message); this.name = "StaleStagedBalancesError"; }
}

/** Thrown for a lookup or configuration that can only be a programming error. */
export class AccountsError extends Error {
  constructor(message: string) { super(message); this.name = "AccountsError"; }
}

// ---------------------------------------------------------------------------
// The staging token
// ---------------------------------------------------------------------------

/**
 * An opaque, single-use, instance-bound handle to a validated update.
 *
 * RUNTIME ONLY. It must never be embedded in a TransactionPlan: a plan is
 * serializable, deterministic data destined for a WAL record, whereas this is
 * a pointer to validation work done in this process a moment ago.
 *
 * Its contents live in a module-private WeakMap, so nothing outside this file
 * can read or forge one. That is the whole mechanism - no locks, no
 * concurrency primitives, no transaction manager.
 */
export class StagedBalances {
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
  public toString(): string { return this.#brand ? "StagedBalances" : "StagedBalances"; }
}

interface StagedInternals {
  readonly owner: Accounts;
  readonly revision: number;
  /** Copies. Mutating the caller's input after staging changes nothing here. */
  readonly balances: readonly BalanceUpdate[];
  readonly supply: readonly SupplyUpdate[];
  readonly createdAccounts: readonly UserId[];
  consumed: boolean;
}

const stagedInternals = new WeakMap<StagedBalances, StagedInternals>();

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export interface AccountLimits {
  readonly maxBalance: bigint;
  readonly maxSupply: bigint;
  /** Exhaustion bound for the revision counter. Lowered only by tests. */
  readonly maxRevision: number;
}

export const DEFAULT_LIMITS: AccountLimits = Object.freeze({
  maxBalance: MAX_BALANCE,
  maxSupply: MAX_SUPPLY,
  maxRevision: Number.MAX_SAFE_INTEGER,
});

/**
 * Validate and freeze a limits object, by the same principle as
 * `createMarket`: configuration is checked before it can produce usable
 * state, and an invalid one is a programming error rather than a business
 * outcome.
 *
 * `maxSupply` is deliberately NOT required to equal `maxBalance` - reduced
 * test fixtures use a supply cap above the balance cap so that an ordinary
 * transfer can be made to breach a recipient's cap, which is impossible at
 * production limits where the two are equal.
 */
function validateLimits(raw: unknown): AccountLimits {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AccountsError(`limits must be an object, got ${raw === null ? "null" : typeof raw}`);
  }
  const o = raw as Record<string, unknown>;

  const readBound = (field: string, globalBound: bigint): bigint => {
    const v = o[field];
    if (typeof v !== "bigint") throw new AccountsError(`limits.${field} must be a bigint, got ${typeof v}`);
    if (v <= 0n) throw new AccountsError(`limits.${field} must be > 0, got ${v}`);
    if (v > globalBound) throw new AccountsError(`limits.${field} must be <= ${globalBound}, got ${v}`);
    return v;
  };

  const maxBalance = readBound("maxBalance", MAX_BALANCE);
  const maxSupply = readBound("maxSupply", MAX_SUPPLY);

  const mr = o["maxRevision"];
  if (typeof mr !== "number" || !Number.isInteger(mr) || mr < 1 || mr > Number.MAX_SAFE_INTEGER) {
    throw new AccountsError(`limits.maxRevision must be an integer in 1..2^53-1, got ${String(mr)}`);
  }

  return Object.freeze({ maxBalance, maxSupply, maxRevision: mr });
}

// ---------------------------------------------------------------------------

const ZERO: BalanceView = Object.freeze({ available: 0n, locked: 0n });

function key(userId: UserId, asset: AssetId): string {
  return `${userId}:${asset}`;
}

function isValidUserId(v: unknown): v is UserId {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= Number.MAX_SAFE_INTEGER;
}

export class Accounts {
  readonly #market: Market;
  readonly #limits: AccountLimits;

  /** Only non-zero balances are stored; a missing slot reads as zero. */
  readonly #balances = new Map<string, { available: bigint; locked: bigint }>();
  /** Only non-zero supplies are stored, so zero and absent are the same state. */
  readonly #supply = new Map<AssetId, bigint>();
  /** Existence is authoritative state, separate from holding a balance. */
  readonly #accounts = new Set<UserId>();

  /** Bumped on every commit, so a token prepared earlier becomes stale. */
  #revision = 0;

  /**
   * @param limits Defaults to the production bounds. Tests may pass reduced
   *   ones to reach otherwise unreachable boundaries. This is constructor
   *   configuration, not a mutation hatch: no public method changes a limit,
   *   the object is validated and frozen, and the Engine always uses the
   *   defaults.
   */
  public constructor(market: Market, limits: AccountLimits = DEFAULT_LIMITS) {
    this.#market = market;
    this.#limits = validateLimits(limits);
  }

  // ── Lookup ───────────────────────────────────────────────────

  /** True once the account has received a successful positive credit. */
  public exists(userId: UserId): boolean {
    return this.#accounts.has(userId);
  }

  /**
   * The balance held in `asset`.
   *
   * An UNKNOWN account reads as zero, exactly like a known account holding
   * nothing. The two are distinguished by `exists()`, never by this method - a
   * balance of zero is a legitimate state and must not be confused with
   * absence.
   *
   * @throws AccountsError for an asset outside the configured market, which
   *   only a bug can ask for.
   */
  public balanceOf(userId: UserId, asset: AssetId): BalanceView {
    this.#assertSupportedAsset(asset);
    const slot = this.#balances.get(key(userId, asset));
    if (slot === undefined) return ZERO;
    return Object.freeze({ available: slot.available, locked: slot.locked });
  }

  public supplyOf(asset: AssetId): bigint {
    this.#assertSupportedAsset(asset);
    return this.#supply.get(asset) ?? 0n;
  }

  /** A token is only valid against the revision it was staged on. */
  public get revision(): number {
    return this.#revision;
  }

  public get limits(): AccountLimits {
    return this.#limits;   // already frozen
  }

  #assertSupportedAsset(asset: AssetId): void {
    if (asset !== this.#market.base && asset !== this.#market.quote) {
      throw new AccountsError(
        `asset "${String(asset).slice(0, 32)}" is not configured for this market ` +
        `(${this.#market.base}/${this.#market.quote})`,
      );
    }
  }

  #isSupportedAsset(asset: unknown): asset is AssetId {
    return asset === this.#market.base || asset === this.#market.quote;
  }

  // ── Administrative credit ────────────────────────────────────

  /**
   * Mint `amount` of `asset` into exactly one account's AVAILABLE balance.
   *
   * The caller states intent - who, which asset, how much - and Accounts
   * derives the resulting values itself. That is what makes the invalid
   * shapes from review 07 impossible rather than merely rejected: there is no
   * way to express a credit that touches a second user, a second asset, a
   * locked balance, or a supply figure that disagrees with the amount.
   *
   * Rules enforced:
   *   availableAfter = availableBefore + amount
   *   lockedAfter    = lockedBefore            (untouched)
   *   supplyAfter    = supplyBefore + amount
   *   amount strictly positive and at most MAX_QUANTITY
   *   nothing else in the system changes
   *   an unknown account is created only by a successful positive credit
   */
  public stageCredit(request: CreditRequest): StageResult {
    const reject = (code: AccountsRejectionCode, message: string): StageRejected =>
      ({ ok: false, code, message });

    const exhausted = this.#checkRevisionHeadroom();
    if (exhausted) return exhausted;

    if (typeof request !== "object" || request === null) {
      return reject("INVALID_USER_ID", "credit request must be an object");
    }
    const { userId, asset, amount } = request;

    if (!isValidUserId(userId)) {
      return reject("INVALID_USER_ID", `userId must be an integer in 1..2^53-1, got ${String(userId)}`);
    }
    if (!this.#isSupportedAsset(asset)) {
      return reject("UNSUPPORTED_ASSET", `asset "${String(asset).slice(0, 32)}" is not configured`);
    }
    if (typeof amount !== "bigint") {
      return reject("NOT_A_BIGINT", `amount must be a bigint, got ${typeof amount}`);
    }
    // A zero credit must not bring an account into existence, so positivity is
    // checked before anything else can take effect.
    if (amount <= 0n) {
      return reject("AMOUNT_NOT_POSITIVE", `credit amount must be > 0, got ${amount}`);
    }
    if (amount > MAX_QUANTITY) {
      return reject("AMOUNT_ABOVE_COMMAND_LIMIT", `credit amount must be <= ${MAX_QUANTITY}, got ${amount}`);
    }

    const before = this.#balances.get(key(userId, asset));
    const availableBefore = before?.available ?? 0n;
    const lockedBefore = before?.locked ?? 0n;
    const availableAfter = availableBefore + amount;

    if (availableAfter + lockedBefore > this.#limits.maxBalance) {
      return reject(
        "BALANCE_LIMIT_EXCEEDED",
        `available + locked for user ${userId} ${asset} would be ${availableAfter + lockedBefore}, ` +
        `above the limit of ${this.#limits.maxBalance}`,
      );
    }

    const supplyBefore = this.#supply.get(asset) ?? 0n;
    const supplyAfter = supplyBefore + amount;
    if (supplyAfter > this.#limits.maxSupply) {
      return reject("SUPPLY_LIMIT_EXCEEDED", `supply for ${asset} would be ${supplyAfter}, above ${this.#limits.maxSupply}`);
    }

    const balances: readonly BalanceUpdate[] = Object.freeze([
      Object.freeze({ userId, asset, availableAfter, lockedAfter: lockedBefore }),
    ]);
    const supply: readonly SupplyUpdate[] = Object.freeze([Object.freeze({ asset, supplyAfter })]);
    const created = this.#accounts.has(userId) ? [] : [userId];

    return this.#accept(balances, supply, created);
  }

  // ── Ordinary trading update ──────────────────────────────────

  /**
   * Move value between accounts, using absolute post-transaction values.
   *
   * There is no supply parameter, so a trade cannot mint or burn anything -
   * not by policy, but because the method provides no way to say so. Every
   * asset it touches must balance to exactly zero.
   */
  public stageTrade(updates: readonly BalanceUpdate[]): StageResult {
    const reject = (code: AccountsRejectionCode, message: string): StageRejected =>
      ({ ok: false, code, message });

    const exhausted = this.#checkRevisionHeadroom();
    if (exhausted) return exhausted;

    if (!Array.isArray(updates) || updates.length === 0) {
      return reject("EMPTY_TRANSACTION", "a trade must contain at least one balance update");
    }

    // Per-asset running totals. Proportional to the updates, never to the
    // account collection.
    const deltaByAsset = new Map<AssetId, bigint>();
    const seen = new Set<string>();
    const copied: BalanceUpdate[] = [];

    for (const u of updates) {
      if (!isValidUserId(u.userId)) {
        return reject("INVALID_USER_ID", `userId must be an integer in 1..2^53-1, got ${String(u.userId)}`);
      }
      if (!this.#isSupportedAsset(u.asset)) {
        return reject("UNSUPPORTED_ASSET", `asset "${String(u.asset).slice(0, 32)}" is not configured`);
      }
      if (typeof u.availableAfter !== "bigint" || typeof u.lockedAfter !== "bigint") {
        return reject("NOT_A_BIGINT", `balances for user ${u.userId} ${u.asset} must be bigint`);
      }

      const k = key(u.userId, u.asset);
      if (seen.has(k)) {
        return reject("DUPLICATE_BALANCE_UPDATE", `two updates for user ${u.userId} ${u.asset}`);
      }
      seen.add(k);

      if (u.availableAfter < 0n) {
        return reject("NEGATIVE_AVAILABLE", `available for user ${u.userId} ${u.asset} would be ${u.availableAfter}`);
      }
      if (u.lockedAfter < 0n) {
        return reject("NEGATIVE_LOCKED", `locked for user ${u.userId} ${u.asset} would be ${u.lockedAfter}`);
      }

      const combined = u.availableAfter + u.lockedAfter;
      if (combined > this.#limits.maxBalance) {
        return reject(
          "BALANCE_LIMIT_EXCEEDED",
          `available + locked for user ${u.userId} ${u.asset} would be ${combined}, ` +
          `above the limit of ${this.#limits.maxBalance}`,
        );
      }

      // Only a credit may bring an account into existence.
      if (!this.#accounts.has(u.userId)) {
        return reject("UNKNOWN_ACCOUNT", `user ${u.userId} does not exist and a trade cannot create one`);
      }

      const before = this.#balances.get(k);
      const combinedBefore = before === undefined ? 0n : before.available + before.locked;
      deltaByAsset.set(u.asset, (deltaByAsset.get(u.asset) ?? 0n) + (combined - combinedBefore));

      copied.push(Object.freeze({
        userId: u.userId, asset: u.asset,
        availableAfter: u.availableAfter, lockedAfter: u.lockedAfter,
      }));
    }

    // ── Incremental asset conservation ────────────────────────
    //
    // A trade moves value, so for every asset it touches the balance changes
    // must cancel exactly. Nonnegative, bounded balances alone do not catch a
    // trade that credits a buyer without debiting a seller: both sides look
    // individually legal. This is the check that catches it.
    for (const [asset, delta] of deltaByAsset) {
      if (delta !== 0n) {
        return reject(
          "CONSERVATION_VIOLATED",
          `${asset}: balances change by ${delta}, but a trade must move value rather than create or destroy it`,
        );
      }
    }

    return this.#accept(Object.freeze(copied), Object.freeze([]), []);
  }

  // ── Shared machinery ─────────────────────────────────────────

  #checkRevisionHeadroom(): StageRejected | null {
    if (this.#revision >= this.#limits.maxRevision) {
      return {
        ok: false, code: "REVISION_EXHAUSTED",
        message: `revision counter has reached its bound of ${this.#limits.maxRevision}; no further transactions can be staged`,
      };
    }
    return null;
  }

  #accept(
    balances: readonly BalanceUpdate[],
    supply: readonly SupplyUpdate[],
    createdAccounts: readonly UserId[],
  ): StageAccepted {
    const token = new StagedBalances();
    const frozenCreated = Object.freeze([...createdAccounts]);
    stagedInternals.set(token, {
      owner: this, revision: this.#revision,
      balances, supply, createdAccounts: frozenCreated, consumed: false,
    });
    return { ok: true, staged: token, createdAccounts: frozenCreated, balancesAfter: balances, supplyAfter: supply };
  }

  // ── Commit ───────────────────────────────────────────────────

  /**
   * Apply a staged update.
   *
   * Every EXPECTED failure was caught during staging, so this does not reject
   * for business reasons. That is not the same as "cannot fail": an unexpected
   * internal error remains possible, and if one occurs after writing has begun
   * the state may be partially mutated. The Engine must then apply the
   * fail-stop policy. This class does not attempt to roll back.
   *
   * @throws StaleStagedBalancesError if the token is forged, foreign, already
   *   used, or was prepared against an earlier revision. Detected before any
   *   mutation, so the state is untouched when it throws - which makes it a
   *   tier-1 rejection in the engine's failure policy, not a poisoning.
   */
  public commit(staged: StagedBalances): void {
    const internals = stagedInternals.get(staged);
    if (internals === undefined) throw new StaleStagedBalancesError("not a staged update produced by this module");
    if (internals.owner !== this) throw new StaleStagedBalancesError("staged against a different Accounts instance");
    if (internals.consumed) throw new StaleStagedBalancesError("this staged update has already been committed");
    if (internals.revision !== this.#revision) {
      throw new StaleStagedBalancesError(
        `staged against revision ${internals.revision}, current revision is ${this.#revision}`,
      );
    }
    if (this.#revision >= this.#limits.maxRevision) {
      throw new StaleStagedBalancesError(`revision counter is exhausted at ${this.#revision}`);
    }

    internals.consumed = true;

    for (const u of internals.balances) {
      this.#accounts.add(u.userId);
      const k = key(u.userId, u.asset);
      if (u.availableAfter === 0n && u.lockedAfter === 0n) {
        this.#balances.delete(k);   // sparse storage; existence is unaffected
      } else {
        this.#balances.set(k, { available: u.availableAfter, locked: u.lockedAfter });
      }
    }
    for (const s of internals.supply) {
      // Normalised: zero and absent are the same state, so they fingerprint
      // identically. A credit is always positive, so this branch is defensive.
      if (s.supplyAfter === 0n) this.#supply.delete(s.asset);
      else this.#supply.set(s.asset, s.supplyAfter);
    }

    this.#revision++;
  }

  // ── Inspection ───────────────────────────────────────────────

  /** Every account known to exist, sorted. A frozen copy. */
  /**
   * Restore balances and supply from a checkpoint. **Empty instance only.**
   *
   * A distinct, validated path rather than a replay of credits: replaying
   * credits would re-issue supply, and setting fields directly from untrusted
   * input would bypass every bound the class exists to enforce. Each value is
   * checked here exactly as a staged one would be, and the method refuses to
   * run over existing state so it can never be used to overwrite a live
   * exchange.
   */
  public restore(
    accounts: ReadonlyArray<{ readonly userId: UserId; readonly asset: AssetId; readonly available: bigint; readonly locked: bigint }>,
    supply: ReadonlyArray<{ readonly asset: AssetId; readonly supply: bigint }>,
  ): void {
    if (this.#balances.size > 0 || this.#supply.size > 0 || this.#accounts.size > 0) {
      throw new Error("Accounts.restore may only be called on an empty instance");
    }
    const totals = new Map<AssetId, bigint>();
    for (const row of accounts) {
      if (!Number.isSafeInteger(row.userId) || row.userId < 1) {
        throw new Error(`restore: invalid user id ${String(row.userId)}`);
      }
      if (row.asset !== this.#market.base && row.asset !== this.#market.quote) {
        throw new Error(`restore: ${row.asset} is not an asset of this market`);
      }
      if (row.available < 0n || row.locked < 0n) {
        throw new Error(`restore: user ${row.userId} has a negative ${row.asset} balance`);
      }
      // A zero row is not a balance. The class never stores one - invariant I1
      // rejects it - so accepting one here would restore a state the engine
      // itself considers malformed.
      if (row.available === 0n && row.locked === 0n) {
        throw new Error(`restore: user ${row.userId} has a zero ${row.asset} row; zero balances are not stored`);
      }
      if (row.available + row.locked > this.#limits.maxBalance) {
        throw new Error(`restore: user ${row.userId}'s ${row.asset} exceeds the balance ceiling`);
      }
      const k = key(row.userId, row.asset);
      if (this.#balances.has(k)) throw new Error(`restore: user ${row.userId} has two ${row.asset} rows`);
      // Existence is tracked separately from balances, and the invariants
      // check both: a balance held by an account the class does not know
      // about fails I1, and the restore must therefore register it.
      this.#accounts.add(row.userId);
      this.#balances.set(k, { available: row.available, locked: row.locked });
      totals.set(row.asset, (totals.get(row.asset) ?? 0n) + row.available + row.locked);
    }
    for (const row of supply) {
      if (row.asset !== this.#market.base && row.asset !== this.#market.quote) {
        throw new Error(`restore: ${row.asset} is not an asset of this market`);
      }
      if (row.supply < 0n || row.supply > this.#limits.maxSupply) {
        throw new Error(`restore: ${row.asset} supply ${row.supply} is out of range`);
      }
      if (this.#supply.has(row.asset)) throw new Error(`restore: two supply rows for ${row.asset}`);
      // Conservation at the door: the sum of balances must BE the supply.
      const held = totals.get(row.asset) ?? 0n;
      if (held !== row.supply) {
        throw new Error(`restore: ${row.asset} balances total ${held} but supply is ${row.supply}`);
      }
      this.#supply.set(row.asset, row.supply);
    }
    for (const [asset, held] of totals) {
      if (!this.#supply.has(asset)) {
        throw new Error(`restore: ${asset} balances total ${held} with no supply row`);
      }
    }
    this.#revision++;
  }

  public knownAccounts(): readonly UserId[] {
    return Object.freeze([...this.#accounts].sort((a, b) => a - b));
  }

  /**
   * Deterministic fingerprint of all authoritative state: balances, account
   * existence, credited supply and the revision. Sorted keys, BigInt as
   * decimal strings, zero entries omitted - so two semantically equal states
   * always produce an identical string.
   */
  public fingerprint(): string {
    const balances = [...this.#balances.entries()]
      .filter(([, v]) => v.available !== 0n || v.locked !== 0n)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v.available.toString()}/${v.locked.toString()}`);
    const supply = [...this.#supply.entries()]
      .filter(([, v]) => v !== 0n)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([a, v]) => `${a}=${v.toString()}`);
    const accounts = [...this.#accounts].sort((a, b) => a - b).map(String);
    return [
      `rev:${this.#revision}`,
      `accounts:[${accounts.join(",")}]`,
      `balances:[${balances.join(",")}]`,
      `supply:[${supply.join(",")}]`,
    ].join("|");
  }

  /**
   * Full-state invariant check, for tests and diagnostics only.
   *
   * O(accounts), so deliberately NOT on the transaction path - the
   * incremental conservation check in staging covers that in O(updates).
   */
  public checkInvariants(): readonly string[] {
    const failures: string[] = [];
    const totalByAsset = new Map<AssetId, bigint>();

    for (const [k, v] of this.#balances) {
      if (v.available < 0n) failures.push(`F1 available negative at ${k}: ${v.available}`);
      if (v.locked < 0n) failures.push(`F2 locked negative at ${k}: ${v.locked}`);
      if (v.available + v.locked > this.#limits.maxBalance) {
        failures.push(`F7 combined balance above limit at ${k}: ${v.available + v.locked}`);
      }
      if (v.available === 0n && v.locked === 0n) failures.push(`zero balance should not be stored at ${k}`);
      const asset = k.slice(k.indexOf(":") + 1);
      totalByAsset.set(asset, (totalByAsset.get(asset) ?? 0n) + v.available + v.locked);
      const userId = Number(k.slice(0, k.indexOf(":")));
      if (!this.#accounts.has(userId)) failures.push(`balance held by unknown account ${userId}`);
    }

    for (const asset of [this.#market.base, this.#market.quote]) {
      const held = totalByAsset.get(asset) ?? 0n;
      const credited = this.#supply.get(asset) ?? 0n;
      if (held !== credited) failures.push(`F4 conservation broken for ${asset}: held ${held}, credited ${credited}`);
      if (credited < 0n) failures.push(`supply negative for ${asset}: ${credited}`);
      if (credited > this.#limits.maxSupply) failures.push(`F8 supply above limit for ${asset}: ${credited}`);
    }

    return Object.freeze(failures);
  }
}
