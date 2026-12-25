/**
 * Stage G benchmarks: does moving projection work off the execution path
 * provide useful isolation?
 *
 * The honest framing: the projector runs on the SAME machine, sharing two
 * vCPUs and one disk with the writer. Zero interference is not a plausible
 * hypothesis and is not assumed. A measurable cost is a valid result.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";

import { createMarket, type Market } from "../src/domain/units.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { Database } from "../src/postgres/db.js";
import { installExactTypeParsers } from "../src/postgres/numeric.js";
import { migrateReadModel, setReadModelMarket } from "../src/readmodel/migrate.js";
import { ProjectionWorker } from "../src/readmodel/worker.js";
import { ReadModelQueries } from "../src/readmodel/queries.js";
import { readCursor } from "../src/readmodel/cursor.js";
import { summarise } from "./harness.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));

export type Scenario =
  | "writer-alone"
  | "writer-plus-projector"
  | "writer-plus-projector-and-reads"
  | "writer-projector-stopped"
  | "writer-during-catchup";

export interface ProjectionResult {
  readonly scenario: Scenario;
  readonly commands: number;
  readonly acceptedPerSecond: number;
  readonly durableDecisionsPerSecond: number;
  readonly latencyP50Us: number;
  readonly latencyP95Us: number;
  readonly latencyP99Us: number;
  readonly meanBatchSize: number;
  readonly maxBatchSize: number;
  readonly projectionDecisionsPerSecond: number | null;
  readonly projectionBatches: number | null;
  readonly meanProjectionBatch: number | null;
  readonly projectionTxnLatencyP50Us: number | null;
  readonly projectionTxnLatencyP99Us: number | null;
  readonly lagAtEndDecisions: number | null;
  readonly catchUpMs: number | null;
  readonly walBytesPerSecond: number;
  readonly readQueryP50Us: number | null;
  readonly readQueries: number;
  readonly peakRssMiB: number;
  readonly cpuSeconds: number;
}

function peakRssMiB(): number {
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const line = status.split("\n").find((l) => l.startsWith("VmHWM:"));
    return Number((line ?? "").replace(/[^0-9]/g, "")) / 1024;
  } catch { return 0; }
}

async function freshDb(label: string): Promise<{ db: Database; name: string; drop: () => Promise<void> }> {
  const pg = await import("pg");
  const base = {
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    user: process.env["PGUSER"] ?? "postgres",
  };
  const name = `gbench_${label}_${process.pid}_${Date.now() % 100000}`;
  const admin = new pg.default.Client({ ...base, database: "postgres" });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const db = new Database({ ...base, database: name, max: 8 });
  await migrateReadModel(db);
  await setReadModelMarket(db, MARKET);
  return {
    db, name,
    async drop(): Promise<void> {
      await db.close();
      const cleanup = new pg.default.Client({ ...base, database: "postgres" });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name}`);
      await cleanup.end();
    },
  };
}

/**
 * One scenario, with identical workload, initial state and seed throughout.
 *
 * The workload is a resting sell consumed by a stream of small buys, so every
 * decision produces exactly one trade: projection work per decision is
 * constant and comparable across scenarios.
 */
