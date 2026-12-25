/**
 * The journal: exclusive ownership, the decision sequence, and the durability
 * boundary itself.
 *
 * It owns the lock, the writer and the next decision sequence, and offers
 * exactly two recording operations plus open/close. It applies nothing to the
 * engine: *appended*, *durable* and *applied* are three distinct states
 * (`docs/WAL_FORMAT.md` §6) and the journal is responsible only for the first
 * two.
 */

import { createMarket, type Market } from "../domain/units.js";
import type { Counters, ResolvedTransaction } from "../engine/Planner.js";
import type { UserId } from "../state/Accounts.js";
import type { AuthorityDomain } from "../queue/identity.js";

import { decodeRecord, encodeRecord, type WalRecord } from "./codec.js";
import { WalLock } from "./lock.js";
import { scanLog, logExists, type ScanOutcome } from "./scanner.js";
import { reachCrash } from "./crashpoints.js";
import { WalWriter } from "./writer.js";

export interface DecisionIdentity {
  readonly domain: AuthorityDomain;
  readonly identity: string;
  readonly idempotencyKey: string | null;
  readonly userId: UserId;
}

export class WalRecoveryError extends Error {
  public constructor(message: string, public readonly scan?: ScanOutcome) {
    super(message);
    this.name = "WalRecoveryError";
  }
}

/** What a scan plus decode found, before anything is applied to an engine. */
export interface RecoveredLog {
  readonly market: Market;
  readonly genesisCounters: Counters;
  readonly records: readonly WalRecord[];
  /** Bytes discarded as a permitted tail repair, and why. */
  readonly repairedTailBytes: number;
  readonly appendOffset: number;
}

export class Journal {
  #decisionSeq: number;
  #closed = false;
  readonly #lock: WalLock;
  readonly #writer: WalWriter;

  private constructor(
    public readonly directory: string,
    lock: WalLock,
    writer: WalWriter,
    public readonly market: Market,
    nextDecisionSeq: number,
  ) {
    this.#lock = lock;
    this.#writer = writer;
    this.#decisionSeq = nextDecisionSeq;
  }

