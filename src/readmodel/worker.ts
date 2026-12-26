/**
 * The projection worker loop.
 *
 * Runs in its own process. It holds no ExchangeEngine, takes no ownership
 * lock, and the writer never waits on it: if this process is killed, trading
 * continues and projection lag grows until it comes back.
 *
 * ── Why the cursor, not the notification, drives resumption ──────
 *
 * The boundary file is a hint. A missed, stale or deleted notification costs
 * the projector time, never work: on every iteration it asks the database
 * where it got to and reads forward from there. Nothing is remembered only in
 * this process that would be lost with it.
 *
 * ── Bounded memory ──────────────────────────────────────────────
 *
 * Decoded records exist only for the batch being applied, and batches are
 * bounded by both record count and byte size. A PostgreSQL outage therefore
 * does not accumulate a decoded backlog: the projector stops reading, and the
 * unread remainder stays on disk in the WAL, which is where it already was.
 */

import type { Market } from "../domain/units.js";
import type { Database } from "../postgres/db.js";
import { ConfirmedRollback, DatabaseFault, UnknownCommitOutcome } from "../postgres/db.js";
import { MaintenanceLockError } from "./maintenance.js";
import { readBoundary } from "./boundary.js";
import { Projector, type BatchReport } from "./Projector.js";
import { ProjectionError } from "./cursor.js";
import { genesisDigest } from "../wal/scanner.js";

export interface WorkerOptions {
  readonly pollMs?: number;
  readonly maxBackoffMs?: number;
  /**
   * Give up after this many consecutive failures.
   *
   * Without a bound a DETERMINISTIC failure - a malformed statement, a
   * constraint the data will always violate - is retried forever, and the
   * worker hangs instead of reporting. A transient outage recovers long before
   * this many attempts.
   */
  readonly maxConsecutiveErrors?: number;
  /** Only a rebuild's internal replay sets this; see ProjectorOptions. */
  readonly skipMaintenanceLease?: boolean;
  readonly maxDecisionsPerBatch?: number;
  readonly maxBytesPerBatch?: number;
  /** Stop once the projection reaches this decision. For tests and rebuilds. */
  readonly stopAtDecisionSeq?: number;
  /**
   * Stop as soon as there is nothing authorised left to consume.
   *
   * For a catch-up run. Note what it does NOT mean: not "the projection is
   * complete", only "it has consumed everything the writer had published when
   * it last looked". The writer may publish more a moment later.
   */
  readonly stopWhenIdle?: boolean;
  readonly onBatch?: (report: BatchReport) => void;
  readonly onIdle?: () => void;
  readonly onError?: (error: unknown, consecutive: number) => void;
  /** Called when maintenance ownership was found to be lost. */
  readonly onOwnershipLost?: () => void;
  /** Called once the lease is held and the cursor is verified - not before. */
  readonly onStarted?: (state: {
    cursorInitialised: boolean; maintenanceLeaseHeld: boolean;
  }) => void;
}

export interface WorkerStats {
  readonly batches: number;
  readonly decisions: number;
  readonly trades: number;
  readonly polls: number;
  readonly idleWaits: number;
  readonly databaseErrors: number;
  readonly uncertainCommits: number;
  /** How many times maintenance ownership had to be taken again. */
  readonly ownershipReacquisitions: number;
  readonly lastDecisionSeq: number;
  readonly lagDecisions: number;
}

/**
 * Whether an error is a connection-level failure rather than a decision about
 * the data.
 *
 * Matched on the driver's own codes and messages, because these arrive as
 * plain Errors from the socket layer rather than as the typed faults the
 * transaction helper produces.
 */
function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    // EAI_AGAIN is "temporary failure in name resolution": what Docker's DNS
    // answers for a stopped container, so it is how a composed deployment
    // first sees PostgreSQL go away.
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENOENT", "EPIPE", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH"]
      .includes(code)) {
      return true;
    }
    // PostgreSQL class 57 covers operator intervention, including shutdown.
    if (/^57P0[123]$/.test(code) || code === "08006" || code === "08003" || code === "08001") return true;
  }
  return /connection terminated|connection refused|server closed the connection|terminating connection|Client has encountered a connection error|timeout exceeded when trying to connect/i
    .test(error.message);
}

const DEFAULT_POLL_MS = 25;
const DEFAULT_MAX_BACKOFF_MS = 2_000;
const DEFAULT_MAX_ERRORS = 20;

