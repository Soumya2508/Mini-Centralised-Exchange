/**
 * The WAL scanner: read frames in order and classify how the log ends.
 *
 * Framing only. Whether a record's CONTENTS make sense is the codec's
 * question; this module answers whether the bytes form intact frames and where
 * the next append belongs.
 *
 * The distinction it exists to make: a trailing frame that is merely
 * INCOMPLETE is the signature of a crash during a write and may be truncated
 * under the documented crash model. A frame that is complete but WRONG, or any
 * damage before the last frame, is corruption - it may contain acknowledged
 * transactions, so it is never discarded. Failing closed and keeping the log
 * for investigation is the only safe response.
 */

import { createHash } from "node:crypto";

import { scanIncrementally } from "./incremental.js";
import * as fs from "node:fs";
import * as path from "node:path";

import { decodeFrame, type FrameFailure } from "./format.js";
import { LOG_FILENAME } from "./writer.js";

export interface ScannedFrame {
  readonly payload: Buffer;
  readonly offset: number;
  readonly totalBytes: number;
}

export type ScanOutcome =
  /** Every byte in the file forms an intact frame. */
  | { readonly kind: "clean"; readonly frames: readonly ScannedFrame[]; readonly appendOffset: number }
  /**
   * Intact frames followed by a partial trailing frame. Truncating to
   * `appendOffset` is PERMITTED under the crash model: the bytes beyond it were
   * never completed, so no caller can have been acknowledged for them.
   */
  | {
      readonly kind: "torn-tail";
      readonly frames: readonly ScannedFrame[];
      readonly appendOffset: number;
      readonly discardableBytes: number;
      readonly failure: FrameFailure;
    }
  /**
   * Damage that must NOT be repaired automatically: a complete frame that is
   * wrong, or trailing bytes that are not a plausibly-interrupted write.
   */
  | {
      readonly kind: "corrupt";
      readonly framesBefore: readonly ScannedFrame[];
      readonly offset: number;
      readonly failure: FrameFailure;
      readonly reason: string;
    };

export function logPath(directory: string): string {
  return path.join(directory, LOG_FILENAME);
}

export function logExists(directory: string): boolean {
  return fs.existsSync(logPath(directory));
}

/**
 * Read and classify the whole log.
 *
 * The file is read into memory in one go, which is adequate while Stage D keeps
 * the full WAL and no snapshots: recovery already replays every record, so the
 * log is bounded by what one process can replay. Snapshots and compaction are
 * later checkpoints and will make streaming necessary.
 */
export function scanLog(directory: string): ScanOutcome {
  const buffer = fs.readFileSync(logPath(directory));
  const frames: ScannedFrame[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const result = decodeFrame(buffer, offset);
    if (result.ok) {
      frames.push({ payload: result.payload, offset, totalBytes: result.totalBytes });
      offset += result.totalBytes;
      continue;
    }

    const failure = result.failure;
    // Only an INCOMPLETE trailing frame may be truncated, and only because the
    // bytes stop where the file stops. Anything else is present-and-wrong.
    if (failure.kind === "incomplete") {
      return {
        kind: "torn-tail",
        frames,
        appendOffset: offset,
        discardableBytes: buffer.length - offset,
        failure,
      };
    }
    return {
      kind: "corrupt",
      framesBefore: frames,
      offset,
      failure,
      reason: describe(failure, offset, buffer.length),
    };
  }

  return { kind: "clean", frames, appendOffset: offset };
}

/**
 * `atEnd` is NOT claimed. When a header is damaged its payload length is
 * unknown, so whether another frame follows cannot be determined - saying
 * "the final frame" would be a guess. The offset and the file size are stated
 * instead and the reader can draw the conclusion.
 */
function describe(failure: FrameFailure, offset: number, fileBytes: number): string {
  const where = `at byte ${offset} of ${fileBytes}`;
  switch (failure.kind) {
    case "bad-magic":
      return `the frame ${where} does not begin with the WAL magic (found 0x${failure.found}). `
        + "Bytes are present but are not a frame header, so this is not an interrupted write.";
    case "bad-header-checksum":
      return `the header checksum ${where} does not match (expected ${failure.expected}, computed ${failure.found}). `
        + "The recorded payload length cannot be trusted, so the span of this frame is unknown and the "
        + "remainder of the log cannot be read past it.";
    case "unsupported-version":
      return `the frame ${where} declares format version ${failure.found}, which this build does not support. `
        + "Reading it under a different version's rules could misinterpret financial amounts.";
    case "reserved-flags-set":
      return `the frame ${where} sets reserved flags (0x${failure.found.toString(16)}), so it was written by a build with semantics this one does not implement.`;
    case "invalid-length":
      return `the frame ${where} declares a payload length of ${failure.found}, outside the permitted range, `
        + "yet its header checksum matched - so the writer recorded an impossible length rather than the bytes decaying.";
    case "bad-payload-checksum":
      return `the payload checksum ${where} does not match (expected ${failure.expected}, computed ${failure.found}). `
        + "The frame is COMPLETE, so this is not an interrupted write: a whole record is wrong, and it may hold "
        + "an acknowledged transaction. It is not discarded.";
    case "incomplete":
      return `the frame ${where} needs ${failure.needed} bytes but only ${failure.available} remain.`;
  }
}

/**
 * SHA-256 of the log's genesis frame: which ORIGIN this log has.
 *
 * Note what this does and does not identify. Two logs created for the same
 * market with the same initial counters have byte-identical genesis frames, so
 * this does not identify a log INSTANCE - it identifies the market and
 * counters it started from. Distinguishing histories that share an origin
 * requires a digest over consumed records, not over genesis alone.
 */
export function genesisDigest(directory: string): string {
  let digest: string | null = null;
  scanIncrementally(logPath(directory), (record) => {
    digest = createHash("sha256").update(record.payload).digest("hex");
    return false;
  });
  if (digest === null) throw new Error(`the log at ${directory} has no genesis record`);
  return digest;
}
