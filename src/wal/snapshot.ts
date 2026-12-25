/**
 * Snapshots: recoverable checkpoints of fully published state.
 *
 * **The WAL remains the authoritative history.** A snapshot is an optimisation
 * of state reconstruction and nothing more, which is why an unusable one falls
 * back to an older snapshot or to full replay rather than failing startup.
 *
 * Two things a snapshot must get right, and both are easy to get wrong:
 *
 * 1. **It may only capture fully published state.** Memory between an append
 *    and its covering barrier is speculative; a snapshot of that would record
 *    something a crash could contradict and then be trusted on the next
 *    startup. Capture happens through the consumer's own ownership boundary.
 * 2. **It must be bound to the WAL history it checkpoints.** A valid checksum
 *    and a matching market do not make a snapshot a checkpoint of *this* log:
 *    two logs created with the same market have byte-identical genesis records.
 *    The binding is a digest of the WAL prefix the snapshot covers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { hrtime } from "node:process";

import { createMarket, type Market } from "../domain/units.js";
import type { Counters, ResolvedTransaction } from "../engine/Planner.js";
import type { RestoredState } from "../engine/ExchangeEngine.js";
import type { OrderRecord } from "../state/OrderStore.js";
import type { UserId } from "../state/Accounts.js";
import type { AuthorityDomain } from "../queue/identity.js";

import { decodeResolvedTransaction } from "./codec.js";
import { checksum, encodeFrame, decodeFrame, FRAME_OVERHEAD } from "./format.js";
import { scanIncrementally } from "./incremental.js";
import { reachCrash } from "./crashpoints.js";
import { syncDirectory } from "./lock.js";
import { LOG_FILENAME } from "./writer.js";

export const SNAPSHOT_DIR = "snapshots";
export const SNAPSHOT_SCHEMA = 1;
export const SNAPSHOT_SUFFIX = ".snap";
export const SNAPSHOT_TEMP_SUFFIX = ".tmp";

/**
 * 256 MiB.
 *
 * Deliberately NOT the WAL's 8 MiB per-decision limit: that bounds one
 * decision, and a whole-exchange snapshot is a different object whose size
 * grows with accounts, historical orders and retained idempotency results. The
 * limit exists so a corrupted length cannot drive an unbounded allocation, and
 * a snapshot that would exceed it is refused as an OPTIONAL checkpoint failure
 * rather than taking the exchange down.
 */
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;

/** One retained idempotency decision. */
/**
 * One checkpointed idempotency decision.
 *
 * An accepted decision carries its COMPLETE resolved transaction, not merely
 * the sequence it produced. The idempotency contract is that the same scoped
 * key and canonical command return the original outcome - not merely that the
 * key cannot execute twice - so a checkpoint that kept only the sequence would
 * silently downgrade accepted decisions to rejections after a restart.
 *
 * This is a checkpoint of the existing in-memory registry, not a second
 * authoritative copy of trade history: the WAL remains authoritative, and a
 * checkpoint holding fewer decisions than the registry is simply refused.
 */
export interface SnapshotDecision {
  readonly scoped: string;
  readonly identity: string;
  readonly status: "accepted" | "rejected";
  /** The complete original outcome of an accepted decision. */
  readonly transaction?: ResolvedTransaction;
  readonly code?: string;
  readonly message?: string;
}

export interface SnapshotContents {
  readonly schema: number;
  readonly market: Market;
  /** The decision this snapshot is as of, and the WAL offset just past it. */
  readonly decisionSeq: number;
  readonly walOffset: number;
  /** SHA-256 (hex) of WAL bytes [0, walOffset) - the history this checkpoints. */
  readonly walPrefixDigest: string;
  readonly state: RestoredState;
  readonly decisions: readonly SnapshotDecision[];
}

export class SnapshotError extends Error {
  public constructor(message: string, public readonly fatal = false) {
    super(message);
    this.name = "SnapshotError";
  }
}

const CANONICAL = /^(0|-?[1-9][0-9]{0,39})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function hex64(value: unknown, path: string): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new SnapshotError(`${path} must be a 64-character lowercase hex digest`);
  }
  return value;
}

function bigintReplacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? v.toString() : v;
}

function money(value: unknown, where: string, min: bigint): bigint {
  if (typeof value !== "string" || !CANONICAL.test(value)) {
    throw new SnapshotError(`${where}: expected a canonical integer string, got ${JSON.stringify(value)}`);
  }
  const n = BigInt(value);
  if (n < min) throw new SnapshotError(`${where}: ${n} is below the permitted minimum ${min}`);
  return n;
}

