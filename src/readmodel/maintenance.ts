/**
 * Maintenance exclusion between projectors and rebuilds.
 *
 * ── The problem ──────────────────────────────────────────────────
 *
 * A rebuild drops the `readmodel` schema. An active projector writing into it
 * at the same time would see its tables vanish mid-transaction. The rebuild
 * took an advisory lock, but the projector took nothing, so the lock was
 * uncontested and the rebuild proceeded regardless - verified directly: with a
 * projector started and live, `pg_try_advisory_lock` returned true.
 *
 * ── The mechanism ────────────────────────────────────────────────
 *
 * A single advisory lock, taken in two modes:
 *
 *   - every projector holds it SHARED for its lifetime;
 *   - a rebuild takes it EXCLUSIVE.
 *
 * Shared locks do not block each other, so projectors coexist (the cursor
 * serialises their writes anyway). Exclusive blocks on any shared holder, so a
 * rebuild cannot start while a projector is live, and `pg_try_advisory_lock`
 * fails immediately rather than waiting - the operator is told to stop the
 * projector rather than left watching a hung command.
 *
 * ── Why session-level, on a dedicated connection ─────────────────
 *
 * Session-level advisory locks are released when the connection ends, which
 * includes the process being killed. A transaction-level lock would be
 * released at the end of each batch, leaving the gaps between batches
 * unprotected. The lease therefore holds one pooled client for its lifetime,
 * and releases it on shutdown and on error.
 */

import type pg from "pg";

import type { Database } from "../postgres/db.js";

/** One fixed key for read-model maintenance. */
export const MAINTENANCE_LOCK = 0x6d63_7872;

export class MaintenanceLockError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MaintenanceLockError";
  }
}

/** A held shared lease. Release it on shutdown. */
export class ProjectorLease {
  #client: pg.PoolClient | null;
  #released = false;
  #failed: Error | null = null;
  readonly #onError: (error: Error) => void;

  public constructor(client: pg.PoolClient) {
    this.#client = client;
    // A CHECKED-OUT client emits 'error' on its own, and an unhandled 'error'
    // event terminates the process. The pool's handler covers idle clients
    // only, so without this the projector crashed outright when PostgreSQL
    // shut down - "terminating connection due to administrator command" came
    // through as an unhandled event. Closing a pool never reproduces that,
    // which is why it took an actual server stop to find.
    this.#onError = (error: Error): void => { this.#failed = error; };
    client.on("error", this.#onError);
  }

  /** The error that killed this lease's connection, if any. */
  public get failure(): Error | null { return this.#failed; }

  public get held(): boolean { return !this.#released && this.#client !== null; }

  /** Release the lock and return the connection. Safe to call twice. */
  public async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    const client = this.#client;
    this.#client = null;
    if (client === null) return;
    client.removeListener("error", this.#onError);
    try {
      await client.query("SET statement_timeout = 0");
      await client.query("SELECT pg_advisory_unlock_shared($1)", [MAINTENANCE_LOCK]);
    } catch {
      // The connection may already be gone, which releases the lock anyway.
    } finally {
      client.release();
    }
  }
}

/**
 * Take the shared lease a projector holds while it runs.
 *
 * Shared acquisition does not block on other projectors, so this returns
 * promptly unless a rebuild holds the exclusive lock - in which case the
 * projector waits rather than writing into a schema about to be dropped.
 */
export async function acquireProjectorLease(
  db: Database, waitMs = 10_000,
): Promise<ProjectorLease> {
  const client = await db.pool.connect();
  try {
    // A bounded wait, so a projector blocked behind a rebuild reports that
    // rather than hanging. SET LOCAL would be wrong here: outside an explicit
    // transaction it has no effect at all, so the wait was unbounded and a
    // leaked exclusive lock hung the projector indefinitely.
    await client.query(`SET statement_timeout = ${Math.max(1, Math.trunc(waitMs))}`);
    await client.query("SELECT pg_advisory_lock_shared($1)", [MAINTENANCE_LOCK]);
    await client.query("SET statement_timeout = 0");
    return new ProjectorLease(client);
  } catch (error) {
    client.release();
    throw new MaintenanceLockError(
      `could not take the projector's maintenance lease: `
      + `${error instanceof Error ? error.message : String(error)}. `
      + "A rebuild may be in progress.",
    );
  }
}

/**
 * Take the exclusive lock a rebuild needs, or refuse.
 *
 * Returns a release function. `pg_try_advisory_lock` rather than
 * `pg_advisory_lock`: a rebuild that cannot start should say so.
 */
export async function acquireRebuildLock(db: Database): Promise<() => Promise<void>> {
  const client = await db.pool.connect();
  // As above: a checked-out client's 'error' event is fatal if unhandled.
  const onError = (): void => { /* recorded by the caller's next query failing */ };
  client.on("error", onError);
  let locked = false;
  try {
    const got = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [MAINTENANCE_LOCK]);
    locked = (got.rows[0] as Record<string, unknown>)["locked"] === true;
    if (!locked) {
      throw new MaintenanceLockError(
        "a projection worker or another rebuild holds the read-model maintenance lock. "
        + "Stop the projector before rebuilding: a rebuild drops the schema, and doing that "
        + "beneath an active projector would destroy the tables it is writing into.",
      );
    }
    return async (): Promise<void> => {
      client.removeListener("error", onError);
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [MAINTENANCE_LOCK]);
      } catch {
        // The connection may already be gone.
      } finally {
        client.release();
      }
    };
  } catch (error) {
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock($1)", [MAINTENANCE_LOCK]); } catch { /* gone */ }
    }
    client.removeListener("error", onError);
    client.release();
    throw error;
  }
}

/** How many sessions currently hold the maintenance lock, by mode. */
export async function maintenanceLockHolders(db: Database): Promise<{
  shared: number; exclusive: number;
}> {
  const result = await db.query(
    `SELECT mode, count(*)::bigint AS n FROM pg_locks
      WHERE locktype = 'advisory' AND objid = $1 AND granted
      GROUP BY mode`,
    [String(MAINTENANCE_LOCK)]);
  let shared = 0;
  let exclusive = 0;
  for (const row of result.rows) {
    const o = row as Record<string, unknown>;
    const n = Number(o["n"]);
    if (String(o["mode"]) === "ShareLock") shared += n; else exclusive += n;
  }
  return { shared, exclusive };
}
