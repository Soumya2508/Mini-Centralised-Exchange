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

  /**
   * Whether this lease can still be relied on.
   *
   * A lease is held on a dedicated PostgreSQL session, and stopping the server
   * destroys that session - which releases its advisory lock. A worker that
   * resumed on a dead lease would be projecting with no exclusion guarantee at
   * all, while a rebuild could take the exclusive lock and drop the schema
   * underneath it.
   */
  public get alive(): boolean {
    return !this.#released && this.#client !== null && this.#failed === null;
  }

  /**
   * Confirm the session is still there AND still holds the lock.
   *
   * The error flag catches a connection that broke loudly; this catches one
   * that was reset quietly, and confirms the lock itself rather than merely
   * that a query succeeds.
   */
  public async verify(): Promise<boolean> {
    if (!this.alive) return false;
    const client = this.#client;
    if (client === null) return false;
    try {
      const held = await client.query(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND objid = $1 AND mode = 'ShareLock'
            AND granted AND pid = pg_backend_pid()`,
        [String(MAINTENANCE_LOCK)]);
      return Number((held.rows[0] as Record<string, unknown>)["n"]) === 1;
    } catch (error) {
      this.#failed = error instanceof Error ? error : new Error(String(error));
      return false;
    }
  }

  public get held(): boolean { return !this.#released && this.#client !== null; }

  /** Release the lock and return the connection. Safe to call twice. */
  public async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    const client = this.#client;
    this.#client = null;
    if (client === null) return;
    client.removeListener("error", this.#onError);
    if (this.#failed !== null) {
      // A connection that errored must be DESTROYED, not returned: its state
      // is unknown and the pool would hand it to the next caller.
      client.release(true);
      return;
    }
    try {
      // RESET, not `SET ... = 0`. Setting it to zero leaves the pooled
      // connection with NO statement timeout for whoever gets it next;
      // RESET restores the server's configured default.
      await client.query("RESET statement_timeout");
      await client.query("SELECT pg_advisory_unlock_shared($1)", [MAINTENANCE_LOCK]);
      client.release();
    } catch (error) {
      // Releasing failed, so the connection's state is unknown too.
      void error;
      client.release(true);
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
  // Attached BEFORE the first query: a connection that dies during
  // acquisition emits 'error' too, and an unhandled 'error' event ends the
  // process.
  const duringAcquire = (): void => { /* recorded by the query failing */ };
  client.on("error", duringAcquire);
  try {
    // A bounded wait, so a projector blocked behind a rebuild reports that
    // rather than hanging. SET LOCAL would be wrong here: outside an explicit
    // transaction it has no effect at all, so the wait was unbounded and a
    // leaked exclusive lock hung the projector indefinitely.
    await client.query(`SET statement_timeout = ${Math.max(1, Math.trunc(waitMs))}`);
    await client.query("SELECT pg_advisory_lock_shared($1)", [MAINTENANCE_LOCK]);
    // Back to the server default for the rest of this session's life.
    await client.query("RESET statement_timeout");
    client.removeListener("error", duringAcquire);
    return new ProjectorLease(client);
  } catch (error) {
    client.removeListener("error", duringAcquire);
    client.release(true);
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

/**
 * Confirm an exclusive rebuild lock is still held by this session.
 *
 * Checked the same way and for the same reason as the shared lease: if the
 * session was destroyed, the lock went with it, and a rebuild that carried on
 * would be dropping and rewriting a schema with no exclusion at all.
 */
export async function rebuildLockStillHeld(client: pg.PoolClient): Promise<boolean> {
  try {
    const held = await client.query(
      `SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND objid = $1 AND mode = 'ExclusiveLock'
          AND granted AND pid = pg_backend_pid()`,
      [String(MAINTENANCE_LOCK)]);
    return Number((held.rows[0] as Record<string, unknown>)["n"]) === 1;
  } catch {
    return false;
  }
}

/** How many sessions currently hold the maintenance lock, by mode. */
export async function maintenanceLockHolders(db: Database): Promise<{
  shared: number; exclusive: number;
}> {
  // Scoped to THIS database. Advisory locks are per-database - two databases
  // in one cluster each hold their own - but pg_locks lists every database's,
  // so without this filter the count included holders that have nothing to do
  // with this read model. A second deployment sharing the cluster would have
  // appeared to be holding this one's lease, and a diagnostic that reports
  // exclusion belonging to someone else is worse than none.
  const result = await db.query(
    `SELECT mode, count(*)::bigint AS n FROM pg_locks
      WHERE locktype = 'advisory' AND objid = $1 AND granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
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
