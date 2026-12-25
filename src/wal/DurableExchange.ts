/**
 * A durable exchange: engine, journal and command bus, recovered from the log.
 *
 * Owns all three and exposes none of them. The engine is never handed out, so
 * there is no path by which a financial mutation can happen without first
 * being recorded - which is the whole point of the ownership contract that
 * review 14 required before WAL integration.
 */

import { hrtime } from "node:process";
import * as path from "node:path";

import { createMarket, type Market } from "../domain/units.js";
import { ExchangeEngine } from "../engine/ExchangeEngine.js";
import type { Counters, ResolvedTransaction } from "../engine/Planner.js";
import {
  type AdmissionRecord,
  CommandBus, DEFAULT_IDEMPOTENCY_CAPACITY,
  type BatchStats, type BusOptions, type BusStats, type CachedOutcome, type DurabilityMode,
  type SubmissionOutcome, type SubmitRequest, type Watermarks,
} from "../queue/CommandBus.js";
import { scopeKey } from "../queue/identity.js";
import { BoundaryPublisher } from "../readmodel/boundary.js";
import type { BalanceView, UserId } from "../state/Accounts.js";
import type { OrderRecord } from "../state/OrderStore.js";

import { Journal, WalRecoveryError } from "./journal.js";
import { genesisDigest, logExists } from "./scanner.js";
import { reachCrash } from "./crashpoints.js";
import { checkRecordSemantics, checkRejectionSemantics } from "./semantics.js";
import {
  assertOffsetMatchesSequence, listSnapshots, publishSnapshot, pruneSnapshots,
  readSnapshotFile, walPrefixDigest,
  SnapshotError, type SnapshotContents,
} from "./snapshot.js";
import type { WalRecord } from "./codec.js";

export interface RecoveryTimings {
  /** Reading, decoding and validating checkpoint contents, digest excluded. */
  readonly snapshotLoadNs: number;
  /** Re-reading the covered WAL prefix to verify the history binding. */
  readonly digestVerifyNs: number;
  /** Streaming and semantically validating the decisions after the checkpoint. */
  readonly tailReplayNs: number;
  readonly totalNs: number;
}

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
  /**
   * Where startup time went. Reported because recovery cost is NOT constant
   * in total history: verifying the prefix digest reads every byte the
   * checkpoint covers, so it grows with the log even when the number of
   * replayed decisions does not.
   */
  readonly timings: RecoveryTimings;
  /** The snapshot generation used, or null for a full replay. */
  readonly snapshotUsed: number | null;
  /** Generations that were discovered but refused, with the reason. */
  readonly snapshotsRejected: readonly string[];
}

/**
 * What one checkpoint cost, broken down by phase.
 *
 * The phases are reported separately because which one dominates is a
 * measurement, not an assumption: capturing and serializing state scales with
 * the number of accounts and resting orders, digesting the covered prefix
 * scales with the length of history behind it, and the file work includes two
 * fsyncs whose cost depends on how many bytes they flush, not merely on how
 * many calls are made.
 *
 * All of them block the consumer, so `blockingNs` is their sum.
 */
export interface SnapshotTimings {
  /** Reading coherent state out of the engine. */
  readonly captureNs: number;
  /** Digesting the covered WAL prefix (SHA-256), which re-reads history. */
  readonly digestNs: number;
  /** Turning state into bytes. */
  readonly serializeNs: number;
  /** Writing, fsyncing, renaming and fsyncing the directory. */
  readonly fileNs: number;
  /** Removing superseded generations. */
  readonly pruneNs: number;
  /**
   * The COMPLETE interval during which no decision could execute. Every phase
   * above is synchronous on the consumer's thread, so this is their sum - not
   * capture alone.
   */
  readonly blockingNs: number;
  readonly totalNs: number;
}

export interface SnapshotOutcome {
  readonly decisionSeq: number;
  readonly bytes: number;
  readonly pauseMs: number;
  readonly timings: SnapshotTimings;
  readonly accounts: number;
  readonly orders: number;
  readonly retainedDecisions: number;
}

