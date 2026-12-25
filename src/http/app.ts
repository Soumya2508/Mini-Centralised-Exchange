/**
 * Starting and stopping the application.
 *
 * ── Startup order, and why it is that order ──────────────────────
 *
 *   1. validate configuration — before anything is opened, so a typo fails
 *      immediately rather than after the WAL lock is taken;
 *   2. open and recover the authoritative exchange — recovery must finish
 *      before any command can be admitted;
 *   3. establish the published boundary — so a projector has something
 *      authorised to read from the moment it starts;
 *   4. initialise adapters — the read model connection, which may be absent;
 *   5. accept HTTP only now. A request admitted before recovery completed
 *      would be a command against a half-built state.
 *
 * The PostgreSQL projector is a separate process and is NOT started here.
 * Trading stays available when projected queries are not.
 *
 * ── Demo provisioning ────────────────────────────────────────────
 *
 * Demo balances are credited under FIXED idempotency keys, so a restart
 * re-issues the same keys and the existing registry returns the original
 * outcomes. Unconditional crediting on every start would multiply the demo
 * balances by the number of restarts.
 *
 * ── Stale ownership locks ────────────────────────────────────────
 *
 * The WAL directory is owned exclusively. If a previous process died without
 * releasing it, startup fails with the lock file named. The lock is never
 * removed automatically: a lock file whose owner is still alive and a lock
 * file whose owner is gone look identical from outside, and deleting the
 * wrong one admits two writers to one log. Recovery is manual and deliberate:
 * confirm no exchange process is running against that directory, then remove
 * the named lock file.
 */

import type { Market } from "../domain/units.js";
import { createMarket } from "../domain/units.js";
import { DurableExchange } from "../wal/DurableExchange.js";
import { Database } from "../postgres/db.js";
import { installExactTypeParsers } from "../postgres/numeric.js";
import { ExchangeServer } from "./server.js";
import { DEMO_USERS } from "./identity.js";
import { parseDecimalToUnits } from "./decimal.js";

export interface AppConfig {
  readonly walDirectory: string;
  readonly port: number;
  readonly market?: unknown;
  /** Omit to run without projected endpoints. */
  readonly database?: {
    readonly host: string; readonly port: number; readonly database: string; readonly user: string;
  } | undefined;
  /** Fund the demo accounts on startup, idempotently. */
  readonly provisionDemoBalances?: boolean;
  readonly enableAdmin?: boolean;
  /** Address to bind; defaults to 127.0.0.1. Only a container sets 0.0.0.0. */
  readonly bindHost?: string;
  /** Extra Host header values to answer to, such as a Compose service name. */
  readonly allowedHosts?: readonly string[];
  readonly announceBoundaryIntervalMs?: number;
}

export const DEFAULT_MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

/** Demo funding, fixed so a restart cannot double it. */
const DEMO_FUNDING: ReadonlyArray<{ userId: number; asset: "base" | "quote"; amount: string }> =
  Object.freeze([
    { userId: 1, asset: "quote", amount: "1000000.00" },
    { userId: 2, asset: "base", amount: "10.00000000" },
    { userId: 3, asset: "quote", amount: "500000.00" },
    { userId: 3, asset: "base", amount: "5.00000000" },
    { userId: 4, asset: "base", amount: "20.00000000" },
  ]);

export interface RunningApp {
  readonly exchange: DurableExchange;
  readonly server: ExchangeServer;
  readonly market: Market;
  readonly port: number;
  readonly database: Database | null;
  readonly recovery: Record<string, unknown>;
  shutdown(): Promise<void>;
}

function validateConfig(config: AppConfig): void {
  if (typeof config.walDirectory !== "string" || config.walDirectory.length === 0) {
    throw new Error("walDirectory is required");
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65_535) {
    throw new Error(`port must be 0..65535, got ${String(config.port)}`);
  }
}

/**
 * Refuse to serve a projection built from a different write-ahead log.
 *
 * A projection with no cursor row has not been built from anything and is
 * accepted: the projector will initialise it from this log.
 *
 * The check is the HISTORY CHAIN, not the genesis digest. Genesis records the
 * market, so two independently created logs of the same market hash to the
 * same genesis digest - measured, not assumed:
 *
 *   /tmp/verify-wal  718a6f38...6a57eaa6
 *   /tmp/other-wal   718a6f38...6a57eaa6     (different logs, same digest)
 *
 * So a genesis comparison accepted a database projected from a completely
 * different history. The chain covers every decision in the prefix, so two
 * logs diverge at their first decision and the mismatch is caught.
 *
 * verifyChain also establishes the cursor's decision count against the log,
 * which catches the specific failure observed here: a projection at decision
 * 17 attached to a writer holding 5, reporting itself caught up and serving
 * orders this exchange had never created.
 */
async function assertReadModelMatchesLog(
  database: Database, walDirectory: string,
): Promise<void> {
  const { readCursor } = await import("../readmodel/cursor.js");
  const { verifyChain } = await import("../readmodel/reader.js");

  let cursor;
  try {
    cursor = await readCursor(database);
  } catch {
    // No read-model schema yet: nothing projected, nothing to mismatch.
    return;
  }
  if (cursor === null) return;

  try {
    verifyChain(walDirectory, cursor.walOffset, cursor.historyChain, cursor.decisionSeq);
  } catch (error) {
    throw new Error(
      "this database holds a projection of a DIFFERENT write-ahead log.\n\n"
      + `  ${error instanceof Error ? error.message : String(error)}\n\n`
      + `  the projection is at decision ${cursor.decisionSeq}, byte ${cursor.walOffset}\n\n`
      + "A read model belongs to exactly one log. Serving this one would present another "
      + "history's orders, trades and balances as this exchange's.\n\n"
      + "Use a database projected from this log, point this exchange at the log the database "
      + "was built from, or rebuild the read model against this log with:\n\n"
      + `    node build/src/readmodel/main.js --wal ${walDirectory} --rebuild\n\n`
      + "The pairing is part of the deployment contract, not something the exchange can "
      + "reconcile on its own.",
    );
  }
}

