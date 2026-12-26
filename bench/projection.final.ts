/**
 * Experiment 3 — CQRS projection batching.
 *
 * Two questions, kept apart because they are different:
 *
 *  1. How much does batching improve PROJECTION throughput? Measured by
 *     projecting one identical, already-committed history into two fresh
 *     isolated read models.
 *  2. Can the read model keep up with a live writer? Measured separately,
 *     with the independent projector running alongside an active writer.
 *
 * The two configurations differ ONLY in `maxDecisionsPerBatch`. Both use the
 * same `Projector` and the same `applyBatch`, so this is not a comparison
 * between two implementations - it is the same implementation with its batch
 * bound set to 1 and to its default.
 *
 * That means the comparison is NOT of SQL batching alone. Setting the bound
 * to 1 changes three things together:
 *
 *   - transaction frequency: one transaction per decision, rather than one
 *     per batch of decisions;
 *   - row coalescing: a resting order hit by many takers within one batch is
 *     written once carrying its final state, rather than once per decision;
 *   - statement count: `applyBatch` emits one multi-row statement per table
 *     per batch, so fewer batches means fewer statements.
 *
 * All three are reported, and no claim is made that any one of them is
 * responsible on its own.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange } from "../src/wal/DurableExchange.js";
import { Database } from "../src/postgres/db.js";
import { installExactTypeParsers } from "../src/postgres/numeric.js";
import { ProjectionWorker } from "../src/readmodel/worker.js";
import { migrateReadModel, setReadModelMarket } from "../src/readmodel/migrate.js";
import { readCursor } from "../src/readmodel/cursor.js";
import { MARKET, MARKET_INPUT } from "./final.bench.js";

const QUOTE = 10n ** 6n;
const LOT = 10n ** 4n;
const MAKER = 100;

export interface History {
  readonly directory: string;
  readonly decisions: number;
  readonly trades: number;
  readonly bytes: number;
}

/**
 * Build one representative committed history with the real exchange.
 *
 * Produced once and projected by both configurations, so they consume
 * identical input. Deliberately includes repeated hits on the same resting
 * order, because that is what row coalescing acts on - a history without it
 * would understate batching and a history of nothing else would overstate it.
 */
export async function buildHistory(
  takers: number, orders: number, restingOrders: number,
): Promise<History> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "proj-history-"));
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
    idempotencyCapacity: 400_000,
  });
  let trades = 0;
  // Without this nothing is PUBLISHED, so a projector has no authorised range
  // and projects zero decisions - which is what happened the first time this
  // ran, reporting 0 dec/s for both configurations and an NaN ratio.
  exchange.announceBoundaryTo(25);
  try {
    for (let u = 1; u <= takers; u++) {
      await exchange.submitAdmin({
        command: { kind: "credit", userId: u, asset: "USDT", amount: (10n ** 15n).toString() },
        idempotencyKey: `f${String(u)}`,
      });
    }
    await exchange.submitAdmin({
      command: { kind: "credit", userId: MAKER, asset: "BTC", amount: (10n ** 15n).toString() },
      idempotencyKey: "fm",
    });
    for (let i = 0; i < restingOrders; i++) {
      await exchange.submit({
        command: {
          kind: "place", userId: MAKER, side: "sell",
          price: ((10_000n + BigInt(i)) * QUOTE).toString(),
          quantity: (5_000n * LOT).toString(),
        },
        idempotencyKey: `r${String(i)}`,
      });
    }
    let index = 0;
    await Promise.all(Array.from({ length: 25 }, async () => {
      for (;;) {
        const i = index++;
        if (i >= orders) return;
        const r = await exchange.submit({
          command: {
            kind: "place", userId: 1 + (i % takers), side: "buy",
            price: (20_000n * QUOTE).toString(), quantity: LOT.toString(),
          },
          idempotencyKey: `t${String(i)}`,
        });
        if (r.status === "accepted" && !r.duplicate) trades += r.transaction.trades.length;
      }
    }));
    const boundary = exchange.publishedBoundary();
    return {
      directory,
      decisions: boundary.decisionSeq,
      trades,
      bytes: boundary.walOffset,
    };
  } finally {
    await exchange.shutdown();
  }
}

export interface ProjectionResult {
  readonly label: string;
  readonly maxDecisionsPerBatch: number;
  readonly decisionsProjected: number;
  readonly tradesProjected: number;
  readonly catchUpSeconds: number;
  readonly decisionsPerSecond: number;
  readonly tradesPerSecond: number;
  readonly batches: number;
  readonly meanBatchSize: number;
  readonly sqlTransactions: number;
  readonly sqlStatements: number | null;
  /** Rows written, counted by applyBatch rather than by server statistics. */
  readonly rowWrites: number;
  readonly rowsInserted: number;
  readonly rowsUpdated: number;
  readonly finalCursorDecisionSeq: number;
  readonly finalCursorWalOffset: number;
  /** Row counts, for proving the two produce equivalent state. */
  readonly state: Record<string, number>;
}