export interface DurableOptions extends Omit<BusOptions, "journal"> {
  /** Counters for a brand-new log. Defaults to all ones. */
  readonly initialCounters?: Counters;
  /**
   * Take a snapshot every N published decisions. 0 disables automatic
   * snapshots; manual capture is always available.
   *
   * A tuning parameter, not a product requirement.
   */
  readonly snapshotInterval?: number;
  /** Completed generations to retain. At least two. */
  readonly keepSnapshots?: number;
}

const GENESIS_COUNTERS: Counters = Object.freeze({ nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });



export class DurableExchange {
  #closed = false;
  #lastSnapshotSeq = 0;
  readonly #snapshotFailures: string[] = [];
  #snapshotInterval = 0;
  #boundaryPublisher: BoundaryPublisher | null = null;
  #keepSnapshots = 2;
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
    const startedNs = hrtime.bigint();
    const market = createMarket(marketInput);
    const initialCounters = options.initialCounters ?? GENESIS_COUNTERS;
    const snapshotInterval = options.snapshotInterval ?? 0;
    const keepSnapshots = Math.max(2, options.keepSnapshots ?? 2);

    if (!logExists(directory)) {
      const journal = Journal.create(directory, market, initialCounters);
      try {
        const engine = new ExchangeEngine(marketInput, initialCounters);
        const bus = CommandBus.adoptRecoveredEngine(engine, { ...options, journal });
        // Genesis is decision 0 and is already durable, so the boundaries are
        // its sequence and the offset after its frame - not zero bytes.
        bus.seedRecoveredWatermarks(0, journal.appendOffset);
        const fresh = new DurableExchange(bus, journal, market, {
          created: true, decisionsReplayed: 0, acceptedReplayed: 0, rejectedReplayed: 0,
          idempotencyKeysRestored: 0, repairedTailBytes: 0,
          countersAfterRecovery: initialCounters, invariantFailures: [],
          durationMs: Date.now() - startedAt,
          timings: {
            snapshotLoadNs: 0, digestVerifyNs: 0, tailReplayNs: 0,
            totalNs: Number(hrtime.bigint() - startedNs),
          },
          snapshotUsed: null, snapshotsRejected: [],
        });
        fresh.#snapshotInterval = snapshotInterval;
        fresh.#keepSnapshots = keepSnapshots;
        return fresh;
      } catch (error) {
        journal.close();
        throw error;
      }
    }

    // ── Ownership first, then snapshot selection, then streaming ──
    let engine: ExchangeEngine | null = null;
    let seeded = new Map<string, SeededDecision>();
    let usedSnapshot: { decisionSeq: number; path: string } | null = null;
    const rejectedSnapshots: string[] = [];
    let accepted = 0;
    let rejected = 0;
    let usedOffset = 0;
    let snapshotLoadNs = 0n;
    let digestVerifyNs = 0n;
    let replayStartedAt = 0n;
    let replayNs = 0n;