export async function startApp(config: AppConfig): Promise<RunningApp> {
  // 1. configuration, before anything is opened
  validateConfig(config);
  const market = createMarket(config.market ?? DEFAULT_MARKET_INPUT);

  // Everything acquired past this point is released if a later step fails.
  // Without this, a failure after the exchange took WAL ownership - an
  // occupied HTTP port, for instance - left the lock held by a process that
  // never started, so a corrected retry on the same directory was refused.
  let exchange: DurableExchange | null = null;
  let database: Database | null = null;
  let server: ExchangeServer | null = null;
  const unwind = async (): Promise<void> => {
    // Each step is independent: one failing must not prevent the others.
    if (server !== null) {
      try { await server.close(); } catch { /* best effort */ }
    }
    if (exchange !== null) {
      // shutdown() also clears the boundary publisher's timer and releases
      // the WAL lock.
      try { await exchange.shutdown(); } catch { /* best effort */ }
    }
    if (database !== null) {
      try { await database.close(); } catch { /* best effort */ }
    }
  };

  try {
    // 2. the authoritative exchange, recovered before anything else
    try {
      exchange = DurableExchange.open(config.walDirectory, config.market ?? DEFAULT_MARKET_INPUT, {
        durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
        idempotencyCapacity: 200_000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/lock/i.test(message)) {
        throw new Error(
          `${message}\n\nThe write-ahead log directory is owned exclusively. If a previous process `
          + "died without releasing it, confirm no exchange is running against this directory and "
          + "then remove the lock file named above. It is never removed automatically: a live owner "
          + "and a dead one look identical from outside, and removing the wrong lock admits two "
          + "writers to one log.",
        );
      }
      throw error;
    }
    const recovery = exchange.recovery as unknown as Record<string, unknown>;

    // 3. the published boundary, so a projector has something to read
    exchange.announceBoundaryTo(config.announceBoundaryIntervalMs ?? 25);

    // 4. adapters
    if (config.database !== undefined) {
      installExactTypeParsers();
      database = new Database({ ...config.database, max: 8 });
    }

    // ── the local deployment contract ──
    //
    // A read model belongs to ONE write-ahead log. Attaching a database
    // projected from a different log produced a working-looking exchange that
    // served another history's orders as its own: a writer five decisions old
    // reporting a projection at decision seventeen, "caught up", listing
    // orders this exchange had never created.
    //
    // Matching market configuration is not enough to detect it - two logs of
    // the same market agree on that. The genesis digest identifies the log
    // itself, and the projection cursor already records the one it was built
    // from, so the check is a single comparison at startup.
    if (database !== null) {
      await assertReadModelMatchesLog(database, config.walDirectory);
    }

    // Demo provisioning, under fixed keys so restarts do not re-credit.
    if (config.provisionDemoBalances === true) {
      for (const entry of DEMO_FUNDING) {
        const asset = entry.asset === "base" ? market.base : market.quote;
        const decimals = entry.asset === "base" ? market.baseDecimals : market.quoteDecimals;
        const amount = parseDecimalToUnits(entry.amount, decimals, "amount");
        const outcome = await exchange.submitAdmin({
          command: { kind: "credit", userId: entry.userId, asset, amount: amount.toString() },
          idempotencyKey: `demo-funding:${String(entry.userId)}:${asset}`,
        });
        if (outcome.status !== "accepted") {
          throw new Error(
            `demo provisioning failed for user ${entry.userId} ${asset}: ${outcome.status}`);
        }
      }
    }

    // 5. HTTP, only now
    server = new ExchangeServer({
      exchange, market, walDirectory: config.walDirectory,
      database: database ?? undefined,
      ...(config.enableAdmin === undefined ? {} : { enableAdmin: config.enableAdmin }),
      ...(config.bindHost === undefined ? {} : { bindHost: config.bindHost }),
      ...(config.allowedHosts === undefined ? {} : { allowedHosts: config.allowedHosts }),
    });
    const port = await server.listen(config.port);

    const boundExchange = exchange;
    const boundServer = server;
    const boundDatabase = database;
    // One shutdown promise shared by every caller, so concurrent callers all
    // await the same completion instead of racing three teardowns.
    let shutdownPromise: Promise<void> | null = null;

    return {
      exchange: boundExchange, server: boundServer, market, port,
      database: boundDatabase, recovery,
      async shutdown(): Promise<void> {
        shutdownPromise ??= (async (): Promise<void> => {
          // Reverse order: stop admitting, let admitted commands finish, drain
          // the writer, publish the final boundary, then release. Each step is
          // attempted even if an earlier one threw, and the first error is
          // re-thrown once everything has been released.
          let first: unknown = null;
          try { await boundServer.close(); } catch (error) { first ??= error; }
          try { await boundExchange.shutdown(); } catch (error) { first ??= error; }
          if (boundDatabase !== null) {
            try { await boundDatabase.close(); } catch (error) { first ??= error; }
          }
          if (first !== null) throw first;
        })();
        await shutdownPromise;
      },
    };
  } catch (error) {
    await unwind();
    throw error;
  }
}

export { DEMO_USERS, DEMO_FUNDING };
