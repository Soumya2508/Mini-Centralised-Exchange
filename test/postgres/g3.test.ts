/**
 * Stage G3: query interface, process-failure verification and outage
 * behaviour.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket, type Market } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { Database } from "../../src/postgres/db.js";
import { migrateReadModel, setReadModelMarket } from "../../src/readmodel/migrate.js";
import { ProjectionWorker } from "../../src/readmodel/worker.js";
import { ReadModelQueries } from "../../src/readmodel/queries.js";
import { readCursor } from "../../src/readmodel/cursor.js";
import type { ProjectionCrashPoint } from "../../src/readmodel/crashpoints.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, type Harness } from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping Stage G3: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const walDir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `g3-${n}-`));
const place = (u: number, s: string, p: string, q: string): { command: unknown } => ({
  command: { kind: "place", userId: u, side: s, price: p, quantity: q },
});
const credit = (u: number, a: string, amt: string): { command: unknown } => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt },
});
const CHILD = path.resolve("build/test/readmodel/projector-child.js");

const harnesses: Harness[] = [];
const dirs: string[] = [];

async function rig(label: string): Promise<{ harness: Harness; directory: string; exchange: DurableExchange }> {
  const harness = await freshDatabase(label, { market: false });
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, MARKET);
  harnesses.push(harness);
  const directory = walDir(label);
  dirs.push(directory);
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", queueCapacity: 8192,
  });
  exchange.announceBoundaryTo(0);
  return { harness, directory, exchange };
}

async function drain(harness: Harness, directory: string): Promise<void> {
  const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
  await worker.run();
}

function runChild(directory: string, point: ProjectionCrashPoint | "none", database: string): {
  signal: NodeJS.Signals | null; status: number | null; lines: Record<string, unknown>[];
} {
  const r = spawnSync(process.execPath, [CHILD, directory, point, database], {
    encoding: "utf8", timeout: 120_000,
    env: {
      ...process.env,
      PGHOST: process.env["PGHOST"] ?? "/tmp/pgrun",
      PGPORT: process.env["PGPORT"] ?? "5433",
      PGUSER: process.env["PGUSER"] ?? "postgres",
    },
  });
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim().startsWith("{"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { signal: r.signal, status: r.status, lines };
}

describe("Stage G3: queries, process failure and outage", () => {
  after(async () => {
    for (const h of harnesses) await h.drop();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  test("G3.1 every answer carries the sequence it is as of", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("asof");
    await exchange.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(100)));
    await exchange.submit(place(2, "sell", usdt(100), btc(10)));
    await exchange.submit(place(1, "buy", usdt(100), btc(1)));
    await drain(harness, directory);

    const q = new ReadModelQueries(harness.db);
    const balances = await q.balances(1);
    const open = await q.openOrders(2);
    const trades = await q.recentTrades(10);
    const depth = await q.depth(10);
    const status = await q.status();

    const cursor = await readCursor(harness.db);
    for (const [name, answer] of [
      ["balances", balances], ["openOrders", open], ["recentTrades", trades],
      ["depth", depth], ["status", status],
    ] as const) {
      assert.equal(answer.asOfDecisionSeq, cursor?.decisionSeq,
        `${name} must report the sequence it represents`);
    }
    assert.equal(balances.balances.length, 2, "both assets for user 1");
    assert.equal(trades.trades.length, 1);
    assert.equal(depth.asks.length, 1, "the remaining sell rests");
    const counts = await q.expensiveCounts();
    console.log(`#       G3.1 all answers as of decision ${String(cursor?.decisionSeq)}, `
      + `${counts.trades} trades, ${counts.orders} orders, status read without counting`);
    await exchange.shutdown();
  });

  test("G3.2 a stale projection is stale, not wrong", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("stale");
    await exchange.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(100)));
    await exchange.submit(place(2, "sell", usdt(100), btc(50)));
    await drain(harness, directory);
    const q = new ReadModelQueries(harness.db);
    const early = await q.status();

    // Trade on without projecting: the read model is now behind.
    for (let i = 0; i < 20; i++) await exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
    const stale = await q.recentTrades(50);
    assert.equal(stale.asOfDecisionSeq, early.asOfDecisionSeq,
      "the projection has not moved, and says so");
    assert.ok(exchange.publishedBoundary().decisionSeq > stale.asOfDecisionSeq,
      "while the writer has");

    // What it reports is CORRECT for that sequence, just not current. Catching
    // up makes it agree with the writer - which is the test that matters, not
    // comparing a stale projection against a later writer state.
    await drain(harness, directory);
    const current = await q.recentTrades(50);
    assert.equal(current.asOfDecisionSeq, exchange.publishedBoundary().decisionSeq);
    assert.equal(current.trades.length, 20, "and now holds every trade");
    console.log(`#       G3.2 stale at ${stale.asOfDecisionSeq}, writer at `
      + `${exchange.publishedBoundary().decisionSeq}, caught up to ${current.asOfDecisionSeq}`);
    await exchange.shutdown();
  });

  test("G3.3 several answers under one sequence come from one snapshot", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("coherent");
    await exchange.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(100)));
    await exchange.submit(place(2, "sell", usdt(100), btc(50)));
    await exchange.submit(place(1, "buy", usdt(100), btc(1)));
    await drain(harness, directory);

    const q = new ReadModelQueries(harness.db);
    // While this coherent read runs, a projector commits more work. The
    // snapshot must not see it part-way through.
    const combined = q.together(async (reader) => {
      const balances = await reader.balances(1);
      for (let i = 0; i < 5; i++) await exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
      await drain(harness, directory);
      const trades = await reader.recentTrades(50);
      return { balances, trades };
    });
    const answer = await combined;
    assert.equal(answer.result.trades.length, 1,
      "the second read sees the same snapshot as the first, not the newly projected trades");

    const after = await q.recentTrades(50);
    assert.ok(after.trades.length > answer.result.trades.length,
      "a later read does see them");
    assert.ok(after.asOfDecisionSeq > answer.asOfDecisionSeq);
    console.log(`#       G3.3 coherent read held at ${answer.asOfDecisionSeq} while the projector `
      + `advanced to ${after.asOfDecisionSeq}`);
    await exchange.shutdown();
  });

  test("G3.4 pagination is bounded and complete", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("paging");
    await exchange.submitAdmin(credit(1, "USDT", usdt(10_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(1_000)));
    await exchange.submit(place(2, "sell", usdt(100), btc(500)));
    for (let i = 0; i < 25; i++) await exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
    await drain(harness, directory);

    const q = new ReadModelQueries(harness.db);
    const seen: number[] = [];
    let before: number | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await q.tradeHistory({ limit: 7, ...(before === undefined ? {} : { before }) });
      for (const t of result.trades) seen.push(t.tradeId);
      if (result.nextBefore === null) break;
      before = result.nextBefore;
    }
    assert.equal(seen.length, 25, "every trade is reachable by paging");
    assert.equal(new Set(seen).size, 25, "with no duplicates");
    assert.deepEqual([...seen].sort((a, b) => b - a), seen, "newest first throughout");

    // The page size is clamped rather than trusted.
    const huge = await q.recentTrades(100_000);
    assert.ok(huge.trades.length <= 500, "an unbounded request is clamped");
    console.log(`#       G3.4 ${seen.length} trades paged in 7s, oversized page clamped to ${huge.trades.length}`);
    await exchange.shutdown();
  });

  test("G3.5 depth aggregates resting orders correctly", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("depth");
    await exchange.submitAdmin(credit(1, "USDT", usdt(10_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(1_000)));
    // Two price levels per side, several orders each.
    await exchange.submit(place(2, "sell", usdt(110), btc(1)));
    await exchange.submit(place(2, "sell", usdt(110), btc(2)));
    await exchange.submit(place(2, "sell", usdt(120), btc(3)));
    await exchange.submit(place(1, "buy", usdt(90), btc(1)));
    await exchange.submit(place(1, "buy", usdt(90), btc(4)));
    await exchange.submit(place(1, "buy", usdt(80), btc(2)));
    await drain(harness, directory);

    const q = new ReadModelQueries(harness.db);
    const depth = await q.depth(10);
    assert.equal(depth.bids.length, 2, "two bid levels");
    assert.equal(depth.asks.length, 2, "two ask levels");
    assert.equal(depth.bids[0]?.price, usdt(90), "bids descend: best bid first");
    assert.equal(depth.bids[0]?.quantity, btc(5), "aggregated across orders at that price");
    assert.equal(depth.bids[0]?.orders, 2);
    assert.equal(depth.asks[0]?.price, usdt(110), "asks ascend: best ask first");
    assert.equal(depth.asks[0]?.quantity, btc(3));
    // And it agrees with the writer's own best prices.
    assert.equal(depth.bids[0]?.price, exchange.bestBid()?.toString());
    assert.equal(depth.asks[0]?.price, exchange.bestAsk()?.toString());
    console.log(`#       G3.5 bids ${JSON.stringify(depth.bids)} asks ${JSON.stringify(depth.asks)}`);
    await exchange.shutdown();
  });

  test("G3.6 killing the projector at any boundary neither loses nor duplicates", pgOpt(), async () => {
    const points: ProjectionCrashPoint[] = [
      "afterRead", "afterApplyBeforeCursor", "beforeCommit", "afterCommit",
    ];
    for (const point of points) {
      const { harness, directory, exchange } = await rig(`crash-${point.toLowerCase()}`);
      await exchange.submitAdmin(credit(1, "USDT", usdt(10_000_000)));
      await exchange.submitAdmin(credit(2, "BTC", btc(1_000)));
      await exchange.submit(place(2, "sell", usdt(100), btc(500)));
      for (let i = 0; i < 12; i++) await exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
      const boundary = exchange.publishedBoundary();
      await exchange.shutdown();

      const crashed = runChild(directory, point, harness.databaseName);
      assert.equal(crashed.signal, "SIGKILL", `${point}: the child must be killed`);
      const partial = await readCursor(harness.db);

      // Restart and finish.
      const restarted = runChild(directory, "none", harness.databaseName);
      assert.equal(restarted.status, 0, `${point}: the restarted worker must finish`);
      const final = await readCursor(harness.db);
      assert.equal(final?.decisionSeq, boundary.decisionSeq, `${point}: caught up`);

      const trades = await harness.db.query(
        "SELECT count(*)::bigint AS n, count(DISTINCT trade_id)::bigint AS d FROM readmodel.trades");
      const row = trades.rows[0] as Record<string, unknown>;
      assert.equal(Number(row["n"]), 12, `${point}: every trade present exactly once`);
      assert.equal(Number(row["d"]), 12, `${point}: and none duplicated`);
      console.log(`#       G3.6 ${point}: died at decision ${String(partial?.decisionSeq)}, `
        + `restarted to ${String(final?.decisionSeq)}, 12 trades exactly once`);
    }
  });

  test("G3.7 the exchange keeps trading while PostgreSQL is unreachable", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("outage");
    await exchange.submitAdmin(credit(1, "USDT", usdt(10_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(1_000)));
    await exchange.submit(place(2, "sell", usdt(100), btc(500)));
    await drain(harness, directory);

    // The outage must begin AFTER the worker has started, or the failure comes
    // from start() and the retry path is never exercised at all - which is
    // what a first version of this test did, reporting zero handled errors.
    const own = new Database({
      host: process.env["PGHOST"] ?? "/tmp/pgrun",
      port: Number(process.env["PGPORT"] ?? 5433),
      database: harness.databaseName, user: process.env["PGUSER"] ?? "postgres",
      max: 2,
    });
    const errors: unknown[] = [];
    let batchesBeforeOutage = 0;
    const worker = new ProjectionWorker(own, directory, MARKET, {
      pollMs: 1, maxBackoffMs: 20, maxConsecutiveErrors: 3,
      maxDecisionsPerBatch: 2,
      onBatch: () => {
        batchesBeforeOutage += 1;
        // Pull the database out from under the worker mid-run.
        if (batchesBeforeOutage === 1) void own.close();
      },
      onError: (error) => { errors.push(error); },
    });
    // Give it work so a batch runs before the outage.
    for (let i = 0; i < 6; i++) await exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
    await assert.rejects(() => worker.run(),
      "an unreachable database eventually gives up rather than hanging");
    assert.ok(errors.length > 0,
      `the retry path must actually run, saw ${errors.length} handled error(s)`);
    assert.ok(batchesBeforeOutage >= 1, "and a batch must have succeeded before the outage");

    // Meanwhile trading continued.
    for (let i = 0; i < 24; i++) await exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
    assert.deepEqual(exchange.checkInvariants(), [], "the exchange is unaffected by the outage");

    // And when the database comes back, the backlog is consumed in full.
    await drain(harness, directory);
    const cursor = await readCursor(harness.db);
    assert.equal(cursor?.decisionSeq, exchange.publishedBoundary().decisionSeq, "complete catch-up");
    const trades = await harness.db.query("SELECT count(*)::bigint AS n FROM readmodel.trades");
    assert.equal(Number((trades.rows[0] as Record<string, unknown>)["n"]), 30, "every trade arrived");
    console.log(`#       G3.7 ${batchesBeforeOutage} batch(es) then outage, ${errors.length} failure(s) handled, `
      + "30 trades projected after recovery");
    await exchange.shutdown();
  });

  test("G3.8 a projection never enters the acknowledgement path", pgOpt(), async () => {
    const { harness, directory, exchange } = await rig("nopath");
    await exchange.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await exchange.submitAdmin(credit(2, "BTC", btc(100)));
    await exchange.submit(place(2, "sell", usdt(100), btc(50)));
    await drain(harness, directory);

    // Close the database entirely. If anything in the trading path touched
    // PostgreSQL, submissions would now fail.
    await harness.db.close();
    const outcomes = [];
    for (let i = 0; i < 10; i++) outcomes.push(await exchange.submit(place(1, "buy", usdt(100), btc(0.01))));
    assert.ok(outcomes.every((o) => o.status === "accepted"),
      "every submission succeeded with the read model's database closed");
    assert.deepEqual(exchange.checkInvariants(), []);
    console.log("#       G3.8 10 decisions acknowledged with the projection database closed");
    await exchange.shutdown();
  });
});
