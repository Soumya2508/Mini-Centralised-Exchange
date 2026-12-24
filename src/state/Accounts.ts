/**
 * Authoritative balance state.
 *
 * Accounts owns every balance and the credited supply of each asset. It owns
 * nothing else: it has never heard of an order, a price level or a match, and
 * it does not know what a reservation is *for*. It knows only that some
 * quantity is available and some quantity is locked.
 *
 * ── Two-phase update ───────────────────────────────────────────
 *
 * Every change goes through `stage` then `commit`.
 *
 *   stage()   reads current state, validates a COMPLETE set of absolute
 *             post-transaction values, and mutates nothing. Returns either a
 *             rejection or a runtime token.
 *   commit()  applies a token. Every expected failure was already caught.
 *
 * This is what lets the future Planner stay pure: it computes the balances a
 * transaction would produce, asks Accounts whether they are legal, and puts
 * the answer in its plan - all without anything being written. If any single
 * update in the set is invalid, the whole transaction is rejected and no
 * partial state exists to unwind.
 *
 * ── Absolute values, not deltas ────────────────────────────────
 *
 * An update carries the value a balance will HAVE, not the amount it changes
 * by. A delta is only meaningful against a specific prior value, so a
 * misapplied one corrupts silently.
 *
 * See docs/STAGE_A_LLD.md sections B.3 and F.
 */

import { MAX_BALANCE, MAX_SUPPLY } from "../domain/units.js";
import type { AssetId, Market } from "../domain/units.js";

export type UserId = number;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * Why a set of balance changes is being made.
 *
 * `trade` moves value between accounts and may never change the supply of
 * anything. `credit` mints assets and must change the supply by exactly the
 * amount it mints. Accounts needs to know which, so that it can tell an
 * intended credit apart from a trade that has accidentally created money -
 * but it holds no authentication or matching policy of its own.
 */
export type UpdateKind = "trade" | "credit";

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

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type AccountsRejectionCode =
  | "INVALID_USER_ID"
  | "UNSUPPORTED_ASSET"
  | "NOT_A_BIGINT"
  | "DUPLICATE_BALANCE_UPDATE"
  | "DUPLICATE_SUPPLY_UPDATE"
  | "NEGATIVE_AVAILABLE"
  | "NEGATIVE_LOCKED"
  | "BALANCE_LIMIT_EXCEEDED"
  | "NEGATIVE_SUPPLY"
  | "SUPPLY_LIMIT_EXCEEDED"
  | "SUPPLY_DECREASED"
  | "SUPPLY_CHANGED_BY_TRADE"
  | "UNKNOWN_ACCOUNT"
  | "CONSERVATION_VIOLATED";

export interface StageRejected {
  readonly ok: false;
  readonly code: AccountsRejectionCode;
  readonly message: string;
}

export interface StageAccepted {
  readonly ok: true;
  readonly staged: StagedBalances;
  /**
   * Accounts this transaction will bring into existence when committed.
   *
   * Exposed because account creation is authoritative state, so the future
   * TransactionPlan must record it explicitly rather than leaving it implicit
   * in a balance row. This is plain serializable data, unlike the token.
   */
  readonly createdAccounts: readonly UserId[];
}

export type StageResult = StageAccepted | StageRejected;

/** Thrown when a token is forged, stale, foreign or already used. */
export class StaleStagedBalancesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleStagedBalancesError";
  }
}

/** Thrown for a lookup that can only be a programming error. */
export class AccountsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountsError";
  }
}

// ---------------------------------------------------------------------------
// The staging token
// ---------------------------------------------------------------------------

/**
 * An opaque, single-use, instance-bound handle to a validated update.
 *
 * It is RUNTIME ONLY and must never be embedded in a TransactionPlan: a plan
 * is serializable, deterministic data destined for a WAL record, whereas this
 * is a pointer to validation work done in this process a moment ago.
 *
 * Its contents live in a module-private WeakMap, so nothing outside this file
 * can read or forge one. That is the whole mechanism - no locks, no
 * concurrency primitives, no transaction manager.
 */