function int(value: unknown, where: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new SnapshotError(`${where}: expected a safe integer >= ${min}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function str(value: unknown, where: string): string {
  if (typeof value !== "string") throw new SnapshotError(`${where}: expected a string`);
  return value;
}

// ───────────────────────── encoding ─────────────────────────

export function encodeSnapshot(contents: SnapshotContents): Buffer {
  const body = {
    schema: SNAPSHOT_SCHEMA,
    market: {
      base: contents.market.base, quote: contents.market.quote,
      baseDecimals: contents.market.baseDecimals, quoteDecimals: contents.market.quoteDecimals,
      tickSize: contents.market.tickSize, lotSize: contents.market.lotSize,
    },
    decisionSeq: contents.decisionSeq,
    walOffset: contents.walOffset,
    walPrefixDigest: contents.walPrefixDigest,
    accounts: contents.state.accounts,
    supply: contents.state.supply,
    orders: contents.state.orders,
    counters: contents.state.counters,
    decisions: contents.decisions,
  };
  const payload = Buffer.from(JSON.stringify(body, bigintReplacer), "utf8");
  if (payload.length > MAX_SNAPSHOT_BYTES) {
    throw new SnapshotError(
      `this snapshot encodes to ${payload.length} bytes, above the ${MAX_SNAPSHOT_BYTES}-byte limit; `
      + "the checkpoint was not written and the exchange is unaffected",
    );
  }
  // The same framing as the WAL, so its corruption handling already applies -
  // but with the SNAPSHOT size limit, not the WAL record limit. Sharing the
  // record limit made every checkpoint above 8 MiB unencodable while the
  // module advertised 256 MiB.
  return encodeFrame(payload, MAX_SNAPSHOT_BYTES);
}

/**
 * Read and decode a snapshot file, checking its SIZE before materialising it.
 *
 * Reading first and validating afterwards would let a corrupt or hostile
 * length allocate arbitrary memory during recovery, which is the one moment
 * the exchange cannot afford it.
 */
export function readSnapshotFile(filePath: string): SnapshotContents {
  const stat = fs.statSync(filePath);
  const limit = MAX_SNAPSHOT_BYTES + FRAME_OVERHEAD;
  if (stat.size > limit) {
    throw new SnapshotError(
      `the snapshot file is ${stat.size} bytes, above the ${limit}-byte limit; it was not read`,
    );
  }
  if (stat.size < FRAME_OVERHEAD + 1) {
    throw new SnapshotError(`the snapshot file is ${stat.size} bytes, too small to be a frame`);
  }
  return decodeSnapshot(fs.readFileSync(filePath));
}

export function decodeSnapshot(frame: Buffer): SnapshotContents {
  const result = decodeFrame(frame, 0, MAX_SNAPSHOT_BYTES);
  if (!result.ok) {
    throw new SnapshotError(`the snapshot frame is unusable: ${result.failure.kind}`);
  }
  // Trailing bytes mean the file is not exactly one frame, which a reader must
  // not silently ignore: it is either a partial overwrite or a different file.
  if (result.totalBytes !== frame.length) {
    throw new SnapshotError(
      `the snapshot file is ${frame.length} bytes but its frame describes ${result.totalBytes}; `
      + "trailing bytes are refused",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.payload.toString("utf8")) as unknown;
  } catch (error) {
    throw new SnapshotError(`the snapshot payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SnapshotError("the snapshot payload is not an object");
  }
  const o = parsed as Record<string, unknown>;

  // Version first: nothing else may be read under unknown semantics.
  if (o["schema"] !== SNAPSHOT_SCHEMA) {
    throw new SnapshotError(`unsupported snapshot schema ${JSON.stringify(o["schema"])}; this build supports ${SNAPSHOT_SCHEMA}`);
  }
  const m = o["market"];
  if (typeof m !== "object" || m === null) throw new SnapshotError("the snapshot carries no market");
  const mo = m as Record<string, unknown>;
  const market = createMarket({
    base: mo["base"], quote: mo["quote"],
    baseDecimals: mo["baseDecimals"], quoteDecimals: mo["quoteDecimals"],
    tickSize: money(mo["tickSize"], "market.tickSize", 1n),
    lotSize: money(mo["lotSize"], "market.lotSize", 1n),
  });

  const accountsRaw = o["accounts"];
  if (!Array.isArray(accountsRaw)) throw new SnapshotError("accounts must be an array");
  const accounts = accountsRaw.map((row, i) => {
    const r = row as Record<string, unknown>;
    return {
      userId: int(r["userId"], `accounts[${i}].userId`, 1) as UserId,
      asset: str(r["asset"], `accounts[${i}].asset`),
      available: money(r["available"], `accounts[${i}].available`, 0n),
      locked: money(r["locked"], `accounts[${i}].locked`, 0n),
    };
  });

  const supplyRaw = o["supply"];
  if (!Array.isArray(supplyRaw)) throw new SnapshotError("supply must be an array");
  const supply = supplyRaw.map((row, i) => {
    const r = row as Record<string, unknown>;
    return { asset: str(r["asset"], `supply[${i}].asset`), supply: money(r["supply"], `supply[${i}].supply`, 0n) };
  });

  const ordersRaw = o["orders"];
  if (!Array.isArray(ordersRaw)) throw new SnapshotError("orders must be an array");
  const orders: OrderRecord[] = ordersRaw.map((row, i) => {
    const r = row as Record<string, unknown>;
    const side = str(r["side"], `orders[${i}].side`);
    if (side !== "buy" && side !== "sell") throw new SnapshotError(`orders[${i}].side: ${side}`);
    const status = str(r["status"], `orders[${i}].status`);
    if (!["OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED"].includes(status)) {
      throw new SnapshotError(`orders[${i}].status: ${status}`);
    }
    return Object.freeze({
      orderId: int(r["orderId"], `orders[${i}].orderId`, 1),
      userId: int(r["userId"], `orders[${i}].userId`, 1) as UserId,
      side, price: money(r["price"], `orders[${i}].price`, 1n),
      originalQty: money(r["originalQty"], `orders[${i}].originalQty`, 1n),
      executedQty: money(r["executedQty"], `orders[${i}].executedQty`, 0n),
      openQty: money(r["openQty"], `orders[${i}].openQty`, 0n),
      cancelledQty: money(r["cancelledQty"], `orders[${i}].cancelledQty`, 0n),
      status: status as OrderRecord["status"],
    });
  });

  const c = o["counters"];
  if (typeof c !== "object" || c === null) throw new SnapshotError("the snapshot carries no counters");
  const co = c as Record<string, unknown>;
  const counters: Counters = Object.freeze({
    nextTransactionSeq: int(co["nextTransactionSeq"], "counters.nextTransactionSeq", 1),
    nextOrderId: int(co["nextOrderId"], "counters.nextOrderId", 1),
    nextTradeId: int(co["nextTradeId"], "counters.nextTradeId", 1),
  });

  const decisionsRaw = o["decisions"];
  if (!Array.isArray(decisionsRaw)) throw new SnapshotError("decisions must be an array");
  // A duplicate scope would make the restored registry depend on insertion
  // order, so it is refused outright - identical identities included, because
  // a checkpoint that lists one key twice was not produced by a sound writer.
  const seenScopes = new Set<string>();
  const decisions: SnapshotDecision[] = decisionsRaw.map((row, i) => {
    const r = row as Record<string, unknown>;
    const status = str(r["status"], `decisions[${i}].status`);
    if (status !== "accepted" && status !== "rejected") throw new SnapshotError(`decisions[${i}].status: ${status}`);
    const base = {
      scoped: str(r["scoped"], `decisions[${i}].scoped`),
      identity: str(r["identity"], `decisions[${i}].identity`),
      status: status as "accepted" | "rejected",
    };
    if (seenScopes.has(base.scoped)) {
      throw new SnapshotError(`decisions[${i}]: idempotency scope ${JSON.stringify(base.scoped)} appears twice`);
    }
    seenScopes.add(base.scoped);
    return status === "accepted"
      // The full outcome, validated by the WAL's own transaction decoder
      // rather than trusted: canonical integers, alignment, quantity identity,
      // status agreement and trade/order references are all re-checked.
      ? { ...base, transaction: decodeResolvedTransaction(market, r["transaction"], `decisions[${i}].transaction`) }
      : { ...base, code: str(r["code"], `decisions[${i}].code`), message: str(r["message"], `decisions[${i}].message`) };
  });

  return Object.freeze({
    schema: SNAPSHOT_SCHEMA, market,
    decisionSeq: int(o["decisionSeq"], "decisionSeq", 0),
    walOffset: int(o["walOffset"], "walOffset", 0),
    walPrefixDigest: hex64(o["walPrefixDigest"], "walPrefixDigest"),
    state: { accounts, supply, orders, counters },
    decisions,
  });
}