export async function runScenario(scenario: Scenario, commands: number): Promise<ProjectionResult> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `gbench-${scenario}-`));
  const { db, drop } = await freshDb(scenario.replace(/-/g, "_").slice(0, 20));
  const cpuBefore = process.cpuUsage();

  try {
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
      idempotencyCapacity: 400_000,
    });
    x.announceBoundaryTo(5);
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000_000) } });
    await x.submitAdmin({ command: { kind: "credit", userId: 2, asset: "BTC", amount: btc(100_000) } });
    await x.submit({
      command: { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(50_000) },
    });

    // ── the projector, where the scenario calls for one ──
    const projectionBatchSizes: number[] = [];
    const projectionTxnLatencies: number[] = [];
    let projectionDecisions = 0;
    let worker: ProjectionWorker | null = null;
    let workerRun: Promise<unknown> | null = null;

    const startWorker = (): void => {
      worker = new ProjectionWorker(db, directory, MARKET, {
        pollMs: 2, maxDecisionsPerBatch: 200,
        onBatch: (report) => {
          projectionBatchSizes.push(report.decisions);
          projectionTxnLatencies.push(report.durationMs * 1_000);
          projectionDecisions += report.decisions;
        },
      });
      workerRun = worker.run();
    };

    if (scenario === "writer-plus-projector" || scenario === "writer-plus-projector-and-reads") {
      startWorker();
    }
    if (scenario === "writer-during-catchup") {
      // Build a backlog first, then start the projector so it is catching up
      // while the measured workload runs.
      for (let i = 0; i < Math.min(2_000, commands); i++) {
        await x.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.0001) } });
      }
      startWorker();
    }

    // ── concurrent read queries, where the scenario calls for them ──
    const readLatencies: number[] = [];
    let reading = false;
    let readLoop: Promise<void> | null = null;
    if (scenario === "writer-plus-projector-and-reads") {
      const queries = new ReadModelQueries(db);
      reading = true;
      readLoop = (async (): Promise<void> => {
        while (reading) {
          const at = hrtime.bigint();
          try {
            await queries.depth(20);
            await queries.recentTrades(50);
            readLatencies.push(Number(hrtime.bigint() - at) / 1_000);
          } catch { /* the database may be busy; not a writer fault */ }
          await new Promise<void>((r) => { setTimeout(r, 5); });
        }
      })();
    }

    // ── the measured workload ──
    const latencies: number[] = [];
    const started = hrtime.bigint();
    const inFlight: Promise<void>[] = [];
    for (let i = 0; i < commands; i++) {
      const at = hrtime.bigint();
      inFlight.push(x.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.0001) },
      }).then((outcome) => {
        if (outcome.status !== "accepted") throw new Error(`unexpected ${outcome.status}`);
        latencies.push(Number(hrtime.bigint() - at) / 1_000);
      }));
      if (inFlight.length >= 256) await Promise.all(inFlight.splice(0));
    }
    await Promise.all(inFlight);
    const elapsedSeconds = Number(hrtime.bigint() - started) / 1e9;

    const marks = x.watermarks();
    const stats = x.batchStats();
    const walBytes = fs.statSync(path.join(directory, "wal.log")).size;

    // ── catch-up, measured after the workload ──
    let catchUpMs: number | null = null;
    let lagAtEnd: number | null = null;
    if (worker !== null) {
      const cursor = await readCursor(db);
      lagAtEnd = Math.max(0, x.publishedBoundary().decisionSeq - (cursor?.decisionSeq ?? 0));
      const catchStarted = Date.now();
      (worker as ProjectionWorker).stop();
      await workerRun;
      const finisher = new ProjectionWorker(db, directory, MARKET, {
        pollMs: 1, stopWhenIdle: true, maxDecisionsPerBatch: 200,
        onBatch: (report) => {
          projectionBatchSizes.push(report.decisions);
          projectionTxnLatencies.push(report.durationMs * 1_000);
          projectionDecisions += report.decisions;
        },
      });
      await finisher.run();
      catchUpMs = Date.now() - catchStarted;
    }
    reading = false;
    if (readLoop !== null) await readLoop;

    await x.shutdown();

    const lat = summarise(latencies.map((us) => us * 1_000), "individual operations");
    const readLat = readLatencies.length === 0
      ? null : summarise(readLatencies.map((us) => us * 1_000), "individual operations");
    const projLat = projectionTxnLatencies.length === 0
      ? null : summarise(projectionTxnLatencies.map((us) => us * 1_000), "individual operations");
    const cpu = process.cpuUsage(cpuBefore);

    return Object.freeze({
      scenario,
      commands,
      acceptedPerSecond: commands / elapsedSeconds,
      durableDecisionsPerSecond: marks.durableSeq / elapsedSeconds,
      latencyP50Us: lat.p50Ns / 1_000,
      latencyP95Us: lat.p95Ns / 1_000,
      latencyP99Us: lat.p99Ns / 1_000,
      meanBatchSize: stats.decisionsSynchronised / Math.max(1, stats.flushes),
      maxBatchSize: Math.max(0, ...Object.keys(stats.sizeHistogram).map(Number)),
      projectionDecisionsPerSecond: worker === null ? null : projectionDecisions / elapsedSeconds,
      projectionBatches: worker === null ? null : projectionBatchSizes.length,
      meanProjectionBatch: projectionBatchSizes.length === 0
        ? null
        : projectionBatchSizes.reduce((a, b) => a + b, 0) / projectionBatchSizes.length,
      projectionTxnLatencyP50Us: projLat === null ? null : projLat.p50Ns / 1_000,
      projectionTxnLatencyP99Us: projLat === null ? null : projLat.p99Ns / 1_000,
      lagAtEndDecisions: lagAtEnd,
      catchUpMs,
      walBytesPerSecond: walBytes / elapsedSeconds,
      readQueryP50Us: readLat === null ? null : readLat.p50Ns / 1_000,
      readQueries: readLatencies.length,
      peakRssMiB: peakRssMiB(),
      cpuSeconds: (cpu.user + cpu.system) / 1e6,
    });
  } finally {
    await drop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Query plans for representative populated fixtures. */
export async function explainPlans(db: Database): Promise<Record<string, string>> {
  const plans: Record<string, string> = {};
  const queries: Array<[string, string, unknown[]]> = [
    ["depth-asks",
      `EXPLAIN (ANALYZE, BUFFERS) SELECT price, sum(open_qty), count(*) FROM readmodel.orders
        WHERE side = 'sell' AND open_qty > 0 GROUP BY price ORDER BY price ASC LIMIT 20`, []],
    ["recent-trades",
      `EXPLAIN (ANALYZE, BUFFERS) SELECT trade_id, price, quantity FROM readmodel.trades
        ORDER BY trade_id DESC LIMIT 50`, []],
    ["user-open-orders",
      `EXPLAIN (ANALYZE, BUFFERS) SELECT order_id FROM readmodel.orders
        WHERE user_id = $1 AND open_qty > 0 ORDER BY order_id DESC LIMIT 50`, ["1"]],
    ["user-trade-history",
      `EXPLAIN (ANALYZE, BUFFERS) SELECT trade_id FROM readmodel.trades
        WHERE buyer_user_id = $1 OR seller_user_id = $1 ORDER BY trade_id DESC LIMIT 50`, ["1"]],
  ];
  for (const [name, sql, params] of queries) {
    const result = await db.query(sql, params as string[]);
    plans[name] = result.rows.map((r) => String((r as Record<string, unknown>)["QUERY PLAN"])).join("\n");
  }
  return plans;
}

export { installExactTypeParsers, freshDb, MARKET, MARKET_INPUT, usdt, btc };