    const opened = Journal.openStreaming(directory, market, () => {
      // Try each completed generation, newest first. An unusable one falls
      // back to an older snapshot and finally to full replay, because the WAL
      // is authoritative and a checkpoint is only an optimisation.
      for (const candidate of listSnapshots(directory)) {
        const loadStarted = hrtime.bigint();
        try {
          const contents = readSnapshotFile(candidate.path);
          // Verifying the covered prefix reads history back, so it is timed
          // apart from loading and validating the checkpoint itself.
          const digestStarted = hrtime.bigint();
          assertSnapshotUsable(directory, contents, market, candidate);
          const digestEnded = hrtime.bigint();
          digestVerifyNs += digestEnded - digestStarted;
          // Build into LOCALS and adopt only once every step has succeeded.
          // Assigning `engine` before `seedFromSnapshot` could leave a
          // partially restored engine behind when a later step threw: if every
          // remaining candidate then failed too, recovery would replay the
          // whole log on top of state restored from a checkpoint it had
          // already refused.
          const restored = ExchangeEngine.restore(marketInput, contents.state);
          const restoredDecisions = seedFromSnapshot(contents);
          engine = restored;
          seeded = restoredDecisions;
          usedSnapshot = candidate;
          usedOffset = contents.walOffset;
          // Everything but the digest: read, decode, validate, restore.
          snapshotLoadNs += (hrtime.bigint() - loadStarted) - (digestEnded - digestStarted);
          break;
        } catch (error) {
          // A bad checkpoint is not a bad log. It is recorded and skipped, and
          // nothing it produced is kept.
          engine = null;
          seeded = new Map<string, SeededDecision>();
          usedSnapshot = null;
          usedOffset = 0;
          snapshotLoadNs += hrtime.bigint() - loadStarted;
          rejectedSnapshots.push(`${path.basename(candidate.path)}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // On the full-replay path the engine is NOT constructed here: the log's
      // own genesis record is authoritative for where the counters started,
      // and it has not been read yet. Constructing from defaults here is what
      // discarded operator-chosen initial identifiers and reissued ones
      // already reserved. It is built when genesis arrives, below.
      //
      // The offset was read when the checkpoint was validated; re-reading and
      // re-decoding the file to recover one field would do the work twice.
      const from = usedSnapshot === null ? { fromOffset: 0, fromDecisionSeq: 1 } : {
        fromOffset: usedOffset,
        fromDecisionSeq: (usedSnapshot as { decisionSeq: number }).decisionSeq + 1,
      };
      replayStartedAt = hrtime.bigint();
      return {
        ...from,
        visit: (record): void => {
          if (record.type === "genesis") {
            // The market is already established; the COUNTERS are not.
            if (engine === null) {
              engine = new ExchangeEngine(marketInput, record.counters);
            }
            return;
          }
          if (engine === null) {
            throw new WalRecoveryError(
              `decision ${record.decisionSeq} was reached before any genesis record established the counters`,
            );
          }
          const target = engine as ExchangeEngine;
          if (record.type === "accepted") {
            const problem = checkRecordSemantics(market, record, target);
            if (problem !== null) {
              throw new WalRecoveryError(
                `decision ${record.decisionSeq} (transaction ${record.transaction.transactionSeq}) is not a coherent `
                + `recorded result: ${problem}. A checksum proves the bytes are the ones written, not that they `
                + "describe anything this engine could have produced.",
              );
            }
            const outcome = applyRecorded(target, record.transaction, record.decisionSeq);
            accepted += 1;
            if (record.idempotencyKey !== null) {
              addDecision(seeded, scopeKey(record.domain, record.userId, record.idempotencyKey), record.identity, outcome, record.decisionSeq);
            }
          } else {
            const problem = checkRejectionSemantics(record);
            if (problem !== null) {
              throw new WalRecoveryError(`decision ${record.decisionSeq} is not a coherent recorded rejection: ${problem}`);
            }
            rejected += 1;
            if (record.idempotencyKey !== null) {
              addDecision(seeded, scopeKey(record.domain, record.userId, record.idempotencyKey), record.identity, Object.freeze({
                status: "rejected" as const, code: record.rejection.code, message: record.rejection.message, duplicate: false,
              }), record.decisionSeq);
            }
          }
        },
      };
    });

    // Streaming happened inside openStreaming; replayStartedAt was taken just
    // before the visitor was handed over.
    replayNs = replayStartedAt === 0n ? 0n : hrtime.bigint() - replayStartedAt;

    // streamLog refuses a log with no genesis when reading from offset zero,
    // so this cannot normally happen; it is asserted rather than assumed,
    // because the alternative is silently inventing counters.
    if (engine === null) {
      throw new WalRecoveryError(
        `the log at ${directory} produced no engine: no checkpoint was usable and no genesis record was replayed`,
      );
    }

    const journal = opened.journal;
    try {
      const built = engine as unknown as ExchangeEngine;
      const bus = CommandBus.adoptRecoveredEngine(built, { ...options, journal });
      const capacity = options.idempotencyCapacity ?? DEFAULT_IDEMPOTENCY_CAPACITY;
      if (seeded.size > capacity) {
        throw new WalRecoveryError(
          `the log and snapshot hold ${seeded.size} idempotency decisions but the registry is configured for `
          + `${capacity}. Dropping any of them would allow a recovered decision to execute a second time, so `
          + "startup is refused; raise idempotencyCapacity to at least the number of retained decisions.",
        );
      }
      for (const [scoped, entry] of seeded) {
        bus.seedRecoveredDecision(scoped, entry.identity, entry.outcome);
      }
      bus.seedRecoveredWatermarks(opened.lastDecisionSeq, opened.appendOffset);

      const invariantFailures = built.checkInvariants();
      if (invariantFailures.length > 0) {
        throw new WalRecoveryError(
          `the log at ${directory} replayed completely but the resulting state fails `
          + `${invariantFailures.length} invariant(s): ${invariantFailures.join("; ")}. `
          + "Command admission is refused.",
        );
      }

      const recoveredExchange = new DurableExchange(bus, journal, market, {
        created: false,
        decisionsReplayed: opened.records - (usedSnapshot === null ? 1 : 0),
        acceptedReplayed: accepted,
        rejectedReplayed: rejected,
        idempotencyKeysRestored: seeded.size,
        repairedTailBytes: opened.repairedTailBytes,
        countersAfterRecovery: built.counters,
        invariantFailures,
        durationMs: Date.now() - startedAt,
        timings: {
          snapshotLoadNs: Number(snapshotLoadNs),
          digestVerifyNs: Number(digestVerifyNs),
          tailReplayNs: Number(replayNs),
          totalNs: Number(hrtime.bigint() - startedNs),
        },
        snapshotUsed: usedSnapshot === null ? null : (usedSnapshot as { decisionSeq: number }).decisionSeq,
        snapshotsRejected: rejectedSnapshots,
      });
      recoveredExchange.#snapshotInterval = snapshotInterval;
      recoveredExchange.#keepSnapshots = keepSnapshots;
      recoveredExchange.#lastSnapshotSeq = usedSnapshot === null ? 0 : (usedSnapshot as { decisionSeq: number }).decisionSeq;
      return recoveredExchange;
    } catch (error) {
      journal.close();
      throw error;
    }
  }

  // ── Submission ──
  public async submit(request: SubmitRequest): Promise<SubmissionOutcome> {
    const outcome = await this.#bus.submit(request);
    this.#announceBoundary();
    return outcome;
  }

  public async submitAdmin(request: SubmitRequest): Promise<SubmissionOutcome> {
    const outcome = await this.#bus.submitAdmin(request);
    this.#announceBoundary();
    return outcome;
  }

  /**
   * Tell a projector where the authorised boundary is, if one is configured.
   *
   * Coalesced inside the publisher, so this is a cheap no-op most of the time
   * and never more than one small file write per interval. It cannot fail the
   * submission: a projector that is not told simply lags.
   */
  #announceBoundary(): void {
    if (this.#boundaryPublisher === null) return;
    this.#boundaryPublisher.publish(this.publishedBoundary());
  }

  /**
   * Start announcing the published boundary for a projector to poll.
   *
   * Opt-in: an exchange with no projector writes nothing.
   */
  public announceBoundaryTo(intervalMs = 50): void {
    this.#boundaryPublisher = new BoundaryPublisher(
      this.#journal.directory, genesisDigest(this.#journal.directory), intervalMs,
      // The publisher reads the CURRENT boundary when its trailing timer
      // fires, rather than republishing a boundary that was throttled earlier.
      () => {
        const marks = this.#bus.watermarks();
        return { decisionSeq: marks.publishedSeq, walOffset: marks.publishedOffset };
      },
    );
    this.#boundaryPublisher.publish(this.publishedBoundary(), true);
  }

  /**
   * Stop announcing the boundary.
   *
   * The projector is unaffected in correctness: its cursor, not any
   * notification, decides where it resumes. It simply stops learning that
   * there is new work and idles until announcements return.
   */
  public stopAnnouncing(): void {
    this.#boundaryPublisher?.close();
    this.#boundaryPublisher = null;
  }

  /** Announce the final boundary after a clean drain. Never throws. */
  #publishFinalBoundary(): void {
    if (this.#boundaryPublisher === null) return;
    try {
      this.#boundaryPublisher.publish(this.publishedBoundary(), true);
    } catch { /* a notification failure never changes a committed outcome */ }
  }

  /** Clear the publisher's timer. Safe to call twice. */
  #closeBoundaryPublisher(): void {
    if (this.#boundaryPublisher === null) return;
    try {
      this.#boundaryPublisher.close();
    } catch { /* as above */ }
    this.#boundaryPublisher = null;
  }

  public get boundaryTrailingPending(): boolean {
    return this.#boundaryPublisher?.trailingPending ?? false;
  }

  public get boundaryWrites(): number { return this.#boundaryPublisher?.writes ?? 0; }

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

  /**
   * Begin recording admission order (opt-in diagnostic, off by default).
   *
   * Exposed for demonstrations that must EVIDENCE the order commands were
   * admitted in rather than infer it. Order identifiers cannot serve: they are
   * allocated during successful execution, so they omit every rejection and
   * every duplicate.
   */
  public recordAdmissions(capacity?: number): void {
    this.#bus.recordAdmissions(capacity);
  }

  /** The recorded admission order, oldest retained first. */
  public admissions(): readonly AdmissionRecord[] { return this.#bus.admissions(); }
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
  /**
   * Capture and publish a snapshot. Returns null when the exchange is not at a
   * committed boundary, rather than snapshotting speculative state.
   *
   * Capture happens through the consumer's own ownership boundary: mutation is
   * paused for the duration by draining to a committed boundary and taking the
   * state in one go. A background copy-on-write checkpoint would avoid the
   * pause, and is deliberately not built - the pause is measured instead, and
   * only evidence that it matters would justify the complexity.
   */
  public async snapshot(): Promise<SnapshotOutcome | null> {
    if (this.#closed || this.#shutdown !== null) return null;
    if (this.#bus.poisoned) return null;

    // Drain to a committed boundary. A counter threshold is not a reason to
    // snapshot while speculative state exists.
    for (let i = 0; i < 1_000; i++) {
      const w = this.#bus.watermarks();
      if (w.speculativeDecisions === 0 && w.publishedSeq === w.durableSeq && w.publishedSeq === w.appliedSeq) break;
      await new Promise<void>((r) => setImmediate(r));
    }
    // The drain above awaits, so shutdown may have begun in the meantime. A
    // checkpoint must not be published after the exchange has closed: the
    // guard at the top of this method is necessary but not sufficient.
    if (this.#closed || this.#shutdown !== null) return null;

    const marks = this.#bus.watermarks();
    if (marks.speculativeDecisions !== 0 || marks.publishedSeq !== marks.durableSeq || marks.publishedSeq !== marks.appliedSeq) {
      return null;
    }

    const startedAt = hrtime.bigint();
    let captureNs = 0n;
    let digestNs = 0n;
    let contents: SnapshotContents;
    try {
      // One coherent read, not independently timed reads while mutations
      // continue: nothing can execute between these calls because this is the
      // same turn the consumer is idle in.
      const accounts: Array<{ userId: UserId; asset: string; available: bigint; locked: bigint }> = [];
      for (const userId of this.#bus.knownAccounts()) {
        for (const asset of [this.market.base, this.market.quote]) {
          const b = this.#bus.balanceOf(userId, asset);
          if (b.available !== 0n || b.locked !== 0n) accounts.push({ userId, asset, available: b.available, locked: b.locked });
        }
      }
      const supply: Array<{ asset: string; supply: bigint }> = [];
      for (const asset of [this.market.base, this.market.quote]) {
        const total = this.#bus.supplyOf(asset);
        if (total !== 0n) supply.push({ asset, supply: total });
      }
      const orders = this.#bus.allOrders();
      const counters = this.#bus.counters();
      const decisions = this.#bus.retainedDecisions();
      captureNs = hrtime.bigint() - startedAt;

      // Digesting the covered prefix reads the log back, so it is measured
      // separately rather than folded into "writing the snapshot".
      const digestStarted = hrtime.bigint();
      const digest = walPrefixDigest(this.#journal.directory, marks.durableOffset);
      digestNs = hrtime.bigint() - digestStarted;

      contents = {
        schema: 1, market: this.market,
        decisionSeq: marks.durableSeq, walOffset: marks.durableOffset,
        walPrefixDigest: digest,
        state: { accounts, supply, orders, counters },
        decisions,
      };
    } catch (error) {
      // An optional checkpoint failure. The exchange is untouched.
      this.#snapshotFailures.push(error instanceof Error ? error.message : String(error));
      return null;
    }
    reachCrash("snapshotCaptured");
    try {
      const published = publishSnapshot(this.#journal.directory, contents);
      this.#lastSnapshotSeq = contents.decisionSeq;
      const pruneStarted = hrtime.bigint();
      pruneSnapshots(this.#journal.directory, this.#keepSnapshots);
      const pruneNs = Number(hrtime.bigint() - pruneStarted);
      // EVERY phase above runs synchronously on the consumer's own thread, so
      // the mutation-blocking interval is the whole of it - capture, digest,
      // serialization, file work and pruning alike. An earlier version of this
      // instrumentation ended the "pause" before publication and reported a
      // figure roughly three times smaller than the interval during which no
      // decision could execute.
      const totalNs = Number(hrtime.bigint() - startedAt);
      return {
        decisionSeq: contents.decisionSeq,
        bytes: published.bytes,
        pauseMs: Math.round(totalNs / 1_000_000),
        timings: {
          captureNs: Number(captureNs),
          digestNs: Number(digestNs),
          serializeNs: published.timings.serializeNs,
          fileNs: published.timings.fileNs,
          pruneNs,
          blockingNs: totalNs,
          totalNs,
        },
        accounts: contents.state.accounts.length,
        orders: contents.state.orders.length,
        retainedDecisions: contents.decisions.length,
      };
    } catch (error) {
      this.#snapshotFailures.push(error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  /**
   * The authorised published boundary, as ONE coherent value.
   *
   * A consumer must not sample a sequence and an offset separately and combine
   * them: between the two reads a batch can publish, pairing one batch's
   * sequence with the next batch's offset and authorising bytes the sequence
   * does not cover. This returns both from a single read, together with the
   * directory so a reader can identify which history they belong to.
   *
   * It reports PUBLISHED progress, not appended: a frame being present in the
   * file says it was written, not that it was fsynced, and durability must
   * never be inferred from file length.
   */
  public publishedBoundary(): { decisionSeq: number; walOffset: number; directory: string } {
    const marks = this.#bus.watermarks();
    return Object.freeze({
      decisionSeq: marks.publishedSeq,
      walOffset: marks.publishedOffset,
      directory: this.#journal.directory,
    });
  }

  /** Checkpoint failures so far. A snapshot failure is never fatal. */
  public get snapshotFailures(): readonly string[] { return this.#snapshotFailures; }
  public get lastSnapshotSeq(): number { return this.#lastSnapshotSeq; }

  /**
   * Take a snapshot if enough decisions have passed since the last one.
   *
   * CALLER-DRIVEN, not automatic. Nothing in the exchange schedules
   * checkpoints: no timer, no background task, and no hook inside the command
   * path. The owner decides when to call this, and it is a no-op unless the
   * decision threshold has been reached AND the exchange is at a verified
   * committed boundary - reaching the threshold is necessary but not
   * sufficient. Automatic scheduling is deliberately not implemented, so there
   * is no mechanism here that can checkpoint behind the owner's back.
   */
  public async maybeSnapshot(): Promise<SnapshotOutcome | null> {
    if (this.#snapshotInterval <= 0) return null;
    const published = this.#bus.watermarks().publishedSeq;
    if (published - this.#lastSnapshotSeq < this.#snapshotInterval) return null;
    return this.snapshot();
  }

  public async shutdown(): Promise<void> {
    if (this.#shutdown !== null) return this.#shutdown;
    this.#shutdown = (async () => {
      try {
        await this.#bus.shutdown();
        // The writer has drained, so this is the FINAL boundary. Announcing
        // it here is what lets a projector reach the writer's exact last
        // decision after a clean stop, rather than stalling one batch short.
        this.#publishFinalBoundary();
      } finally {
        // The journal and its lock are released even if draining threw;
        // leaving the directory owned would block every later startup.
        // Timers are cleared here too, on the failure path as well.
        this.#closeBoundaryPublisher();
        this.#journal.close();
        this.#closed = true;
      }
    })();
    return this.#shutdown;
  }
}

/**
 * Is this snapshot a usable checkpoint of THIS log?
 *
 * A valid checksum and a matching market are not enough: two logs created with
 * the same market have byte-identical genesis records, so a snapshot copied
 * from a different history would look perfectly valid. The prefix digest is
 * what rules that out - it covers exactly the bytes the snapshot claims to
 * checkpoint.
 */
function assertSnapshotUsable(
  directory: string, contents: SnapshotContents, expected: Market,
  candidate: { decisionSeq: number; path: string },
): void {
  if (contents.decisionSeq !== candidate.decisionSeq) {
    throw new SnapshotError(`the file names decision ${candidate.decisionSeq} but its contents say ${contents.decisionSeq}`);
  }
  for (const field of ["base", "quote", "baseDecimals", "quoteDecimals", "tickSize", "lotSize", "baseScale", "maxNotional"] as const) {
    if (contents.market[field] !== expected[field]) {
      throw new SnapshotError(`it was taken for a different market (${String(field)} differs)`);
    }
  }
  if (!Number.isSafeInteger(contents.walOffset) || contents.walOffset < 0) {
    throw new SnapshotError(`its WAL offset ${contents.walOffset} is not a valid byte offset`);
  }
  // That the offset is a frame boundary, follows a genesis record, and sits
  // exactly `decisionSeq` decisions into the log. The digest below proves the
  // bytes are the ones checkpointed; it says nothing about whether the offset
  // and the sequence describe the same point.
  assertOffsetMatchesSequence(directory, contents.walOffset, contents.decisionSeq);

  const actual = walPrefixDigest(directory, contents.walOffset);
  if (actual !== contents.walPrefixDigest) {
    throw new SnapshotError(
      `its WAL prefix digest is ${contents.walPrefixDigest.slice(0, 16)}... but this log's first `
      + `${contents.walOffset} bytes digest to ${actual.slice(0, 16)}...; it is a checkpoint of a different history`,
    );
  }
}

/** Rebuild the idempotency registry from a snapshot's retained decisions. */
function seedFromSnapshot(contents: SnapshotContents): Map<string, SeededDecision> {
  const out = new Map<string, SeededDecision>();
  for (const d of contents.decisions) {
    if (d.status === "rejected") {
      out.set(d.scoped, {
        identity: d.identity,
        outcome: Object.freeze({
          status: "rejected" as const, code: d.code ?? "REJECTED", message: d.message ?? "", duplicate: false,
        }),
      });
    } else {
      // The complete original outcome, so a retry returns exactly what the
      // first submission returned. The contract is that the same scoped key
      // and canonical command return the ORIGINAL result, not merely that the
      // key cannot execute twice.
      if (d.transaction === undefined) {
        throw new WalRecoveryError(
          `checkpointed decision ${JSON.stringify(d.scoped)} is accepted but carries no transaction`,
        );
      }
      out.set(d.scoped, {
        identity: d.identity,
        outcome: Object.freeze({
          status: "accepted" as const, transaction: d.transaction, duplicate: false,
        }),
      });
    }
  }
  return out;
}

function addDecision(
  into: Map<string, SeededDecision>, scoped: string, identity: string,
  outcome: CachedOutcome, decisionSeq: number,
): void {
  if (into.has(scoped) && into.get(scoped)?.identity !== identity) {
    throw new WalRecoveryError(
      `idempotency key scope ${JSON.stringify(scoped)} appears twice with different commands (decision ${decisionSeq})`,
    );
  }
  into.set(scoped, { identity, outcome });
}

interface SeededDecision {
  readonly identity: string;
  /** A post-admission decision: accepted or a deterministic business rejection. */
  readonly outcome: CachedOutcome;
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