export class StagedBalances {
  /** @internal - constructed only by Accounts.stage. */
  public constructor() {
    Object.freeze(this);
  }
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
}

export const DEFAULT_LIMITS: AccountLimits = Object.freeze({
  maxBalance: MAX_BALANCE,
  maxSupply: MAX_SUPPLY,
});

// ---------------------------------------------------------------------------

const ZERO: BalanceView = Object.freeze({ available: 0n, locked: 0n });

function key(userId: UserId, asset: AssetId): string {
  return `${userId}:${asset}`;
}

export class Accounts {
  readonly #market: Market;
  readonly #limits: AccountLimits;

  /** Only non-zero balances are stored; a missing slot reads as zero. */
  readonly #balances = new Map<string, { available: bigint; locked: bigint }>();
  readonly #supply = new Map<AssetId, bigint>();
  /** Existence is authoritative state, separate from holding a balance. */
  readonly #accounts = new Set<UserId>();

  /** Bumped on every commit, so a token prepared earlier becomes stale. */
  #revision = 0;

  /**
   * @param limits Defaults to the production bounds. Tests may pass reduced
   *   ones to reach boundaries that are otherwise unreachable - with
   *   `maxSupply` above `maxBalance`, an ordinary transfer can be made to
   *   exceed a recipient's cap. This is constructor configuration, not a
   *   mutation hatch: there is no public method that changes a limit, and the
   *   Engine will always construct with the defaults.
   */
  public constructor(market: Market, limits: AccountLimits = DEFAULT_LIMITS) {
    this.#market = market;
    this.#limits = Object.freeze({ ...limits });
  }

  // ── Lookup ───────────────────────────────────────────────────

  /** True once the account has been credited at least once. */
  public exists(userId: UserId): boolean {
    return this.#accounts.has(userId);
  }

  /**
   * The balance held in `asset`.
   *
   * An UNKNOWN account reads as zero, exactly like a known account holding
   * nothing. The two are distinguished by `exists()`, never by this method -
   * a balance of zero is a legitimate state and must not be confused with
   * absence.
   *
   * @throws AccountsError for an asset outside the configured market. The
   *   engine only ever asks about configured assets, so this is a bug rather
   *   than a business outcome.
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

  /** Current revision. A token is only valid against the revision it saw. */
  public get revision(): number {
    return this.#revision;
  }

