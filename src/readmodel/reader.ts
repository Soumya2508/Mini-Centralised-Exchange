/**
 * Reading resolved decisions out of the WAL, strictly read-only.
 *
 * This is the projector's only contact with authoritative storage. It opens
 * the log for reading, consumes frames inside an authorised range, and never
 * writes, truncates, repairs or locks anything. It does not acquire the
 * writer's ownership lock, because holding it would stop the exchange.
 */

import * as fs from "node:fs";
import { createHash } from "node:crypto";

import { createMarket, type Market } from "../domain/units.js";
import { decodeRecord } from "./../wal/codec.js";
import { scanIncrementally } from "../wal/incremental.js";
import { logPath } from "../wal/scanner.js";
import type { ProjectableDecision } from "./apply.js";
import { ProjectionError, advanceChain } from "./cursor.js";

export interface ReadRange {
  /** Where to start: must be an exact frame boundary. */
  readonly fromOffset: number;
  readonly fromDecisionSeq: number;
  /** The authorised durable boundary; nothing past it may be consumed. */
  readonly untilOffset: number;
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
    throw new ProjectionError(
      `the authorised WAL prefix is unusable at offset ${outcome.offset}: ${outcome.reason}. `
      + "The projector never repairs the log; this requires the writer's attention.",
    );
  }
  return Object.freeze({ decisions, endOffset, endDecisionSeq, chain, bytes });
}

/** The digest of the log's genesis frame: which history this is. */
export function genesisDigest(directory: string): string {
  const file = logPath(directory);
  let digest: string | null = null;
  scanIncrementally(file, (record) => {
    digest = createHash("sha256").update(record.payload).digest("hex");
    return false;
  });
  if (digest === null) throw new ProjectionError(`the log at ${directory} has no genesis record`);
  return digest;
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
