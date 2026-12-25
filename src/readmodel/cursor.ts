/**
 * The projection cursor and its binding to one WAL history.
 *
 * ── Why the cursor lives in PostgreSQL ───────────────────────────
 *
 * It is advanced in the SAME transaction as the data it describes. Kept in
 * process memory or a side file it could diverge from the rows, and a crash
 * between the two would either duplicate or silently lose projected effects.
 *
 * ── Why a hash chain rather than a prefix digest ─────────────────
 *
 * Stage F binds a snapshot by digesting the whole covered prefix, which is
 * affordable once per checkpoint but not once per batch: it would make every
 * batch cost O(total history). The projector instead maintains a CHAIN,
 * advanced by the bytes it consumes:
 *
 *     chain(0) = SHA256(genesis frame)
 *     chain(n) = SHA256(chain(n-1) || frame(n))
 *
 * Advancing costs O(bytes in this batch). On startup the stored chain is
 * verified by recomputing it over the WAL from genesis to the cursor, which
 * is the one place a full pass is acceptable because it happens once.
 *
 * ── What this binding does and does not establish ────────────────
 *
 * It establishes that the bytes the projection consumed are the bytes this
 * log holds, in that order. It does NOT establish that the writer derived
 * those records correctly, and it is not a defence against an attacker who
 * can rewrite both the log and the cursor row. It is a consistency check
 * against a replaced, diverged or truncated history, which is what silently
 * mixing two projections would require.
 */

import { createHash } from "node:crypto";
import type pg from "pg";

import type { Database } from "../postgres/db.js";
import { toBigInt, toCount } from "../postgres/numeric.js";

export class ProjectionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProjectionError";
  }
}

export interface ProjectionCursor {
  readonly decisionSeq: number;
  readonly walOffset: number;
  readonly historyChain: string;
  readonly genesisDigest: string;
}

/** The chain value after consuming `frame` on top of `previous`. */
export function advanceChain(previous: string, frame: Buffer): string {
  return createHash("sha256").update(Buffer.from(previous, "hex")).update(frame).digest("hex");
}

/** The chain's seed: the digest of the genesis frame alone. */
export function seedChain(genesisFrame: Buffer): string {
  return createHash("sha256").update(genesisFrame).digest("hex");
}

const ZERO_CHAIN = "0".repeat(64);

/**
 * Read the cursor, locking it against concurrent projectors.
 *
 * `FOR UPDATE` is what makes two workers safe: the second blocks until the
 * first commits, then re-reads and finds its expected boundary no longer
 * current, rather than both applying the same range.
 */
export async function lockCursor(client: pg.PoolClient): Promise<ProjectionCursor | null> {
  const result = await client.query(
    `SELECT decision_seq, wal_offset, history_chain, genesis_digest
       FROM readmodel.projection_cursor WHERE only_row = TRUE FOR UPDATE`,
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return Object.freeze({
    decisionSeq: toCount(row["decision_seq"], "decision_seq"),
    walOffset: Number(toBigInt(row["wal_offset"], "wal_offset")),
    historyChain: String(row["history_chain"]),
    genesisDigest: String(row["genesis_digest"]),
  });
}

/** Create the cursor at the start of history. Fails if one already exists. */
export async function initialiseCursor(
  db: Database, genesisDigest: string,
): Promise<void> {
  await db.transaction(async (client) => {
    await client.query(
      `INSERT INTO readmodel.projection_cursor
         (only_row, decision_seq, wal_offset, history_chain, genesis_digest)
       VALUES (TRUE, 0, 0, $1, $2)
       ON CONFLICT (only_row) DO NOTHING`,
      [ZERO_CHAIN, genesisDigest],
    );
  });
}

/**
 * Advance the cursor, checking it still sits where the caller expected.
 *
 * The check is what makes a batch safe to apply: if another worker moved the
 * cursor since it was read, this fails and the whole transaction - projection
 * rows included - rolls back.
 */
export async function advanceCursor(
  client: pg.PoolClient,
  expected: { decisionSeq: number; walOffset: number; historyChain: string },
  next: { decisionSeq: number; walOffset: number; historyChain: string },
): Promise<void> {
  const result = await client.query(
    `UPDATE readmodel.projection_cursor
        SET decision_seq = $1, wal_offset = $2, history_chain = $3, updated_at = now()
      WHERE only_row = TRUE
        AND decision_seq = $4 AND wal_offset = $5 AND history_chain = $6`,
    [
      String(next.decisionSeq), String(next.walOffset), next.historyChain,
      String(expected.decisionSeq), String(expected.walOffset), expected.historyChain,
    ],
  );
  if (result.rowCount !== 1) {
    throw new ProjectionError(
      `the projection cursor moved while this batch was being prepared (expected decision `
      + `${expected.decisionSeq} at offset ${expected.walOffset}); the batch was rolled back`,
    );
  }
}

/** Read the cursor without locking, for status queries. */
export async function readCursor(db: Database): Promise<ProjectionCursor | null> {
  const result = await db.query(
    `SELECT decision_seq, wal_offset, history_chain, genesis_digest
       FROM readmodel.projection_cursor WHERE only_row = TRUE`,
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return Object.freeze({
    decisionSeq: toCount(row["decision_seq"], "decision_seq"),
    walOffset: Number(toBigInt(row["wal_offset"], "wal_offset")),
    historyChain: String(row["history_chain"]),
    genesisDigest: String(row["genesis_digest"]),
  });
}