  #assertSupportedAsset(asset: AssetId): void {
    if (asset !== this.#market.base && asset !== this.#market.quote) {
      throw new AccountsError(
        `asset "${String(asset).slice(0, 32)}" is not configured for this market ` +
        `(${this.#market.base}/${this.#market.quote})`,
      );
    }
  }

  // ── Staging ──────────────────────────────────────────────────

  /**
   * Validate a complete set of absolute post-transaction values.
   *
   * Mutates nothing, whatever the outcome. Cost is proportional to the number
   * of updates, never to the number of accounts.
   */
  public stage(
    kind: UpdateKind,
    balanceUpdates: readonly BalanceUpdate[],
    supplyUpdates: readonly SupplyUpdate[],
  ): StageResult {
    const rejectWith = (code: AccountsRejectionCode, message: string): StageRejected =>
      ({ ok: false, code, message });

    // Per-asset running totals for the conservation check (section 4 of the
    // review). Proportional to the updates, not to the account collection.
    const balanceDeltaByAsset = new Map<AssetId, bigint>();
    const seenBalanceKeys = new Set<string>();
    const seenSupplyAssets = new Set<AssetId>();
    const createdAccounts: UserId[] = [];
    const copiedBalances: BalanceUpdate[] = [];
    const copiedSupply: SupplyUpdate[] = [];

    for (const u of balanceUpdates) {
      if (!Number.isInteger(u.userId) || u.userId < 1 || u.userId > Number.MAX_SAFE_INTEGER) {
        return rejectWith("INVALID_USER_ID", `userId must be an integer in 1..2^53-1, got ${String(u.userId)}`);
      }
      if (u.asset !== this.#market.base && u.asset !== this.#market.quote) {
        return rejectWith("UNSUPPORTED_ASSET", `asset "${String(u.asset).slice(0, 32)}" is not configured`);
      }
      if (typeof u.availableAfter !== "bigint" || typeof u.lockedAfter !== "bigint") {
        return rejectWith("NOT_A_BIGINT", `balances for user ${u.userId} ${u.asset} must be bigint`);
      }

      const k = key(u.userId, u.asset);
      if (seenBalanceKeys.has(k)) {
        return rejectWith("DUPLICATE_BALANCE_UPDATE", `two updates for user ${u.userId} ${u.asset}`);
      }
      seenBalanceKeys.add(k);

      if (u.availableAfter < 0n) {
        return rejectWith("NEGATIVE_AVAILABLE", `available for user ${u.userId} ${u.asset} would be ${u.availableAfter}`);
      }
      if (u.lockedAfter < 0n) {
        return rejectWith("NEGATIVE_LOCKED", `locked for user ${u.userId} ${u.asset} would be ${u.lockedAfter}`);
      }

      const combined = u.availableAfter + u.lockedAfter;
      if (combined > this.#limits.maxBalance) {
        return rejectWith(
          "BALANCE_LIMIT_EXCEEDED",
          `available + locked for user ${u.userId} ${u.asset} would be ${combined}, ` +
          `above the limit of ${this.#limits.maxBalance}`,
        );
      }

      // An ordinary trading update may not bring an account into existence.
      // Only an administrative credit may.
      if (!this.#accounts.has(u.userId)) {
        if (kind !== "credit") {
          return rejectWith("UNKNOWN_ACCOUNT", `user ${u.userId} does not exist and a ${kind} update cannot create one`);
        }
        if (!createdAccounts.includes(u.userId)) createdAccounts.push(u.userId);
      }

      const before = this.#balances.get(k);
      const combinedBefore = before === undefined ? 0n : before.available + before.locked;
      const delta = combined - combinedBefore;
      balanceDeltaByAsset.set(u.asset, (balanceDeltaByAsset.get(u.asset) ?? 0n) + delta);

      copiedBalances.push(Object.freeze({
        userId: u.userId, asset: u.asset,
        availableAfter: u.availableAfter, lockedAfter: u.lockedAfter,
      }));
    }

    for (const s of supplyUpdates) {
      if (s.asset !== this.#market.base && s.asset !== this.#market.quote) {
        return rejectWith("UNSUPPORTED_ASSET", `supply asset "${String(s.asset).slice(0, 32)}" is not configured`);
      }
      if (seenSupplyAssets.has(s.asset)) {
        return rejectWith("DUPLICATE_SUPPLY_UPDATE", `two supply updates for ${s.asset}`);
      }
      seenSupplyAssets.add(s.asset);

      if (typeof s.supplyAfter !== "bigint") {
        return rejectWith("NOT_A_BIGINT", `supply for ${s.asset} must be bigint`);
      }
      if (s.supplyAfter < 0n) {
        return rejectWith("NEGATIVE_SUPPLY", `supply for ${s.asset} would be ${s.supplyAfter}`);
      }
      if (s.supplyAfter > this.#limits.maxSupply) {
        return rejectWith("SUPPLY_LIMIT_EXCEEDED", `supply for ${s.asset} would be ${s.supplyAfter}, above ${this.#limits.maxSupply}`);
      }

      const supplyBefore = this.#supply.get(s.asset) ?? 0n;
      if (s.supplyAfter < supplyBefore) {
        // There are no withdrawals in Stage A, so credited supply is monotonic.
        return rejectWith("SUPPLY_DECREASED", `supply for ${s.asset} would fall from ${supplyBefore} to ${s.supplyAfter}`);
      }
      if (kind === "trade" && s.supplyAfter !== supplyBefore) {
        return rejectWith("SUPPLY_CHANGED_BY_TRADE", `a trade may not change the supply of ${s.asset}`);
      }

      copiedSupply.push(Object.freeze({ asset: s.asset, supplyAfter: s.supplyAfter }));
    }

    // ── Incremental asset conservation ────────────────────────
    //
    // For every asset this transaction touches, the total change in balances
    // must equal the change in credited supply. A trade moves value, so its
    // supply delta is zero and the balance deltas must cancel exactly. A
    // credit mints, so the two must match the minted amount.
    //
    // Nonnegative, bounded balances alone do not catch a trade that credits
    // the buyer without debiting the seller: both sides look individually
    // legal. This is the check that catches it.
    const touched = new Set<AssetId>([...balanceDeltaByAsset.keys(), ...seenSupplyAssets]);
    for (const asset of touched) {
      const balanceDelta = balanceDeltaByAsset.get(asset) ?? 0n;
      const supplyBefore = this.#supply.get(asset) ?? 0n;
      const supplyAfter = copiedSupply.find((s) => s.asset === asset)?.supplyAfter ?? supplyBefore;
      const supplyDelta = supplyAfter - supplyBefore;
      if (balanceDelta !== supplyDelta) {
        return rejectWith(
          "CONSERVATION_VIOLATED",
          `${asset}: balances change by ${balanceDelta} but supply changes by ${supplyDelta}; ` +
          `a ${kind} must account for every unit it moves`,
        );
      }
    }

    const token = new StagedBalances();
    stagedInternals.set(token, {
      owner: this,
      revision: this.#revision,
      balances: Object.freeze(copiedBalances),
      supply: Object.freeze(copiedSupply),
      createdAccounts: Object.freeze([...createdAccounts]),
      consumed: false,
    });

    return { ok: true, staged: token, createdAccounts: Object.freeze([...createdAccounts]) };
  }

  // ── Commit ───────────────────────────────────────────────────

  /**
   * Apply a staged update.
   *
   * Every EXPECTED failure was caught during staging, so this does not reject
   * for business reasons. That is not the same as "cannot fail": an unexpected
   * internal error remains possible, and if one occurs after writing has begun
   * the state may be partially mutated. The Engine must then apply the
   * fail-stop policy - this class does not attempt to roll back.
   *
   * @throws StaleStagedBalancesError if the token is forged, foreign, already
   *   used, or was prepared against an earlier revision. Detected before any
   *   mutation, so the state is untouched when it throws.
   */
  public commit(staged: StagedBalances): void {
    const internals = stagedInternals.get(staged);
    if (internals === undefined) {
      throw new StaleStagedBalancesError("not a staged update produced by this module");
    }
    if (internals.owner !== this) {
      throw new StaleStagedBalancesError("staged against a different Accounts instance");
    }
    if (internals.consumed) {
      throw new StaleStagedBalancesError("this staged update has already been committed");
    }
    if (internals.revision !== this.#revision) {
      throw new StaleStagedBalancesError(
        `staged against revision ${internals.revision}, current revision is ${this.#revision}`,
      );
    }

    internals.consumed = true;

    for (const u of internals.balances) {
      this.#accounts.add(u.userId);
      const k = key(u.userId, u.asset);
      if (u.availableAfter === 0n && u.lockedAfter === 0n) {
        // Zero balances are not stored. Existence is unaffected.
        this.#balances.delete(k);
      } else {
        this.#balances.set(k, { available: u.availableAfter, locked: u.lockedAfter });
      }
    }
    for (const s of internals.supply) {
      this.#supply.set(s.asset, s.supplyAfter);
    }

    this.#revision++;
  }

  // ── Inspection ───────────────────────────────────────────────

  /** Every account known to exist, sorted. A copy; the internal Set is private. */
  public knownAccounts(): readonly UserId[] {
    return Object.freeze([...this.#accounts].sort((a, b) => a - b));
  }

  /**
   * Deterministic fingerprint of all authoritative state: balances, account
   * existence, credited supply and the revision. Sorted keys, BigInt as
   * decimal strings, so two equal states always produce an identical string.
   */
  public fingerprint(): string {
    const balances = [...this.#balances.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v.available.toString()}/${v.locked.toString()}`);
    const supply = [...this.#supply.entries()]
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
   * O(accounts), so it is deliberately NOT on the transaction path - the
   * incremental conservation check in `stage` covers that case in O(updates).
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