  public get nextDecisionSeq(): number { return this.#decisionSeq; }
  public get appendOffset(): number { return this.#writer.offset; }
  public get failed(): Error | null { return this.#writer.failed; }

  /**
   * Create a new log, writing and syncing its genesis record.
   *
   * Genesis is durable before any decision can be recorded, so a log can never
   * hold transactions whose market is unknown.
   */
  public static create(directory: string, market: Market, counters: Counters): Journal {
    const lock = WalLock.acquire(directory);
    try {
      if (logExists(directory)) {
        throw new WalRecoveryError(`a log already exists at ${directory}; use Journal.open to recover it`);
      }
      const writer = WalWriter.create(directory);
      try {
        writer.appendDurable(encodeRecord({ type: "genesis", decisionSeq: 0, market, counters }));
      } catch (error) {
        writer.close();
        throw error;
      }
      return new Journal(directory, lock, writer, market, 1);
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  /**
   * Read an existing log and take ownership of it.
   *
   * Decodes every record and validates the sequence, but applies nothing - the
   * caller replays `records` into an engine. Separating the two keeps "the log
   * is readable" distinct from "the state is reconstructable".
   */
  public static open(directory: string, expectedMarket: Market): { journal: Journal; recovered: RecoveredLog } {
    const lock = WalLock.acquire(directory);
    try {
      if (!logExists(directory)) {
        throw new WalRecoveryError(`no log at ${directory}; use Journal.create to start one`);
      }
      const recovered = readLog(directory, expectedMarket);
      const writer = WalWriter.open(directory, recovered.appendOffset);
      const last = recovered.records[recovered.records.length - 1];
      const nextDecisionSeq = last === undefined ? 1 : last.decisionSeq + 1;
      return {
        journal: new Journal(directory, lock, writer, recovered.market, nextDecisionSeq),
        recovered,
      };
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  /**
   * Record an accepted transaction and make it durable.
   *
   * Returns once fsync has completed. The caller applies the transaction
   * afterwards and not before: nothing authoritative may move ahead of this.
   */
  public async recordAccepted(id: DecisionIdentity, transaction: ResolvedTransaction): Promise<number> {
    const decisionSeq = this.#take();
    const frame = encodeRecord({
      type: "accepted", decisionSeq,
      domain: id.domain, identity: id.identity, idempotencyKey: id.idempotencyKey,
      userId: id.userId, transaction,
    });
    reachCrash("beforeAppend");
    this.#writer.append(frame);
    reachCrash("afterAppendBeforeFsync");
    await this.#writer.syncAsync();
    return decisionSeq;
  }

  /**
   * Record a deterministic business rejection and make it durable.
   *
   * A rejection advances no financial identifier, but it IS a decision: a
   * retry under the same key must still be rejected after a restart, even if
   * later credits would now make the order affordable. That guarantee cannot
   * be met unless the rejection is durable before it is returned, which is why
   * this exists at all.
   */
  public async recordRejected(id: DecisionIdentity, code: string, message: string): Promise<number> {
    const decisionSeq = this.#take();
    const frame = encodeRecord({
      type: "rejected", decisionSeq,
      domain: id.domain, identity: id.identity, idempotencyKey: id.idempotencyKey,
      userId: id.userId,
      rejection: { code, message: message.slice(0, 1024) },
    });
    reachCrash("beforeAppend");
    this.#writer.append(frame);
    reachCrash("afterAppendBeforeFsync");
    await this.#writer.syncAsync();
    return decisionSeq;
  }

  #take(): number {
    if (this.#closed) throw new WalRecoveryError("the journal is closed");
    const seq = this.#decisionSeq;
    this.#decisionSeq += 1;
    return seq;
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#writer.close();
    this.#lock.release();
  }
}

/**
 * Scan, decode and sequence-check a log without taking ownership.
 *
 * Exported for tooling and tests; `Journal.open` uses it under the lock.
 */
export function readLog(directory: string, expectedMarket: Market): RecoveredLog {
  const scan = scanLog(directory);

  if (scan.kind === "corrupt") {
    // Never silently discarded: an interior suffix may hold acknowledged
    // transactions, so the log is preserved for investigation.
    throw new WalRecoveryError(
      `the write-ahead log at ${directory} is corrupt and will not be repaired automatically. ${scan.reason} `
      + `${scan.framesBefore.length} intact record(s) precede it. The log has NOT been modified.`,
      scan,
    );
  }

  const frames = scan.kind === "clean" ? scan.frames : scan.frames;
  const repairedTailBytes = scan.kind === "torn-tail" ? scan.discardableBytes : 0;

  if (frames.length === 0) {
    throw new WalRecoveryError(`the log at ${directory} holds no complete record, not even genesis`, scan);
  }

  // ── Genesis defines the market; nothing else may be read before it ──
  const genesis = decodeRecord(null, (frames[0] as { payload: Buffer }).payload, createMarket);
  if (genesis.type !== "genesis") {
    throw new WalRecoveryError(`the first record of ${directory} is a ${genesis.type} record, not genesis`, scan);
  }
  assertSameMarket(genesis.market, expectedMarket, directory);

  const records: WalRecord[] = [genesis];
  for (let i = 1; i < frames.length; i++) {
    const record = decodeRecord(genesis.market, (frames[i] as { payload: Buffer }).payload);
    if (record.type === "genesis") {
      throw new WalRecoveryError(`a second genesis record appears at decision ${record.decisionSeq}`, scan);
    }
    // Contiguous and strictly increasing. A gap means records are missing,
    // and a repeat means the sequence was reused - neither is recoverable by
    // guessing which is right.
    if (record.decisionSeq !== i) {
      throw new WalRecoveryError(
        `decision sequence is not contiguous: record ${i} declares decisionSeq ${record.decisionSeq}`,
        scan,
      );
    }
    records.push(record);
  }

  return {
    market: genesis.market,
    genesisCounters: genesis.counters,
    records: Object.freeze(records),
    repairedTailBytes,
    appendOffset: scan.appendOffset,
  };
}

/**
 * Refuse a log written for a different market.
 *
 * Recorded amounts are integers in the market's own units, so reinterpreting
 * them under a different `baseDecimals` would silently rescale every balance
 * in the log. Stage B hit exactly this: a market with `baseDecimals` 6 opened
 * over a database written with 8 reserved a million quote units where the
 * stored data implied ten thousand.
 */
function assertSameMarket(recorded: Market, expected: Market, directory: string): void {
  const fields: ReadonlyArray<keyof Market> = [
    "base", "quote", "baseDecimals", "quoteDecimals", "tickSize", "lotSize",
    "baseScale", "maxAlignedPrice", "maxAlignedQuantity", "maxNotional",
  ];
  for (const f of fields) {
    if (recorded[f] !== expected[f]) {
      throw new WalRecoveryError(
        `the log at ${directory} was written for a different market: ${String(f)} is ${String(recorded[f])} in the log `
        + `but ${String(expected[f])} in this configuration. Recorded amounts are integers in the log's own units, `
        + "so continuing would reinterpret every balance at the wrong scale.",
      );
    }
  }
}
