/**
 * WAL frame encoding and decoding.
 *
 * The byte layout is specified in `docs/WAL_FORMAT.md` and is normative; this
 * module implements it and nothing more. Framing is deliberately separate from
 * payload meaning: a frame can be verified as intact without interpreting what
 * it says, which is what lets recovery distinguish "the tail was being written
 * when we died" from "a complete record is wrong".
 */

import { crc32 } from "node:zlib";

/** "MCXW". */
export const MAGIC = Buffer.from([0x4d, 0x43, 0x58, 0x57]);
export const FORMAT_VERSION = 1;
export const HEADER_SIZE = 16;
export const TRAILER_SIZE = 4;
export const FRAME_OVERHEAD = HEADER_SIZE + TRAILER_SIZE;

/**
 * 8 MiB. Far above any record this engine can produce - a multi-maker sweep is
 * the largest and is bounded by the book - while keeping a single corrupted
 * length from driving a huge allocation.
 */
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
/** The largest payload the uint32 length field can describe. */
export const MAX_FRAME_PAYLOAD_BYTES = 0xffff_ffff;

/** CRC-32/ISO-HDLC, as `zlib.crc32`. Detects accidental corruption; NOT authentication. */
export function checksum(bytes: Buffer): number {
  return crc32(bytes) >>> 0;
}

/**
 * Frame a payload.
 *
 * `maxPayloadBytes` exists because the same framing is used for two different
 * things with legitimately different size limits: WAL records, which are
 * bounded small on purpose, and snapshots, which are bounded by how much state
 * the exchange holds. The length field is a uint32, so any limit up to 4 GiB
 * is representable; the caller's limit is what is enforced.
 */
export function encodeFrame(payload: Buffer, maxPayloadBytes: number = MAX_PAYLOAD_BYTES): Buffer {
  if (maxPayloadBytes < 1 || maxPayloadBytes > MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(`the payload limit must be 1..${MAX_FRAME_PAYLOAD_BYTES}, got ${maxPayloadBytes}`);
  }
  if (payload.length < 1 || payload.length > maxPayloadBytes) {
    throw new RangeError(`payload must be 1..${maxPayloadBytes} bytes, got ${payload.length}`);
  }
  const frame = Buffer.allocUnsafe(FRAME_OVERHEAD + payload.length);
  MAGIC.copy(frame, 0);
  frame.writeUInt16BE(FORMAT_VERSION, 4);
  frame.writeUInt16BE(0, 6);                        // flags, reserved
  frame.writeUInt32BE(payload.length, 8);
  frame.writeUInt32BE(checksum(frame.subarray(0, 12)), 12);
  payload.copy(frame, HEADER_SIZE);
  frame.writeUInt32BE(checksum(payload), HEADER_SIZE + payload.length);
  return frame;
}

/**
 * Why a frame could not be read.
 *
 * `incomplete` means the bytes END before the frame does, and everything
 * present is consistent - the shape of a write interrupted by a crash. Every
 * other reason means bytes that ARE present are wrong, which is corruption and
 * is never repairable by truncation.
 */
export type FrameFailure =
  | { readonly kind: "incomplete"; readonly needed: number; readonly available: number }
  | { readonly kind: "bad-magic"; readonly found: string }
  | { readonly kind: "bad-header-checksum"; readonly expected: number; readonly found: number }
  | { readonly kind: "unsupported-version"; readonly found: number }
  | { readonly kind: "reserved-flags-set"; readonly found: number }
  | { readonly kind: "invalid-length"; readonly found: number }
  | { readonly kind: "bad-payload-checksum"; readonly expected: number; readonly found: number };

export type FrameResult =
  | { readonly ok: true; readonly payload: Buffer; readonly totalBytes: number }
  | { readonly ok: false; readonly failure: FrameFailure };

/**
 * Decode one frame starting at `offset`.
 *
 * The header's own checksum is verified BEFORE `payloadLength` is used, which
 * is the whole reason it exists: the length decides how many bytes are read
 * next, so a corrupted length would otherwise be indistinguishable from a tail
 * that has not finished being written. Inflated, it looks like a frame still
 * in flight; shrunk, it makes the following frame's bytes look like payload.
 */
export function decodeFrame(
  buffer: Buffer, offset: number, maxPayloadBytes: number = MAX_PAYLOAD_BYTES,
): FrameResult {
  const available = buffer.length - offset;
  if (available < HEADER_SIZE) {
    return { ok: false, failure: { kind: "incomplete", needed: HEADER_SIZE, available } };
  }
  const header = buffer.subarray(offset, offset + HEADER_SIZE);

  if (!header.subarray(0, 4).equals(MAGIC)) {
    return { ok: false, failure: { kind: "bad-magic", found: header.subarray(0, 4).toString("hex") } };
  }
  const expectedHeaderCrc = header.readUInt32BE(12);
  const actualHeaderCrc = checksum(header.subarray(0, 12));
  if (expectedHeaderCrc !== actualHeaderCrc) {
    // Reported before version and length, because neither can be trusted now.
    return { ok: false, failure: { kind: "bad-header-checksum", expected: expectedHeaderCrc, found: actualHeaderCrc } };
  }

  const version = header.readUInt16BE(4);
  if (version !== FORMAT_VERSION) {
    return { ok: false, failure: { kind: "unsupported-version", found: version } };
  }
  const flags = header.readUInt16BE(6);
  if (flags !== 0) {
    return { ok: false, failure: { kind: "reserved-flags-set", found: flags } };
  }
  const length = header.readUInt32BE(8);
  if (length < 1 || length > maxPayloadBytes) {
    // The header checksum passed, so this length is what the writer wrote -
    // which means the writer was wrong, not that the bytes decayed.
    return { ok: false, failure: { kind: "invalid-length", found: length } };
  }

  const total = FRAME_OVERHEAD + length;
  if (available < total) {
    return { ok: false, failure: { kind: "incomplete", needed: total, available } };
  }

  const payload = buffer.subarray(offset + HEADER_SIZE, offset + HEADER_SIZE + length);
  const expectedPayloadCrc = buffer.readUInt32BE(offset + HEADER_SIZE + length);
  const actualPayloadCrc = checksum(payload);
  if (expectedPayloadCrc !== actualPayloadCrc) {
    return { ok: false, failure: { kind: "bad-payload-checksum", expected: expectedPayloadCrc, found: actualPayloadCrc } };
  }
  return { ok: true, payload, totalBytes: total };
}
