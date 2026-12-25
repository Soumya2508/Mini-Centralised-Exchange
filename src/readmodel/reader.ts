/**
 * Reading resolved decisions out of the WAL, strictly read-only.
 *
 * This is the projector's only contact with authoritative storage. It opens
 * the log for reading, consumes frames inside an authorised range, and never
 * writes, truncates, repairs or locks anything. It does not acquire the
 * writer's ownership lock, because holding it would stop the exchange.
 */

import * as fs from "node:fs";

import { createMarket, type Market } from "../domain/units.js";
import { decodeRecord } from "./../wal/codec.js";
import { scanIncrementally } from "../wal/incremental.js";
import { genesisDigest, logPath } from "../wal/scanner.js";
import type { ProjectableDecision } from "./apply.js";
import { ProjectionError, advanceChain } from "./cursor.js";

export interface ReadRange {
  /** Where to start: must be an exact frame boundary. */
  readonly fromOffset: number;
  readonly fromDecisionSeq: number;
  /** The authorised durable boundary; nothing past it may be consumed. */
  readonly untilOffset: number;
  /**
   * The authorised decision SEQUENCE. Bounding by offset alone is not enough:
   * an announced sequence that understates its offset would authorise records
   * the sequence does not name, and consumption followed the offset without
   * complaint.
   */
  readonly untilDecisionSeq: number;
  /** Stop once this many decisions, or this many bytes, have been gathered. */
  readonly maxDecisions: number;
  readonly maxBytes: number;
  /** The chain value as of `fromOffset`. */
  readonly chain: string;
}

export interface ReadResult {
  readonly decisions: readonly ProjectableDecision[];
  readonly endOffset: number;
  readonly endDecisionSeq: number;
  readonly chain: string;
  readonly bytes: number;
}

/**
 * Read a bounded batch of decisions from the authorised prefix.
 *
 * Sequence continuity is enforced HERE, at the record-consumption layer,
 * rather than trusted from the scanner: a gap or a repeat means the log is not
 * what the cursor describes, and applying absolute values across a gap would
 * write a stale balance over a current one.
 */
export function readDecisions(directory: string, market: Market, range: ReadRange): ReadResult {
  const file = logPath(directory);
  const decisions: ProjectableDecision[] = [];
  let chain = range.chain;
  let endOffset = range.fromOffset;
  let endDecisionSeq = range.fromDecisionSeq - 1;
  let bytes = 0;

  if (range.untilOffset <= range.fromOffset) {
    return Object.freeze({ decisions, endOffset, endDecisionSeq, chain, bytes });
  }

  const outcome = scanIncrementally(file, (record) => {
    // The market constructor is needed to validate a genesis frame.
    const decoded = decodeRecord(market, record.payload, createMarket);
    if (decoded.type === "genesis") {
      // Genesis carries no financial effect. It still advances the chain,
      // because the chain covers consumed BYTES, not just decisions.
      chain = advanceChain(chain, record.payload);
      endOffset = record.endOffset;
      bytes += record.totalBytes;
      return;
    }
    const expected = endDecisionSeq + 1;
    if (decoded.decisionSeq !== expected) {
      throw new ProjectionError(
        `the log yielded decision ${decoded.decisionSeq} where ${expected} was expected: `
        + "the projection cursor does not describe this history",
      );
    }
    if (decoded.decisionSeq > range.untilDecisionSeq) {
      throw new ProjectionError(
        `the authorised boundary names decision ${range.untilDecisionSeq} but its offset `
        + `${range.untilOffset} covers decision ${decoded.decisionSeq}: the sequence and the offset `
        + "describe different points in the log",
      );
    }
    chain = advanceChain(chain, record.payload);
    endDecisionSeq = decoded.decisionSeq;
    endOffset = record.endOffset;
    bytes += record.totalBytes;
    decisions.push(Object.freeze({
      decisionSeq: decoded.decisionSeq,
      transaction: decoded.type === "accepted" ? decoded.transaction : null,
      endOffset: record.endOffset,
      frame: record.payload,
    }));
    if (decisions.length >= range.maxDecisions || bytes >= range.maxBytes) return false;
    return;
  }, { fromOffset: range.fromOffset, untilOffset: range.untilOffset });

  if (outcome.kind === "corrupt") {
    // Corruption or truncation inside an AUTHORISED range is never an
    // ordinary repairable tail: the writer published these bytes.
    throw new ProjectionError(
      `the authorised WAL prefix is unusable at offset ${outcome.offset}: ${outcome.reason}. `
      + "The projector never repairs the log; this requires the writer's attention.",
    );
  }
  // Having consumed the whole authorised range, the sequence reached must be
  // exactly the one announced. Anything else means the pair was inconsistent.
  if (endOffset === range.untilOffset && endDecisionSeq !== range.untilDecisionSeq) {
    throw new ProjectionError(
      `the authorised range ends at offset ${range.untilOffset} after decision ${endDecisionSeq}, `
      + `but the boundary names decision ${range.untilDecisionSeq}: inconsistent sequence/offset pair`,
    );
  }
  return Object.freeze({ decisions, endOffset, endDecisionSeq, chain, bytes });
}

