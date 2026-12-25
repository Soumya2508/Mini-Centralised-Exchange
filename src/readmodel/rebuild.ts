/**
 * Rebuilding the read model from the retained WAL.
 *
 * ── Why rebuilding from genesis, not from a snapshot ─────────────
 *
 * A Stage F checkpoint holds current state, not history: it retains every
 * account, balance and order, but NOT every trade that ever happened.
 * Initialising the read model from one would produce correct balances and a
 * truncated trade history, which is worse than an obvious failure because the
 * numbers would all agree. So a rebuild replays the log from genesis.
 *
 * ── What it is allowed to destroy ────────────────────────────────
 *
 * The `readmodel` schema and nothing else. Stage B's authoritative tables
 * live in `public` and are a separate benchmark baseline; a rebuild that
 * dropped them would destroy an unrelated experiment. Nothing here issues an
 * unqualified DROP.
 */

import type { Market } from "../domain/units.js";
import type { Database } from "../postgres/db.js";
import { rebuildReadModelSchema, setReadModelMarket } from "./migrate.js";
import { ProjectionWorker } from "./worker.js";
import { readCursor } from "./cursor.js";
import { readBoundary } from "./boundary.js";
import { genesisDigest } from "../wal/scanner.js";
import { MAINTENANCE_LOCK, acquireRebuildLock } from "./maintenance.js";

export interface RebuildReport {
  readonly decisions: number;
  readonly trades: number;
  readonly batches: number;
  readonly durationMs: number;
  readonly finalDecisionSeq: number;
}

/**
 * Drop and rebuild the read model, replaying up to the authorised boundary.
 *
 * A lock is taken so a rebuild cannot race an active projector: both compete
 * for the same advisory lock, and the loser fails rather than interleaving
 * writes with a schema drop.
 */
export async function rebuildReadModel(
  db: Database, directory: string, market: Market,
  options: { maxDecisionsPerBatch?: number } = {},
): Promise<RebuildReport> {
  const started = Date.now();
  const digest = genesisDigest(directory);
  const boundary = readBoundary(directory, digest);
  if (boundary === null) {
    throw new Error(
      `no published boundary in ${directory}: the writer has not announced one, so there is `
      + "nothing authorised to rebuild from",
    );
  }

  // EXCLUSIVE on the same lock every projector holds shared, so a rebuild
  // cannot start beneath a live projector. It refuses rather than waiting:
  // the operator should stop the projector, not watch a hung command.
  const release = await acquireRebuildLock(db);
  try {
    await rebuildReadModelSchema(db);
    await setReadModelMarket(db, market);

    // The internal replay must NOT take a shared lease: this rebuild already
    // holds the exclusive lock, and a shared acquisition on a second
    // connection would block on itself.
    const worker = new ProjectionWorker(db, directory, market, {
      pollMs: 1,
      stopAtDecisionSeq: boundary.decisionSeq,
      skipMaintenanceLease: true,
      ...(options.maxDecisionsPerBatch === undefined ? {} : { maxDecisionsPerBatch: options.maxDecisionsPerBatch }),
    });
    const stats = await worker.run();
    const cursor = await readCursor(db);
    if ((cursor?.decisionSeq ?? -1) !== boundary.decisionSeq) {
      throw new Error(
        `the rebuild reached decision ${String(cursor?.decisionSeq)} but the authorised boundary is `
        + `${boundary.decisionSeq}: the read model is incomplete`,
      );
    }
    return Object.freeze({
      decisions: stats.decisions,
      trades: stats.trades,
      batches: stats.batches,
      durationMs: Date.now() - started,
      finalDecisionSeq: cursor?.decisionSeq ?? 0,
    });
  } finally {
    await release();
  }
}

/** Retained name for the maintenance lock, which rebuilds take exclusively. */
export const REBUILD_LOCK = MAINTENANCE_LOCK;