// ───────────────────────── publication ─────────────────────────

export function snapshotDirectory(walDirectory: string): string {
  return path.join(walDirectory, SNAPSHOT_DIR);
}

/**
 * Write a snapshot and publish it atomically.
 *
 * temp -> fsync -> rename -> fsync the directory. Rename is atomic within a
 * directory, so a crash leaves either the previous generation or this one and
 * never a partial file; the directory fsync is what makes the NEW NAME
 * durable, without which the file can be fsynced and still vanish.
 *
 * A failure here is an OPTIONAL checkpoint failure. It must not damage an
 * otherwise healthy exchange, so the temporary file is cleaned up and the
 * error is reported as non-fatal.
 */
export interface PublishTimings {
  /** Turning state into bytes. Scales with how much state there is. */
  readonly serializeNs: number;
  /** Writing, fsyncing, renaming and fsyncing the directory. */
  readonly fileNs: number;
}

export function publishSnapshot(
  walDirectory: string, contents: SnapshotContents,
): { path: string; bytes: number; timings: PublishTimings } {
  const dir = snapshotDirectory(walDirectory);
  const created = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  if (created) {
    // A new directory entry must itself survive, which means syncing the
    // PARENT. Syncing only the new directory leaves its name unflushed.
    syncDirectory(walDirectory);
  }
  syncDirectory(dir);                       // the directory entry itself

  // Serialization is timed apart from the file work: bundling them and then
  // attributing the total to fsync would be a decomposition the measurement
  // does not support.
  const serializeStarted = hrtime.bigint();
  const frame = encodeSnapshot(contents);
  const serializeNs = Number(hrtime.bigint() - serializeStarted);
  const fileStarted = hrtime.bigint();
  const name = `${String(contents.decisionSeq).padStart(20, "0")}${SNAPSHOT_SUFFIX}`;
  const finalPath = path.join(dir, name);
  // Unique, so two attempts cannot collide on a half-written file.
  const tempPath = path.join(dir, `${name}.${process.pid}.${Date.now()}${SNAPSHOT_TEMP_SUFFIX}`);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o644);
    // One write may transfer fewer bytes than asked, exactly as in the WAL.
    let written = 0;
    while (written < frame.length) {
      const n = fs.writeSync(fd, frame, written, frame.length - written, written);
      if (n <= 0) throw new SnapshotError(`the filesystem accepted ${n} bytes of a ${frame.length}-byte snapshot`);
      written += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    reachCrash("snapshotSyncedBeforeRename");
    fs.renameSync(tempPath, finalPath);
    reachCrash("snapshotRenamedBeforeDirSync");
    syncDirectory(dir);                     // the new name must survive
    reachCrash("snapshotPublished");
    return {
      path: finalPath, bytes: frame.length,
      timings: { serializeNs, fileNs: Number(hrtime.bigint() - fileStarted) },
    };
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already gone */ } }
    try { fs.unlinkSync(tempPath); } catch { /* never created, or already removed */ }
    throw new SnapshotError(
      `publishing a snapshot at decision ${contents.decisionSeq} failed: `
      + `${error instanceof Error ? error.message : String(error)}. This is a checkpoint failure; the `
      + "write-ahead log and the exchange are unaffected.",
    );
  }
}