/**
 * Confirm an announced boundary is consistent with the log on disk.
 *
 * A stale boundary file left behind by a REPLACED history is the case this
 * catches. Recreating a log in the same directory with the same market and
 * counters produces an identical genesis digest, so the digest alone cannot
 * tell the difference - and a stale file claiming decision 6 at offset 5,293
 * was accepted against a 928-byte log.
 */
export function assertBoundaryFitsLog(
  directory: string, boundary: { decisionSeq: number; walOffset: number },
): void {
  if (!Number.isSafeInteger(boundary.decisionSeq) || boundary.decisionSeq < 0) {
    throw new ProjectionError(`the announced decision sequence ${boundary.decisionSeq} is not valid`);
  }
  if (!Number.isSafeInteger(boundary.walOffset) || boundary.walOffset < 0) {
    throw new ProjectionError(`the announced WAL offset ${boundary.walOffset} is not valid`);
  }
  const size = fs.statSync(logPath(directory)).size;
  if (boundary.walOffset > size) {
    throw new ProjectionError(
      `the announced boundary covers ${boundary.walOffset} bytes but the log holds ${size}: `
      + "it was left behind by a replaced or truncated history",
    );
  }
}

/**
 * Recompute the chain from genesis to `offset` and compare it with `expected`.
 *
 * Done once on startup. A mismatch means the projection was built against a
 * different history - replaced, diverged or rewritten - and continuing would
 * mix two projections.
 */
export function verifyChain(directory: string, offset: number, expected: string): void {
  if (offset === 0) return;
  const file = logPath(directory);
  const size = fs.statSync(file).size;
  if (offset > size) {
    throw new ProjectionError(
      `the cursor is at offset ${offset} but the log is only ${size} bytes: `
      + "the projection is ahead of the log it was built from",
    );
  }
  let chain = "0".repeat(64);
  const outcome = scanIncrementally(file, (record) => {
    chain = advanceChain(chain, record.payload);
  }, { untilOffset: offset });
  if (outcome.kind === "corrupt") {
    throw new ProjectionError(`verifying the projection's history failed: ${outcome.reason}`);
  }
  if (chain !== expected) {
    throw new ProjectionError(
      `the projection's history chain is ${expected.slice(0, 16)}... but this log's first ${offset} `
      + `bytes chain to ${chain.slice(0, 16)}...; the read model belongs to a different history`,
    );
  }
}

/**
 * The market the log's genesis record declares.
 *
 * The WAL is authoritative for what market a history belongs to. A projection
 * must agree with it rather than with whatever a caller happens to pass, or
 * recorded values get reinterpreted under the wrong decimal scale.
 */
export function genesisMarket(directory: string): Market {
  let found: Market | null = null;
  scanIncrementally(logPath(directory), (record) => {
    // null: the market is what we are trying to LEARN, not something to
    // check the record against.
    const decoded = decodeRecord(null, record.payload, createMarket);
    if (decoded.type === "genesis") found = decoded.market;
    return false;
  });
  if (found === null) throw new ProjectionError(`the log at ${directory} has no genesis record`);
  return found;
}

export { genesisDigest };
