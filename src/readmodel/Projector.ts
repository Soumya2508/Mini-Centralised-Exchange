/**
 * The projection worker's core: consume a durable prefix into PostgreSQL.
 *
 * ── The transactional contract ───────────────────────────────────
 *
 * One batch, one PostgreSQL transaction. Inside it:
 *
 *   1. lock the singleton cursor (FOR UPDATE)
 *   2. verify its sequence, offset and chain against what this batch starts at
 *   3. apply the projection rows
 *   4. advance the cursor to the last fully processed decision and its exact
 *      end offset, and update the chain
 *   5. commit
 *
 * Projection data and cursor advancement commit TOGETHER. If they could
 * commit separately, a crash between them would duplicate or lose effects.
 *
 * ── What this never does ─────────────────────────────────────────
 *
 * Re-run matching. Re-evaluate a decision. Allocate an identifier. Write to
 * the WAL or repair it. Take the writer's ownership lock. Block trading
 * acknowledgement - the writer never waits on this.
 */

import type { Market } from "../domain/units.js";
import type { Database } from "../postgres/db.js";
import { UnknownCommitOutcome } from "../postgres/db.js";
import { applyBatch, type ApplyCounts } from "./apply.js";
import {
  ProjectionError, advanceCursor, initialiseCursor, lockCursor, readCursor,
  type ProjectionCursor,
} from "./cursor.js";
import {
  assertBoundaryAgreesWithCursor, assertBoundaryFitsLog, genesisDigest, readDecisions, verifyChain,
} from "./reader.js";
import { reachProjectionCrash } from "./crashpoints.js";
import { acquireProjectorLease, type ProjectorLease } from "./maintenance.js";

export interface DurableBoundary {
  /** The last PUBLISHED decision and the byte offset just past it. */
  readonly decisionSeq: number;
  readonly walOffset: number;
}

export interface ProjectorOptions {
  readonly maxDecisionsPerBatch?: number;
  readonly maxBytesPerBatch?: number;
  /**
   * Skip the shared maintenance lease.
   *
   * Set ONLY by a rebuild for its own internal replay: the rebuild already
   * holds the exclusive lock, and taking a shared lease on a second connection
   * would block on itself.
   */
  readonly skipMaintenanceLease?: boolean;
}

export interface BatchReport extends ApplyCounts {
  readonly fromDecisionSeq: number;
  readonly toDecisionSeq: number;
  readonly walBytes: number;
  readonly durationMs: number;
}