/**
 * Completed snapshot generations, newest first.
 *
 * Incomplete temporary files are ignored by name: they were never renamed, so
 * they are by definition not published.
 */
export function listSnapshots(walDirectory: string): Array<{ decisionSeq: number; path: string }> {
  const dir = snapshotDirectory(walDirectory);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(SNAPSHOT_SUFFIX) && !f.includes(SNAPSHOT_TEMP_SUFFIX))
    .map((f) => ({ decisionSeq: Number(f.slice(0, -SNAPSHOT_SUFFIX.length)), path: path.join(dir, f) }))
    .filter((s) => Number.isSafeInteger(s.decisionSeq))
    .sort((a, b) => b.decisionSeq - a.decisionSeq);
}

/** Remove all but the newest `keep` generations. Never touches the WAL. */
export function pruneSnapshots(walDirectory: string, keep = 2): string[] {
  const removed: string[] = [];
  const all = listSnapshots(walDirectory);
  for (const s of all.slice(keep)) {
    try { fs.unlinkSync(s.path); removed.push(s.path); } catch { /* already gone */ }
  }
  if (removed.length > 0) syncDirectory(snapshotDirectory(walDirectory));
  return removed;
}

// ───────────────────────── history binding ─────────────────────────

/**
 * SHA-256 of the WAL's first `offset` bytes.
 *
 * This is what binds a snapshot to a history. Recovery recomputes it by
 * streaming the prefix, which costs a read of those bytes - but NOT their
 * decoding, validation or application, which is where the replay cost actually
 * is. What snapshot-assisted recovery therefore verifies about the prefix is
 * that its bytes are unchanged; what it TRUSTS, as part of the checkpoint, is
 * that those bytes were validated and applied when the snapshot was taken.
 */