async function counters(db: Database, settle: boolean): Promise<{
  xact: number; inserted: number; updated: number; statements: number | null;
}> {
  // Tuple counters are published per BACKEND, on a delay, and
  // pg_stat_force_next_flush() flushes only the calling backend - not the
  // pooled clients the projector actually wrote through. A batched run
  // finishes in under a second, so those backends had not yet published and
  // the counters read as zero while the tables plainly held the rows.
  //
  // Waiting lets each idle backend flush its own statistics. Still only an
  // approximation of when, which is why the row figures are reported as
  // indicative and the transaction and statement counts - which come from
  // committed counters - carry the argument.
  if (settle) {
    await new Promise<void>((r) => { setTimeout(r, 2_000); });
  }
  try {
    await db.query("SELECT pg_stat_force_next_flush()");
  } catch {
    // Older servers do not have it; the counters are then approximate.
  }
  const row = await db.query<{ x: string; i: string; u: string }>(
    `SELECT xact_commit::text AS x, tup_inserted::text AS i, tup_updated::text AS u
       FROM pg_stat_database WHERE datname = current_database()`);
  const first = row.rows[0];
  // TOP-LEVEL statements only. Under `track=all` this count was dominated by
  // PostgreSQL's own referential-integrity trigger checks - one
  // `SELECT 1 FROM ONLY readmodel.orders WHERE order_id = $1` per referencing
  // row - which measures foreign-key enforcement rather than the projector's
  // SQL, and made a batched run look like it issued thousands of statements.
  let statements: number | null = null;
  try {
    // Scoped to this database: pg_stat_statements is cluster-wide, and the
    // two configurations project into different databases.
    const calls = await db.query<{ c: string }>(
      `SELECT coalesce(sum(calls), 0)::text AS c FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`);
    statements = Number(calls.rows[0]?.c ?? 0);
  } catch {
    // pg_stat_statements is not loaded; reported as not measured.
  }
  return {
    xact: Number(first?.x ?? 0),
    inserted: Number(first?.i ?? 0),
    updated: Number(first?.u ?? 0),
    statements,
  };
}

async function projectedState(db: Database): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ["orders", "trades", "balances", "accounts", "supply"]) {
    const r = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM readmodel.${table}`);
    out[table] = Number(r.rows[0]?.n ?? 0);
  }
  // Column names read from readmodel/schema.sql, not guessed: the orders
  // table has original_qty / executed_qty / open_qty, and no `quantity`.
  const sums = await db.query<{ exec: string | null; orig: string | null; open: string | null }>(
    `SELECT sum(executed_qty)::text AS exec, sum(original_qty)::text AS orig,
            sum(open_qty)::text AS open FROM readmodel.orders`);
  out["sumExecutedQty"] = Number(sums.rows[0]?.exec ?? 0);
  out["sumOriginalQty"] = Number(sums.rows[0]?.orig ?? 0);
  out["sumOpenQty"] = Number(sums.rows[0]?.open ?? 0);
  const traded = await db.query<{ q: string | null; v: string | null }>(
    `SELECT sum(quantity)::text AS q, sum(quote_amount)::text AS v FROM readmodel.trades`);
  out["sumTradedQty"] = Number(traded.rows[0]?.q ?? 0);
  out["sumTradedValue"] = Number(traded.rows[0]?.v ?? 0);
  const bal = await db.query<{ a: string | null; l: string | null }>(
    `SELECT sum(available)::text AS a, sum(locked)::text AS l FROM readmodel.balances`);
  out["sumAvailable"] = Number(bal.rows[0]?.a ?? 0);
  out["sumLocked"] = Number(bal.rows[0]?.l ?? 0);
  return out;
}

/** Project `history` into a fresh read model with the given batch bound. */
export async function projectHistory(
  history: History, database: string, maxDecisionsPerBatch: number, label: string,
): Promise<ProjectionResult> {
  installExactTypeParsers();
  const db = new Database({
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    database, user: process.env["PGUSER"] ?? "postgres", max: 6,
  });
  try {
    // Setup: schema and market, outside the timed window.
    await migrateReadModel(db);
    await setReadModelMarket(db, MARKET);

    let batches = 0;
    let decisions = 0;
    let trades = 0;
    let rowWrites = 0;
    const worker = new ProjectionWorker(db, history.directory, MARKET, {
      stopWhenIdle: true, pollMs: 1, maxDecisionsPerBatch,
      onBatch: (report) => {
        batches += 1;
        decisions += report.decisions;
        trades += report.trades ?? 0;
        // Rows the projector actually wrote, from its OWN report.
        //
        // pg_stat_database was the wrong source: tuple counters are published
        // per backend on a delay, and the pooled clients the projector writes
        // through had not published by the time a sub-second batched run
        // finished - so they read as zero while the tables plainly held the
        // rows. These counts come from applyBatch itself and need no flush.
        rowWrites += report.accountsCreated + report.balanceRows + report.supplyRows
          + report.orderRows + report.trades;
      },
    });

    const before = await counters(db, false);
    const started = process.hrtime.bigint();
    await worker.run();
    const elapsed = Number(process.hrtime.bigint() - started) / 1e9;
    const after = await counters(db, true);

    const cursor = await readCursor(db);
    const state = await projectedState(db);

    return {
      label, maxDecisionsPerBatch,
      decisionsProjected: decisions,
      tradesProjected: trades,
      catchUpSeconds: elapsed,
      decisionsPerSecond: decisions / elapsed,
      tradesPerSecond: trades / elapsed,
      batches,
      meanBatchSize: batches === 0 ? 0 : decisions / batches,
      // Deltas, so the schema creation above is excluded.
      sqlTransactions: after.xact - before.xact,
      sqlStatements: after.statements === null || before.statements === null
        ? null : after.statements - before.statements,
      rowWrites,
      rowsInserted: after.inserted - before.inserted,
      rowsUpdated: after.updated - before.updated,
      finalCursorDecisionSeq: cursor?.decisionSeq ?? 0,
      finalCursorWalOffset: cursor?.walOffset ?? 0,
      state,
    };
  } finally {
    await db.close();
  }
}
