/**
 * Connection and transaction helpers.
 *
 * ── The one rule ───────────────────────────────────────────────
 *
 * Every statement belonging to one command runs on the SAME checked-out
 * connection, BEGIN and COMMIT included. A pool hands out a different
 * connection per query by default, so issuing BEGIN through the pool and then
 * a SELECT through the pool can put them on different backends - the BEGIN
 * opens a transaction nobody else joins, and the work commits piecemeal. The
 * `transaction` helper exists so that cannot happen by accident.
 *
 * ── Outcome categories ─────────────────────────────────────────
 *
 * Three things can go wrong and they are not the same thing:
 *
 *   business rejection  the command was legitimately refused. The
 *                       transaction is rolled back and the state is
 *                       unchanged. Expected.
 *   database/internal   a constraint violation, a type error, a bug. NOT a
 *                       business rejection, and never reported as one: a
 *                       CHECK failing means this code tried to write an
 *                       impossible row.
 *   unknown outcome     the connection died during or after COMMIT. Whether
 *                       the transaction committed is genuinely unknown.
 *                       Never retried: idempotency is a later stage, and
 *                       retrying an ambiguous commit is how money gets
 *                       created.
 */

import pg from "pg";
import { installExactTypeParsers } from "./numeric.js";

export interface DbConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly database: string;
  readonly password?: string;
  readonly max?: number;
  readonly statementTimeoutMs?: number;
}

/** A business rejection raised from inside a transaction body. */
export class BusinessRejection extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BusinessRejection";
    this.code = code;
  }
}

/** A database or implementation fault. Never a business outcome. */
export class DatabaseFault extends Error {
  public override readonly cause: unknown;
  /** The PostgreSQL SQLSTATE, when there is one. */
  public readonly sqlState: string | undefined;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "DatabaseFault";
    this.cause = cause;
    const code = (cause as { code?: unknown } | null)?.code;
    this.sqlState = typeof code === "string" ? code : undefined;
  }
}

/**
 * The transaction may or may not have committed.
 *
 * Raised when the connection fails at or after COMMIT. The caller must not
 * retry; it must report the ambiguity.
 */
export class UnknownCommitOutcome extends Error {
  public override readonly cause: unknown;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "UnknownCommitOutcome";
    this.cause = cause;
  }
}

export type TransactionBody<T> = (client: pg.PoolClient) => Promise<T>;

export class Database {
  readonly #pool: pg.Pool;
  readonly #statementTimeoutMs: number;
  #closed = false;

  public constructor(config: DbConfig) {
    installExactTypeParsers();
    this.#statementTimeoutMs = config.statementTimeoutMs ?? 30_000;
    this.#pool = new pg.Pool({
      host: config.host, port: config.port, user: config.user,
      database: config.database,
      ...(config.password === undefined ? {} : { password: config.password }),
      max: config.max ?? 10,
      // Fail fast rather than hanging a benchmark on a lock.
      statement_timeout: this.#statementTimeoutMs,
      idleTimeoutMillis: 10_000,
    });
    // A pool error with no handler is an unhandled rejection that kills the
    // process; swallowing it here keeps a dropped idle connection survivable.
    this.#pool.on("error", () => { /* idle client failure; the pool replaces it */ });
  }

  public get pool(): pg.Pool { return this.#pool; }

  /** One query outside any transaction. For reads that need no coherence. */
  public async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string, values: readonly unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    try {
      return await this.#pool.query<R>(text, values as unknown[]);
    } catch (error) {
      throw new DatabaseFault(`query failed: ${(error as Error).message}`, error);
    }
  }

  /**
   * Run `body` inside one transaction on one connection.
   *
   * The connection is released in `finally`, on every path. A BusinessRejection
   * thrown by the body rolls back and propagates unchanged - it is an answer,
   * not a failure. Anything else becomes a DatabaseFault, except a failure at
   * COMMIT, which becomes UnknownCommitOutcome.
   */
  public async transaction<T>(
    body: TransactionBody<T>,
    options: { readonly isolation?: "read committed" | "repeatable read" | "serializable"; readonly readOnly?: boolean } = {},
  ): Promise<T> {
    if (this.#closed) throw new DatabaseFault("database is closed", null);
    const client = await this.#pool.connect();

    // A connection that dies mid-transaction emits 'error' on the CLIENT, not
    // on the pool. With no listener that is an uncaught exception which takes
    // the process down - a killed backend, an administrator disconnect or a
    // server restart would crash the exchange rather than failing one command.
    // The error still surfaces through the awaited query that was in flight;
    // this listener only stops it also being thrown globally.
    let connectionDied: Error | null = null;
    const onClientError = (error: Error): void => { connectionDied = error; };
    client.on("error", onClientError);

    let began = false;
    let committing = false;
    let destroyed = false;
    try {
      const level = options.isolation ?? "read committed";
      await client.query(`BEGIN ISOLATION LEVEL ${level.toUpperCase()}${options.readOnly === true ? " READ ONLY" : ""}`);
      began = true;
      const result = await body(client);
      committing = true;
      await client.query("COMMIT");
      return result;
    } catch (error) {
      if (committing) {
        // The failure happened at COMMIT. We do not know whether it landed.
        throw new UnknownCommitOutcome(
          `COMMIT failed or was interrupted; the transaction's outcome is unknown and must not be retried: ${(error as Error).message}`,
          error,
        );
      }
      if (began) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // The connection is unusable. Destroying it is the only safe
          // disposal: returning it to the pool would hand the next caller a
          // connection with an open aborted transaction.
          client.release(true);
          destroyed = true;
          began = false;
          if (error instanceof BusinessRejection) throw error;
          throw new DatabaseFault(`transaction failed and rollback also failed: ${(error as Error).message}`, error);
        }
      }
      if (error instanceof BusinessRejection) throw error;
      if (error instanceof DatabaseFault) throw error;
      throw new DatabaseFault(`transaction failed: ${(error as Error).message}`, error);
    } finally {
      client.removeListener("error", onClientError);
      if (!destroyed) {
        // A connection that reported an error is destroyed rather than
        // returned: handing the next caller a broken socket, or one with an
        // open aborted transaction, is worse than opening a new one.
        try { client.release(connectionDied !== null ? true : undefined); }
        catch { /* already released */ }
      }
    }
  }

  public async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#pool.end();
  }

  public get idleCount(): number { return this.#pool.idleCount; }
  public get totalCount(): number { return this.#pool.totalCount; }
  public get waitingCount(): number { return this.#pool.waitingCount; }
}
