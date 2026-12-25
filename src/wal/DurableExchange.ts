/**
 * A durable exchange: engine, journal and command bus, recovered from the log.
 *
 * Owns all three and exposes none of them. The engine is never handed out, so
 * there is no path by which a financial mutation can happen without first
 * being recorded - which is the whole point of the ownership contract that
 * review 14 required before WAL integration.
 */

import { createMarket, type Market } from "../domain/units.js";
import { ExchangeEngine } from "../engine/ExchangeEngine.js";
import type { Counters, ResolvedTransaction } from "../engine/Planner.js";
import {
  CommandBus, DEFAULT_IDEMPOTENCY_CAPACITY,
  type BatchStats, type BusOptions, type BusStats, type CachedOutcome, type DurabilityMode,
  type SubmissionOutcome, type SubmitRequest, type Watermarks,
} from "../queue/CommandBus.js";
import { scopeKey } from "../queue/identity.js";
import type { BalanceView, UserId } from "../state/Accounts.js";
import type { OrderRecord } from "../state/OrderStore.js";

import { Journal, WalRecoveryError, type RecoveredLog } from "./journal.js";
import { logExists } from "./scanner.js";
import { checkRecordSemantics, checkRejectionSemantics } from "./semantics.js";
import type { WalRecord } from "./codec.js";

export interface RecoveryReport {
  /** True when the directory held no log and genesis was written. */
  readonly created: boolean;
  readonly decisionsReplayed: number;
  readonly acceptedReplayed: number;
  readonly rejectedReplayed: number;
  readonly idempotencyKeysRestored: number;
  readonly repairedTailBytes: number;
  readonly countersAfterRecovery: Counters;
  readonly invariantFailures: readonly string[];
  readonly durationMs: number;
}

export interface DurableOptions extends Omit<BusOptions, "journal"> {
  /** Counters for a brand-new log. Defaults to all ones. */
  readonly initialCounters?: Counters;
}

const GENESIS_COUNTERS: Counters = Object.freeze({ nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });



export class DurableExchange {
  #closed = false;
  #shutdown: Promise<void> | null = null;

