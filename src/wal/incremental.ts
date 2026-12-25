/**
 * Incremental WAL scanning.
 *
 * The recovery path used `readFileSync`, so a 1 GB log needed 1 GB of buffer
 * before a single byte was validated. This reads bounded chunks instead and
 * hands each frame to a callback as it is decoded, so nothing accumulates.
 *
 * A scanner that reads bounded chunks but retains every decoded record solves
 * nothing, which is why there is no array of records here at all: the caller
 * applies each one and keeps only the state it builds. Peak memory becomes
 * the reconstructed state plus one chunk plus at most one frame - independent
 * of how long the log is.
 *
 * Every guarantee of the whole-file scanner is preserved, because the rules
 * are per frame rather than per file: the header's own checksum is verified
 * before its length is trusted, frames are bounded, payload checksums are
 * verified, offsets are exact, and an incomplete trailing frame is
 * distinguished from a complete one that is wrong.
 */

import * as fs from "node:fs";

import { decodeFrame, FRAME_OVERHEAD, HEADER_SIZE, MAX_PAYLOAD_BYTES, type FrameFailure } from "./format.js";

/** 256 KiB. Large enough to hold many ordinary frames, small enough to be nothing. */
export const DEFAULT_CHUNK_BYTES = 256 * 1024;

export interface ScannedRecord {
  readonly payload: Buffer;
  readonly offset: number;
  readonly totalBytes: number;
  /** The offset just past this frame - where the next one begins. */
  readonly endOffset: number;
}

export type IncrementalOutcome =
  | { readonly kind: "clean"; readonly frames: number; readonly appendOffset: number }
  | {
      readonly kind: "torn-tail"; readonly frames: number; readonly appendOffset: number;
      readonly discardableBytes: number; readonly failure: FrameFailure;
    }
  | {
      readonly kind: "corrupt"; readonly frames: number; readonly offset: number;
      readonly failure: FrameFailure; readonly reason: string;
    }
  /** The caller asked to stop, having reached a boundary it cares about. */
  | { readonly kind: "stopped"; readonly frames: number; readonly offset: number };

export interface ScanOptions {
  /** Start here. Must be a frame boundary; a snapshot supplies one. */
  readonly fromOffset?: number;
  /**
   * Stop once a frame ends at or past this offset.
   *
   * A future CQRS reader consumes bounded ranges up to a durable offset; this
   * is how it says where that boundary is. Nothing beyond it is decoded.
   */
  readonly untilOffset?: number;
  readonly chunkBytes?: number;
  /** Called with a bounded digest of every byte consumed, for history binding. */
  readonly onBytes?: (chunk: Buffer) => void;
}

/**
 * Read frames from `directory`'s log, calling `visit` for each.
 *
 * `visit` returning false stops the scan cleanly - the caller has what it
 * needs. Throwing from `visit` propagates: a semantic failure is the caller's
 * to classify, not the scanner's.
 */