export class ProjectionWorker {
  readonly #directory: string;
  readonly #options: WorkerOptions;
  readonly #projector: Projector;
  #running = false;
  #stopping = false;
  #stats = {
    batches: 0, decisions: 0, trades: 0, polls: 0, idleWaits: 0,
    databaseErrors: 0, uncertainCommits: 0, ownershipReacquisitions: 0, lastDecisionSeq: 0, lagDecisions: 0,
  };

  public constructor(db: Database, directory: string, market: Market, options: WorkerOptions = {}) {
    this.#directory = directory;
    this.#options = options;
    this.#projector = new Projector(db, directory, market, {
      ...(options.maxDecisionsPerBatch === undefined ? {} : { maxDecisionsPerBatch: options.maxDecisionsPerBatch }),
      ...(options.maxBytesPerBatch === undefined ? {} : { maxBytesPerBatch: options.maxBytesPerBatch }),
      ...(options.skipMaintenanceLease === undefined ? {} : { skipMaintenanceLease: options.skipMaintenanceLease }),
    });
  }

  public get stats(): WorkerStats { return Object.freeze({ ...this.#stats }); }
  public get projector(): Projector { return this.#projector; }

  public stop(): void { this.#stopping = true; }

  /**
   * Consume until stopped, or until `stopAtDecisionSeq` is reached.
   *
   * Errors are classified rather than uniformly retried. A database outage is
   * transient and backs off; an uncertain COMMIT demands re-reading the
   * persistent cursor before anything else; a history or consistency failure
   * is not something retrying can fix and stops the worker.
   */
  public async run(): Promise<WorkerStats> {
    if (this.#running) throw new Error("this worker is already running");
    this.#running = true;
    this.#stopping = false;
    try {
      return await this.#loop();
    } finally {
      // The maintenance lease is released on EVERY exit path, including the
      // fatal ones. Process death would release it too, but only after the
      // connection times out, which would block a rebuild meanwhile.
      this.#running = false;
      await this.#projector.close();
    }
  }

  /**
   * Classify a failure rather than retrying everything alike.
   *
   *   - transient   a connection or pool problem; back off and retry.
   *   - uncertain   COMMIT outcome unknown; the in-memory cursor is void and
   *                 the persistent one decides what happens next.
   *   - contention  another projector moved the cursor; retry immediately.
   *   - fatal       a deterministic SQL failure, or a history or consistency
   *                 failure. Retrying cannot fix it, so it is reported.
   *
   * A history-verification failure is never classified as transient: treating
   * "this read model belongs to a different log" as an outage would retry
   * forever against a projection that must not continue at all.
   */
  #classify(error: unknown): "transient" | "uncertain" | "contention" | "fatal" {
    if (error instanceof UnknownCommitOutcome) return "uncertain";
    if (error instanceof ProjectionError) {
      return /moved the cursor|cursor moved/.test(error.message) ? "contention" : "fatal";
    }
    if (error instanceof MaintenanceLockError) return "transient";
    // A confirmed rollback means a statement failed deterministically: the
    // same batch will fail the same way.
    if (error instanceof ConfirmedRollback) return "fatal";
    if (error instanceof DatabaseFault) return "transient";
    // A failure to CONNECT is transient and does not arrive wrapped: it
    // happens while acquiring a client, before any transaction exists. An
    // actual server stop produced "connect ENOENT .../.s.PGSQL.5433", which
    // was classified fatal and fail-stopped the worker after one attempt.
    if (isConnectionFailure(error)) return "transient";
    return "fatal";
  }

  async #loop(): Promise<WorkerStats> {
    const pollMs = Math.max(1, this.#options.pollMs ?? DEFAULT_POLL_MS);
    const maxBackoff = Math.max(pollMs, this.#options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    const maxErrors = Math.max(1, this.#options.maxConsecutiveErrors ?? DEFAULT_MAX_ERRORS);
    const digest = genesisDigest(this.#directory);
    // Ownership and the cursor are established HERE. Anything that reports
    // readiness must do so after this resolves, not before: a ready line
    // written earlier announces a projector that has not taken its lease and
    // has not verified its cursor, so a harness timing from it measures
    // startup as though it were steady state.
    await this.#projector.start();
    this.#options.onStarted?.({
      cursorInitialised: this.#projector.cursor !== null,
      maintenanceLeaseHeld: this.#options.skipMaintenanceLease !== true,
    });

    let backoff = pollMs;
    let consecutiveErrors = 0;
    // While set, the loop may do nothing but re-verify: an uncertain COMMIT
    // leaves this process's idea of the cursor worthless, and projecting from
    // it could duplicate or skip effects.
    let needsResync = false;

    while (!this.#stopping) {
      const target = this.#options.stopAtDecisionSeq;
      const cursor = this.#projector.cursor;
      if (!needsResync && target !== undefined && cursor !== null && cursor.decisionSeq >= target) break;

      if (needsResync) {
        try {
          // Ownership FIRST, then state. A database outage destroys the
          // lease's session, and an advisory lock dies with its session, so a
          // worker that only re-verified the cursor would resume with no
          // exclusion at all - the cursor perfectly correct, the guarantee
          // around it gone.
          if (!(await this.#projector.ownershipIntact())) {
            this.#stats.ownershipReacquisitions += 1;
            this.#options.onOwnershipLost?.();
            await this.#projector.reacquireOwnership();
          }
          // Only now is re-verifying the cursor and history meaningful.
          await this.#projector.resynchronise();
          needsResync = false;
          consecutiveErrors = 0;
          backoff = pollMs;
          continue;
        } catch (error) {
          consecutiveErrors += 1;
          this.#options.onError?.(error, consecutiveErrors);
          // A history or consistency failure during resync is FATAL. Only a
          // transient fault is worth waiting out.
          if (this.#classify(error) !== "transient" || consecutiveErrors > maxErrors) throw error;
          await this.#sleep(backoff);
          backoff = Math.min(maxBackoff, backoff * 2);
          continue;
        }
      }

      this.#stats.polls += 1;
      let boundary;
      try {
        boundary = readBoundary(this.#directory, digest);
      } catch (error) {
        // A boundary belonging to another log, or malformed. Retrying will
        // not change it and acting on it would be worse.
        this.#options.onError?.(error, ++consecutiveErrors);
        throw error;
      }

      if (boundary === null) {
        // The writer has published nothing. There is nothing AUTHORISED to
        // read - and the log's own length is not a substitute, because a
        // present frame is not a durable one.
        this.#stats.idleWaits += 1;
        this.#options.onIdle?.();
        if (this.#options.stopWhenIdle === true) break;
        await this.#sleep(pollMs);
        continue;
      }

      this.#stats.lagDecisions = Math.max(0, boundary.decisionSeq - (cursor?.decisionSeq ?? 0));

      try {
        const report = await this.#projector.projectOnce(boundary);
        consecutiveErrors = 0;
        backoff = pollMs;
        if (report === null) {
          this.#stats.idleWaits += 1;
          this.#options.onIdle?.();
          if (this.#options.stopWhenIdle === true) break;
          await this.#sleep(pollMs);
          continue;
        }
        this.#stats.batches += 1;
        this.#stats.decisions += report.decisions;
        this.#stats.trades += report.trades;
        this.#stats.lastDecisionSeq = report.toDecisionSeq;
        this.#options.onBatch?.(report);
        // No sleep: there may be more authorised work waiting.
      } catch (error) {
        consecutiveErrors += 1;
        const kind = this.#classify(error);
        this.#options.onError?.(error, consecutiveErrors);

        if (consecutiveErrors > maxErrors) {
          // Whatever this is, retrying is not fixing it.
          throw error;
        }
        if (kind === "fatal") {
          // Reported with its own diagnostic rather than absorbed. Restart
          // procedure: fix the cause, then start a new worker - the
          // persistent cursor makes that safe.
          this.#stats.databaseErrors += 1;
          throw error;
        }
        if (kind === "uncertain") {
          this.#stats.uncertainCommits += 1;
          needsResync = true;
          await this.#sleep(backoff);
          backoff = Math.min(maxBackoff, backoff * 2);
          continue;
        }
        if (kind === "contention") {
          await this.#sleep(pollMs);
          continue;
        }
        // transient
        this.#stats.databaseErrors += 1;
        needsResync = true;
        await this.#sleep(backoff);
        backoff = Math.min(maxBackoff, backoff * 2);
      }
    }

    return this.stats;
  }

  async #sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  }
}

/** Where the projection stands, for status queries and tests. */
export async function projectionStatus(db: Database, directory: string): Promise<{
  cursorDecisionSeq: number; cursorWalOffset: number;
  boundaryDecisionSeq: number | null; lagDecisions: number | null;
}> {
  const { readCursor } = await import("./cursor.js");
  const cursor = await readCursor(db);
  let boundary = null;
  try { boundary = readBoundary(directory, genesisDigest(directory)); } catch { boundary = null; }
  return {
    cursorDecisionSeq: cursor?.decisionSeq ?? 0,
    cursorWalOffset: cursor?.walOffset ?? 0,
    boundaryDecisionSeq: boundary?.decisionSeq ?? null,
    lagDecisions: boundary === null ? null : Math.max(0, boundary.decisionSeq - (cursor?.decisionSeq ?? 0)),
  };
}