/**
 * Digest the WAL bytes [0, offset) that a checkpoint covers.
 *
 * SHA-256, computed in bounded chunks, NOT CRC-32. The two serve different
 * purposes and the distinction is deliberate:
 *
 *   - CRC-32 detects accidental corruption in a WAL frame. It is fast, it is
 *     what frame integrity needs, and it stays in use there.
 *   - This digest binds a checkpoint to the exact history it was taken from.
 *     A 32-bit check value collides by chance roughly once in four billion,
 *     which is not a sound basis for deciding that a file describes this
 *     exchange's history and may be trusted in place of reading it.
 *
 * The cost of the stronger digest is measured, not assumed - see the Stage F
 * benchmarks.
 */
export function walPrefixDigest(walDirectory: string, offset: number, chunkBytes = 1 << 20): string {
  const file = path.join(walDirectory, LOG_FILENAME);
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (offset > size) {
      throw new SnapshotError(`cannot digest ${offset} bytes of a ${size}-byte log`);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(offset, 1)));
    let read = 0;
    while (read < offset) {
      const want = Math.min(buffer.length, offset - read);
      const n = fs.readSync(fd, buffer, 0, want, read);
      if (n <= 0) break;
      hash.update(buffer.subarray(0, n));
      read += n;
    }
    if (read !== offset) throw new SnapshotError(`read ${read} of ${offset} prefix bytes`);
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Confirm `offset` is exactly a frame boundary, and that the number of frames
 * before it matches the decision sequence the checkpoint claims.
 *
 * The digest proves the bytes are the ones the checkpoint was taken from; it
 * proves nothing about whether `walOffset` and `decisionSeq` agree with each
 * other. Without this, a checkpoint naming a plausible sequence and a
 * plausible offset would be accepted even if the two described different
 * points in the log.
 */
export function assertOffsetMatchesSequence(
  walDirectory: string, offset: number, decisionSeq: number,
): void {
  const file = path.join(walDirectory, LOG_FILENAME);
  let frames = 0;
  let sawGenesis = false;
  let lastEnd = 0;
  const outcome = scanIncrementally(file, (record) => {
    // The first frame must be genesis; the rest are decisions.
    if (frames === 0) {
      try {
        const parsed = JSON.parse(record.payload.toString("utf8")) as { type?: unknown };
        sawGenesis = parsed.type === "genesis";
      } catch { sawGenesis = false; }
    }
    frames += 1;
    lastEnd = record.endOffset;
  }, { untilOffset: offset });

  if (outcome.kind === "corrupt") {
    throw new SnapshotError(
      `its WAL offset ${offset} is not a frame boundary: ${outcome.reason}`,
    );
  }
  if (lastEnd !== offset) {
    throw new SnapshotError(`its WAL offset ${offset} does not land on a frame boundary (nearest end ${lastEnd})`);
  }
  if (!sawGenesis) {
    throw new SnapshotError("the covered WAL prefix does not begin with a genesis record");
  }
  // frames = 1 genesis + decisionSeq decisions.
  const expectedFrames = decisionSeq + 1;
  if (frames !== expectedFrames) {
    throw new SnapshotError(
      `it claims decision ${decisionSeq} at offset ${offset}, but that offset follows ${frames - 1} `
      + `decision(s); the sequence and the offset describe different points in the log`,
    );
  }
}

export { checksum, scanIncrementally };
export type { AuthorityDomain };