export function scanIncrementally(
  filePath: string,
  visit: (record: ScannedRecord) => boolean | void,
  options: ScanOptions = {},
): IncrementalOutcome {
  const chunkBytes = Math.max(options.chunkBytes ?? DEFAULT_CHUNK_BYTES, HEADER_SIZE);
  const from = options.fromOffset ?? 0;
  const until = options.untilOffset;

  if (!Number.isSafeInteger(from) || from < 0) {
    throw new RangeError(`scan offset must be a non-negative safe integer, got ${String(from)}`);
  }
  if (until !== undefined && (!Number.isSafeInteger(until) || until < from)) {
    throw new RangeError(`scan bound must be a safe integer at or after ${from}, got ${String(until)}`);
  }

  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (from > size) {
      throw new RangeError(`scan offset ${from} is beyond the log's ${size} bytes`);
    }
    if (until !== undefined && until > size) {
      throw new RangeError(`scan bound ${until} is beyond the log's ${size} bytes`);
    }
    // Never read past the authorised bound. Reading beyond it and discarding
    // afterwards would still touch bytes the caller has no right to, which
    // matters when the bound is a durability boundary rather than a hint.
    const ceiling = until ?? size;

    // `carry` holds the bytes of a frame that spans a chunk boundary. It can
    // never exceed one maximum frame, which is what bounds the memory.
    let carry = Buffer.alloc(0);
    let carryOffset = from;        // the log offset `carry` starts at
    let readAt = from;
    let frames = 0;
    let lastEnd = from;

    for (;;) {
      // Decode everything already buffered.
      for (;;) {
        const result = decodeFrame(carry, lastEnd - carryOffset);
        if (!result.ok) {
          if (result.failure.kind !== "incomplete") {
            return {
              kind: "corrupt", frames, offset: lastEnd, failure: result.failure,
              reason: describe(result.failure, lastEnd, size),
            };
          }
          break;                   // need more bytes
        }
        const endOffset = lastEnd + result.totalBytes;
        // STRICT bound: a frame that STARTS inside the authorised range but
        // ENDS past it is not inside the range, and must not be delivered.
        // Checking only the start of the next frame let a record beyond a
        // durable boundary reach the consumer.
        if (until !== undefined && endOffset > until) {
          if (lastEnd === until) return { kind: "stopped", frames, offset: lastEnd };
          // The authorised range ends INSIDE a frame. For a durable prefix
          // that is a contradiction - the writer does not publish a boundary
          // mid-record - so it is an explicit failure, never a repairable
          // trailing append.
          return {
            kind: "corrupt", frames, offset: lastEnd,
            failure: { kind: "invalid-length", found: result.totalBytes },
            reason: `the authorised range ends at ${until}, inside the frame at ${lastEnd} `
              + `which ends at ${endOffset}; a durable boundary never falls inside a record`,
          };
        }
        frames += 1;
        const stop = visit({
          payload: result.payload, offset: lastEnd,
          totalBytes: result.totalBytes, endOffset,
        });
        lastEnd = endOffset;
        if (stop === false) return { kind: "stopped", frames, offset: lastEnd };
        if (until !== undefined && lastEnd === until) {
          return { kind: "stopped", frames, offset: lastEnd };
        }
      }

      if (readAt >= ceiling) {
        const remaining = ceiling - lastEnd;
        if (remaining === 0) {
          return until === undefined
            ? { kind: "clean", frames, appendOffset: lastEnd }
            : { kind: "stopped", frames, offset: lastEnd };
        }
        // An explicitly AUTHORISED range that ends part-way through a frame is
        // a contradiction, not a torn tail: the writer never publishes a
        // boundary mid-record. Reporting it as a repairable trailing append
        // would invite a reader to treat a durable prefix as truncatable.
        if (until !== undefined) {
          return {
            kind: "corrupt", frames, offset: lastEnd,
            failure: { kind: "incomplete", needed: FRAME_OVERHEAD, available: remaining },
            reason: `the authorised range ends at ${until}, ${remaining} byte(s) into the frame at `
              + `${lastEnd}; a durable boundary never falls inside a record`,
          };
        }
        // No bound given: this is the live tail of a log being appended to,
        // where an incomplete final frame is the expected shape after a crash.
        return {
          kind: "torn-tail", frames, appendOffset: lastEnd, discardableBytes: remaining,
          failure: { kind: "incomplete", needed: FRAME_OVERHEAD, available: remaining },
        };
      }

      // Drop what has been consumed, then read the next chunk.
      if (lastEnd > carryOffset) {
        carry = carry.subarray(lastEnd - carryOffset);
        carryOffset = lastEnd;
      }
      if (carry.length > FRAME_OVERHEAD + MAX_PAYLOAD_BYTES) {
        // Unreachable while frames are bounded, but asserted rather than
        // assumed: an unbounded carry would reintroduce the memory problem.
        throw new Error(`the carry buffer reached ${carry.length} bytes, beyond one maximum frame`);
      }
      const want = Math.min(chunkBytes, ceiling - readAt);
      const chunk = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        const n = fs.readSync(fd, chunk, got, want - got, readAt + got);
        if (n <= 0) break;         // short read at EOF; treat what we have
        got += n;
      }
      const read = chunk.subarray(0, got);
      options.onBytes?.(read);
      carry = carry.length === 0 ? read : Buffer.concat([carry, read]);
      readAt += got;
      if (got === 0) {
        const remaining = size - lastEnd;
        if (remaining === 0) return { kind: "clean", frames, appendOffset: lastEnd };
        return {
          kind: "torn-tail", frames, appendOffset: lastEnd, discardableBytes: remaining,
          failure: { kind: "incomplete", needed: FRAME_OVERHEAD, available: remaining },
        };
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function describe(failure: FrameFailure, offset: number, fileBytes: number): string {
  const where = `at byte ${offset} of ${fileBytes}`;
  switch (failure.kind) {
    case "bad-magic": return `the frame ${where} does not begin with the WAL magic (found 0x${failure.found}).`;
    case "bad-header-checksum":
      return `the header checksum ${where} does not match (expected ${failure.expected}, computed ${failure.found}), `
        + "so the recorded payload length cannot be trusted and the log cannot be read past it.";
    case "unsupported-version": return `the frame ${where} declares format version ${failure.found}, which this build does not support.`;
    case "reserved-flags-set": return `the frame ${where} sets reserved flags (0x${failure.found.toString(16)}).`;
    case "invalid-length":
      return `the frame ${where} declares a payload length of ${failure.found}, outside the permitted range, `
        + "yet its header checksum matched.";
    case "bad-payload-checksum":
      return `the payload checksum ${where} does not match (expected ${failure.expected}, computed ${failure.found}). `
        + "The frame is COMPLETE, so this is not an interrupted write and it is not discarded.";
    case "incomplete": return `the frame ${where} needs ${failure.needed} bytes but only ${failure.available} remain.`;
  }
}
