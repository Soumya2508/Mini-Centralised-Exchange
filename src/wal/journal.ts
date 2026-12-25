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
import { MAX_PAYLOAD_BYTES } from "./format.js";
import { WalLock } from "./lock.js";
import { scanLog, logExists, type ScanOutcome } from "./scanner.js";
import { reachCrash } from "./crashpoints.js";
import { WalWriter } from "./writer.js";

/**
 * The longest rejection message a record carries.
 *
 * Applied to the LIVE outcome as well as the persisted one. Previously only
 * the record was truncated, so a long message came back in full before a
 * restart and clipped afterwards - the same key returning two different
 * answers, which is exactly what an idempotency guarantee is supposed to
 * rule out.
 */
export const MAX_REJECTION_MESSAGE = 1024;

export function boundMessage(message: string): string {
  return message.length <= MAX_REJECTION_MESSAGE ? message : message.slice(0, MAX_REJECTION_MESSAGE);
}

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
    let writer: WalWriter | null = null;
    try {
      if (logExists(directory)) {
        throw new WalRecoveryError(`a log already exists at ${directory}; use Journal.open to recover it`);
      }
      writer = WalWriter.create(directory);
      writer.appendDurable(encodeRecord({ type: "genesis", decisionSeq: 0, market, counters }));
      const journal = new Journal(directory, lock, writer, market, 1);
      writer = null;                 // ownership transferred; do not close it below
      return journal;
    } catch (error) {
      // Both the descriptor and the lock are released on every failure path.
      // Leaking the descriptor would hold the file open for the life of the
      // process, and leaving the lock would block every later startup with a
      // message telling an operator to remove it by hand.
      if (writer !== null) writer.close();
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
    let writer: WalWriter | null = null;
    try {
      if (!logExists(directory)) {
        throw new WalRecoveryError(`no log at ${directory}; use Journal.create to start one`);
      }
      const recovered = readLog(directory, expectedMarket);
      // Opening synchronises the retained prefix, so a durability failure here
      // refuses startup rather than exposing state that may not survive.
      writer = WalWriter.open(directory, recovered.appendOffset);
      const last = recovered.records[recovered.records.length - 1];
      const nextDecisionSeq = last === undefined ? 1 : last.decisionSeq + 1;
      const journal = new Journal(directory, lock, writer, recovered.market, nextDecisionSeq);
      writer = null;
      return { journal, recovered };
    } catch (error) {
      if (writer !== null) writer.close();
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
    return this.#record((decisionSeq) => encodeRecord({
      type: "accepted", decisionSeq,
      domain: id.domain, identity: id.identity, idempotencyKey: id.idempotencyKey,
      userId: id.userId, transaction,
    }));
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
    return this.#record((decisionSeq) => encodeRecord({
      type: "rejected", decisionSeq,
      domain: id.domain, identity: id.identity, idempotencyKey: id.idempotencyKey,
      userId: id.userId,
      rejection: { code, message: boundMessage(message) },
    }));
  }

  /**
   * Append one decision durably, advancing the sequence only once it is there.
   *
   * The sequence used to be consumed before the append. Any failure after
   * that - an oversized frame, a write error - left the number spent with no
   * record carrying it, so the next successful record would sit one past the
   * log's last and recovery would refuse the whole log for a sequence gap
   * that no crash had caused.
   *
   * The candidate is therefore encoded, size-checked and appended first, and
   * `#decisionSeq` moves only afterwards. A refused oversized frame now costs
   * nothing at all: no sequence, no bytes, no financial mutation.
   */
  /**
   * Append an accepted transaction WITHOUT synchronising.
   *
   * For group commit, where one barrier covers several appends. The decision
   * sequence is still committed only after a COMPLETE append, so a failed or
   * oversized frame spends nothing - the record either exists in the file or
   * it does not, and recovery reads whichever is true.
   *
   * Appended is not durable. The caller must not acknowledge anything until
   * `sync()` has returned.
   */
  public async appendAccepted(id: DecisionIdentity, transaction: ResolvedTransaction): Promise<number> {
    return this.#record((decisionSeq) => encodeRecord({
      type: "accepted", decisionSeq,
      domain: id.domain, identity: id.identity, idempotencyKey: id.idempotencyKey,
      userId: id.userId, transaction,
    }), false);
  }

  public async appendRejected(id: DecisionIdentity, code: string, message: string): Promise<number> {
    return this.#record((decisionSeq) => encodeRecord({
      type: "rejected", decisionSeq,
      domain: id.domain, identity: id.identity, idempotencyKey: id.idempotencyKey,
      userId: id.userId,
      rejection: { code, message: boundMessage(message) },
    }), false);
  }

  /** One barrier covering every append so far. */
  public async sync(): Promise<void> {
    if (this.#closed) throw new WalRecoveryError("the journal is closed");
    await this.#writer.syncAsync();
  }

  async #record(encode: (decisionSeq: number) => Buffer, durable = true): Promise<number> {
    if (this.#closed) throw new WalRecoveryError("the journal is closed");

    // Headroom first: past the safe-integer range an increment can silently
    // fail to change the value, which would reuse a decision sequence.
    const candidate = this.#decisionSeq;
    if (!Number.isSafeInteger(candidate) || candidate >= Number.MAX_SAFE_INTEGER) {
      throw new WalRecoveryError(
        `the decision sequence has reached ${candidate}, the safe-integer limit; no further decision can be `
        + "recorded without risking a reused sequence",
      );
    }

    const frame = encode(candidate);
    if (frame.length > MAX_PAYLOAD_BYTES) {
      // Refused before anything is spent. A transaction this large would be a
      // sweep across an implausible number of makers; the limit exists so one
      // corrupt length cannot drive a huge allocation, and the same bound has
      // to be enforced on the way out.
      throw new WalRecoveryError(
        `this decision encodes to ${frame.length} bytes, above the ${MAX_PAYLOAD_BYTES}-byte frame limit; `
        + "it has not been recorded and no decision sequence was consumed",
      );
    }

    reachCrash("beforeAppend");
    this.#writer.append(frame);
    reachCrash("afterAppendBeforeFsync");
    if (durable) await this.#writer.syncAsync();
    // Committed on a complete APPEND. Under group commit the covering barrier
    // comes later; the frame is in the file either way, so the sequence it
    // carries is spent either way.
    this.#decisionSeq = candidate + 1;
    return candidate;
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