  /** True once shutdown has finished, not merely begun. */
  public get closed(): boolean { return this.#closed; }

  readonly #bus: CommandBus;
  readonly #journal: Journal;

  private constructor(
    bus: CommandBus,
    journal: Journal,
    public readonly market: Market,
    public readonly recovery: RecoveryReport,
  ) {
    this.#bus = bus;
    this.#journal = journal;
  }

  /**
   * Open the exchange at `directory`, recovering if a log is present.
   *
   * Recovery order is fixed and each step depends on the one before it:
   * take ownership, read and sequence-check the log, rebuild state by applying
   * recorded results, restore the idempotency registry, verify the integrated
   * invariants, and only then accept commands.
   */
  public static open(directory: string, marketInput: unknown, options: DurableOptions = {}): DurableExchange {
    const startedAt = Date.now();
    const market = createMarket(marketInput);
    const initialCounters = options.initialCounters ?? GENESIS_COUNTERS;

    if (!logExists(directory)) {
      const journal = Journal.create(directory, market, initialCounters);
      try {
        const engine = new ExchangeEngine(marketInput, initialCounters);
        const bus = CommandBus.adoptRecoveredEngine(engine, { ...options, journal });
        // Genesis is decision 0 and is already durable, so the boundaries are
        // its sequence and the offset after its frame - not zero bytes.
        bus.seedRecoveredWatermarks(0, journal.appendOffset);
        return new DurableExchange(bus, journal, market, {
          created: true, decisionsReplayed: 0, acceptedReplayed: 0, rejectedReplayed: 0,
          idempotencyKeysRestored: 0, repairedTailBytes: 0,
          countersAfterRecovery: initialCounters, invariantFailures: [],
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        journal.close();
        throw error;
      }
    }

    const { journal, recovered } = Journal.open(directory, market);
    try {
      const engine = new ExchangeEngine(marketInput, recovered.genesisCounters);
      const replay = replayInto(engine, recovered);
      const bus = CommandBus.adoptRecoveredEngine(engine, { ...options, journal });

      // ── Recovered keys are authoritative, so they must all fit ──
      //
      // The registry refuses NEW keys when full and never evicts, which is
      // right for live traffic. Recovery is different: these decisions have
      // already been made and acknowledged, so dropping any of them would
      // silently re-enable a duplicate execution. If the configured capacity
      // cannot hold them, startup refuses and says what to raise.
      const capacity = options.idempotencyCapacity ?? DEFAULT_IDEMPOTENCY_CAPACITY;
      if (replay.decisions.size > capacity) {
        throw new WalRecoveryError(
          `the log holds ${replay.decisions.size} idempotency decisions but the registry is configured for `
          + `${capacity}. Dropping any of them would allow a recovered decision to execute a second time, so `
          + "startup is refused; raise idempotencyCapacity to at least the number of retained decisions.",
        );
      }
      for (const [scoped, seeded] of replay.decisions) {
        bus.seedRecoveredDecision(scoped, seeded.identity, seeded.outcome);
      }
      // Every boundary is the end of the retained, validated and synchronised
      // prefix: these records are durable by definition, their effects are
      // applied, and nothing about them is pending.
      const lastRecord = recovered.records[recovered.records.length - 1];
      bus.seedRecoveredWatermarks(lastRecord?.decisionSeq ?? 0, recovered.appendOffset);

      // Integrated invariants BEFORE admission: a log that replays without
      // error can still describe an inconsistent exchange, and finding that
      // out after accepting orders would be too late.
      const invariantFailures = engine.checkInvariants();
      if (invariantFailures.length > 0) {
        throw new WalRecoveryError(
          `the log at ${directory} replayed completely but the resulting state fails `
          + `${invariantFailures.length} invariant(s): ${invariantFailures.join("; ")}. `
          + "Command admission is refused.",
        );
      }

      return new DurableExchange(bus, journal, market, {
        created: false,
        decisionsReplayed: recovered.records.length - 1,
        acceptedReplayed: replay.accepted,
        rejectedReplayed: replay.rejected,
        idempotencyKeysRestored: replay.decisions.size,
        repairedTailBytes: recovered.repairedTailBytes,
        countersAfterRecovery: engine.counters,
        invariantFailures,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      journal.close();
      throw error;
    }
  }

  // ── Submission ──
  public submit(request: SubmitRequest): Promise<SubmissionOutcome> { return this.#bus.submit(request); }
  public submitAdmin(request: SubmitRequest): Promise<SubmissionOutcome> { return this.#bus.submitAdmin(request); }

  // ── Read-only delegation. No method returns the engine or the journal. ──
  public get stats(): BusStats { return this.#bus.stats; }
  public get poisoned(): boolean { return this.#bus.poisoned; }
  public get nextDecisionSeq(): number { return this.#journal.nextDecisionSeq; }
  public get durability(): DurabilityMode { return this.#bus.durability; }
  /** Diagnostic, and readable while speculative state exists. */
  public watermarks(): Watermarks { return this.#bus.watermarks(); }
  public batchStats(): BatchStats { return this.#bus.batchStats(); }
  public get walBytes(): number { return this.#journal.appendOffset; }
  public counters(): Counters { return this.#bus.counters(); }
  public balanceOf(userId: UserId, asset: string): BalanceView { return this.#bus.balanceOf(userId, asset); }
  public supplyOf(asset: string): bigint { return this.#bus.supplyOf(asset); }
  public orderOf(orderId: number): OrderRecord | undefined { return this.#bus.orderOf(orderId); }
  public allOrders(): readonly OrderRecord[] { return this.#bus.allOrders(); }
  public knownAccounts(): readonly UserId[] { return this.#bus.knownAccounts(); }
  public bestBid(): bigint | null { return this.#bus.bestBid(); }
  public bestAsk(): bigint | null { return this.#bus.bestAsk(); }
  public checkInvariants(): readonly string[] { return this.#bus.checkInvariants(); }

  /**
   * Finish admitted work, then close the journal and release ownership.
   *
   * A second caller awaits the SAME completion rather than returning
   * immediately: previously the flag was set first, so a concurrent caller
   * saw "already closed" and returned while the first was still draining -
   * and could then observe a half-shut exchange it believed was shut.
   */
  public async shutdown(): Promise<void> {
    if (this.#shutdown !== null) return this.#shutdown;
    this.#shutdown = (async () => {
      try {
        await this.#bus.shutdown();
      } finally {
        // The journal and its lock are released even if draining threw;
        // leaving the directory owned would block every later startup.
        this.#journal.close();
        this.#closed = true;
      }
    })();
    return this.#shutdown;
  }
}

interface SeededDecision {
  readonly identity: string;
  /** A post-admission decision: accepted or a deterministic business rejection. */
  readonly outcome: CachedOutcome;
}

/**
 * Apply every recorded result to a fresh engine.
 *
 * Accepted transactions are re-staged and applied through the engine's own
 * `prepareRecorded`, so each one passes the same component checks a live
 * transaction does - conservation, the quantity identity, the book's resting
 * check - without the matching algorithm being re-run. Rejected decisions
 * change no state at all; they exist to restore idempotency.
 */
function replayInto(engine: ExchangeEngine, recovered: RecoveredLog): {
  accepted: number;
  rejected: number;
  decisions: Map<string, SeededDecision>;
} {
  const decisions = new Map<string, SeededDecision>();
  let accepted = 0;
  let rejected = 0;

  for (const record of recovered.records) {
    if (record.type === "genesis") continue;

    let outcome: CachedOutcome;
    if (record.type === "accepted") {
      // Checked against the state this record is about to be applied TO, not
      // against the final state: a maker's open quantity, a cancellation's
      // owner and a credit's prior balance are all properties of the moment,
      // and checking them afterwards would be checking a different world.
      const problem = checkRecordSemantics(recovered.market, record, engine);
      if (problem !== null) {
        throw new WalRecoveryError(
          `decision ${record.decisionSeq} (transaction ${record.transaction.transactionSeq}) is not a coherent `
          + `recorded result: ${problem}. A checksum proves the bytes are the ones written, not that they describe `
          + "anything this engine could have produced.",
        );
      }
      outcome = applyRecorded(engine, record.transaction, record.decisionSeq);
      accepted += 1;
    } else {
      const problem = checkRejectionSemantics(record);
      if (problem !== null) {
        throw new WalRecoveryError(
          `decision ${record.decisionSeq} is not a coherent recorded rejection: ${problem}`,
        );
      }
      // Deliberately NOT re-evaluated against current state: a previously
      // rejected underfunded order must stay rejected under its original key
      // even though later credits have since funded the account.
      outcome = Object.freeze({
        status: "rejected" as const,
        code: record.rejection.code, message: record.rejection.message, duplicate: false,
      });
      rejected += 1;
    }

    if (record.idempotencyKey !== null) {
      const scoped = scopeKey(record.domain, record.userId, record.idempotencyKey);
      if (decisions.has(scoped)) {
        throw new WalRecoveryError(
          `idempotency key ${JSON.stringify(record.idempotencyKey)} for user ${record.userId} appears twice in the log `
          + `(decision ${record.decisionSeq}); one key names one decision`,
        );
      }
      decisions.set(scoped, { identity: record.identity, outcome });
    }
  }

  return { accepted, rejected, decisions };
}

function applyRecorded(engine: ExchangeEngine, transaction: ResolvedTransaction, decisionSeq: number): CachedOutcome {
  const prepared = engine.prepareRecorded(transaction);
  if (!prepared.ok) {
    throw new WalRecoveryError(
      `decision ${decisionSeq} (transaction ${transaction.transactionSeq}) could not be prepared during recovery: `
      + `${prepared.code} - ${prepared.message}`,
    );
  }
  const applied = engine.applyPrepared(prepared.decision);
  if (!applied.ok) {
    throw new WalRecoveryError(
      `decision ${decisionSeq} (transaction ${transaction.transactionSeq}) could not be applied during recovery: `
      + `${applied.kind}`,
    );
  }
  return Object.freeze({ status: "accepted" as const, transaction: applied.transaction, duplicate: false });
}

export { WalRecoveryError };
export type { WalRecord };