const DEFAULT_MAX_DECISIONS = 500;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export class Projector {
  readonly #db: Database;
  readonly #directory: string;
  readonly #market: Market;
  readonly #options: ProjectorOptions;
  readonly #maxDecisions: number;
  readonly #maxBytes: number;
  #cursor: ProjectionCursor | null = null;
  #lease: ProjectorLease | null = null;

  public constructor(
    db: Database, directory: string, market: Market, options: ProjectorOptions = {},
  ) {
    this.#db = db;
    this.#directory = directory;
    this.#market = market;
    this.#options = options;
    this.#maxDecisions = Math.max(1, options.maxDecisionsPerBatch ?? DEFAULT_MAX_DECISIONS);
    this.#maxBytes = Math.max(1024, options.maxBytesPerBatch ?? DEFAULT_MAX_BYTES);
  }

  /**
   * Load the cursor and confirm it belongs to this log.
   *
   * Both checks matter: the genesis digest says which history, and the chain
   * says that the consumed bytes of that history are unchanged.
   */
  public async start(): Promise<ProjectionCursor> {
    // The shared lease is taken BEFORE anything is read, so a rebuild cannot
    // drop the schema between validation and the first batch.
    if (this.#options.skipMaintenanceLease !== true && this.#lease === null) {
      this.#lease = await acquireProjectorLease(this.#db);
    }
    // Everything after the lease must release it on failure. Without this, a
    // start() that acquired the lease and then threw on validation left the
    // lease held by a pooled connection: a later DROP DATABASE waited on it
    // forever, which is how a hung test suite exposed it.
    try {
      const digest = genesisDigest(this.#directory);
      let cursor = await readCursor(this.#db);
      if (cursor === null) {
        await initialiseCursor(this.#db, digest);
        cursor = await readCursor(this.#db);
        if (cursor === null) throw new ProjectionError("the projection cursor could not be created");
      }
      if (cursor.genesisDigest !== digest) {
        throw new ProjectionError(
          `this read model was built from a different log (genesis ${cursor.genesisDigest.slice(0, 16)}..., `
          + `this log's genesis is ${digest.slice(0, 16)}...). Rebuild the read model rather than mixing projections.`,
        );
      }
      verifyChain(this.#directory, cursor.walOffset, cursor.historyChain, cursor.decisionSeq);
      this.#cursor = cursor;
      return cursor;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  public get cursor(): ProjectionCursor | null { return this.#cursor; }

  /**
   * Consume one batch up to `boundary`, or report that there is nothing to do.
   *
   * The boundary is supplied by the writer as a COHERENT pair. The projector
   * does not sample a sequence and an offset separately, and it never infers
   * durability from file length: a frame being present says it was written,
   * not that it was fsynced.
   */
  public async projectOnce(boundary: DurableBoundary): Promise<BatchReport | null> {
    const cursor = this.#cursor;
    if (cursor === null) throw new ProjectionError("the projector has not been started");

    // The announced pair must be well-formed and must fit the log on disk
    // before any of it is trusted.
    assertBoundaryFitsLog(this.#directory, boundary);
    // Cheap, and it catches the case the bounds alone cannot: the same offset
    // announced with a different decision sequence.
    assertBoundaryAgreesWithCursor(boundary, this.#cursor);

    if (cursor.decisionSeq > boundary.decisionSeq) {
      throw new ProjectionError(
        `the projection is at decision ${cursor.decisionSeq} but the writer's authorised boundary is `
        + `${boundary.decisionSeq}. A projection ahead of the writer is an inconsistency requiring `
        + "explicit recovery, not something to continue from.",
      );
    }
    // Progression must be coherent in BOTH dimensions: a cursor behind in
    // sequence but at or past the announced offset is a contradiction.
    if (cursor.decisionSeq < boundary.decisionSeq && cursor.walOffset > boundary.walOffset) {
      throw new ProjectionError(
        `the cursor is at decision ${cursor.decisionSeq} and offset ${cursor.walOffset}, while the `
        + `boundary names decision ${boundary.decisionSeq} at offset ${boundary.walOffset}: `
        + "the cursor is behind in sequence but ahead in bytes",
      );
    }
    if (cursor.walOffset >= boundary.walOffset) return null;

    const started = Date.now();
    const read = readDecisions(this.#directory, this.#market, {
      fromOffset: cursor.walOffset,
      fromDecisionSeq: cursor.decisionSeq + 1,
      untilOffset: boundary.walOffset,
      untilDecisionSeq: boundary.decisionSeq,
      maxDecisions: this.#maxDecisions,
      maxBytes: this.#maxBytes,
      chain: cursor.historyChain,
    });
    reachProjectionCrash("afterRead");

    if (read.decisions.length === 0) {
      // Only genesis was consumed: no decisions, but the offset and chain
      // still advance, otherwise every subsequent batch would re-read it.
      if (read.endOffset > cursor.walOffset) {
        await this.#commit(cursor, read.endOffset, read.endDecisionSeq, read.chain, []);
      }
      return null;
    }

    const counts = await this.#commit(
      cursor, read.endOffset, read.endDecisionSeq, read.chain, read.decisions,
    );
    return Object.freeze({
      ...counts,
      fromDecisionSeq: cursor.decisionSeq + 1,
      toDecisionSeq: read.endDecisionSeq,
      walBytes: read.bytes,
      durationMs: Date.now() - started,
    });
  }

  async #commit(
    expected: ProjectionCursor, endOffset: number, endDecisionSeq: number,
    chain: string, decisions: readonly import("./apply.js").ProjectableDecision[],
  ): Promise<ApplyCounts> {
    try {
      const counts = await this.#db.transaction(async (client) => {
        // Lock FIRST, then verify: reading before locking would allow another
        // worker to move the cursor between the read and the check.
        const current = await lockCursor(client);
        if (current === null) throw new ProjectionError("the projection cursor row is missing");
        if (
          current.decisionSeq !== expected.decisionSeq
          || current.walOffset !== expected.walOffset
          || current.historyChain !== expected.historyChain
        ) {
          throw new ProjectionError(
            `another projector moved the cursor to decision ${current.decisionSeq} at offset `
            + `${current.walOffset}; this batch started from decision ${expected.decisionSeq} at `
            + `${expected.walOffset} and was rolled back`,
          );
        }
        const applied = decisions.length === 0
          ? Object.freeze({
            decisions: 0, accepted: 0, rejected: 0, accountsCreated: 0,
            balanceRows: 0, supplyRows: 0, orderRows: 0, trades: 0,
          })
          : await applyBatch(client, decisions);
        reachProjectionCrash("afterApplyBeforeCursor");
        await advanceCursor(
          client,
          { decisionSeq: expected.decisionSeq, walOffset: expected.walOffset, historyChain: expected.historyChain },
          { decisionSeq: endDecisionSeq, walOffset: endOffset, historyChain: chain },
        );
        reachProjectionCrash("beforeCommit");
        return applied;
      });
      // The transaction has committed; this process has not yet recorded it.
      reachProjectionCrash("afterCommit");
      this.#cursor = Object.freeze({
        decisionSeq: endDecisionSeq, walOffset: endOffset,
        historyChain: chain, genesisDigest: expected.genesisDigest,
      });
      return counts;
    } catch (error) {
      if (error instanceof UnknownCommitOutcome) {
        // The batch may or may not have landed. Replaying it blindly could
        // duplicate trades, so the persistent cursor - not this process's
        // belief - decides what happens next.
        this.#cursor = null;
        throw error;
      }
      // A confirmed rollback leaves the stored cursor where it was, so the
      // in-memory copy is still correct and the batch can be retried.
      throw error;
    }
  }

  /**
   * Whether this projector still holds the maintenance ownership it needs.
   *
   * A lease lives on a dedicated PostgreSQL session. Stopping the server
   * destroys that session, and an advisory lock dies with its session - so
   * after an outage the cursor can be re-verified perfectly while the
   * exclusion guarantee is simply gone. Projecting then would race a rebuild
   * that could take the exclusive lock and drop the schema underneath.
   */
  public async ownershipIntact(): Promise<boolean> {
    if (this.#options.skipMaintenanceLease === true) return true;
    const lease = this.#lease;
    if (lease === null) return false;
    return lease.verify();
  }

  /**
   * Re-establish maintenance ownership after losing it.
   *
   * The dead lease is released first - which destroys its unusable connection
   * rather than returning it to the pool - and a fresh one acquired. The
   * caller must then re-verify the cursor and history before projecting
   * again: ownership says nobody else may write, not that what is already
   * written is still what this process believes.
   */
  public async reacquireOwnership(): Promise<void> {
    if (this.#options.skipMaintenanceLease === true) return;
    const stale = this.#lease;
    this.#lease = null;
    if (stale !== null) {
      try { await stale.release(); } catch { /* already gone */ }
    }
    this.#lease = await acquireProjectorLease(this.#db);
  }

  /**
   * Release the maintenance lease.
   *
   * Called on shutdown and on a fatal error. Process death releases it too,
   * because the lock is session-level, but a clean release lets a rebuild
   * start immediately rather than after a connection times out.
   */
  public async close(): Promise<void> {
    const lease = this.#lease;
    this.#lease = null;
    if (lease !== null) await lease.release();
  }

  /** Re-read the cursor from the database after an uncertain outcome. */
  public async resynchronise(): Promise<ProjectionCursor> {
    const cursor = await readCursor(this.#db);
    if (cursor === null) throw new ProjectionError("the projection cursor row is missing");
    verifyChain(this.#directory, cursor.walOffset, cursor.historyChain, cursor.decisionSeq);
    this.#cursor = cursor;
    return cursor;
  }
}
