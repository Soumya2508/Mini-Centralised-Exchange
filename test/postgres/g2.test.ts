/**
 * Stage G2: the independent worker, durable-prefix consumption, resume
 * and rebuild.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket, type Market } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { migrateReadModel, setReadModelMarket } from "../../src/readmodel/migrate.js";
import { ProjectionWorker, projectionStatus } from "../../src/readmodel/worker.js";
import { rebuildReadModel } from "../../src/readmodel/rebuild.js";
import { readCursor } from "../../src/readmodel/cursor.js";
import { readBoundary, boundaryPath, BoundaryPublisher } from "../../src/readmodel/boundary.js";
import { genesisDigest } from "../../src/wal/scanner.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, type Harness } from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping Stage G2: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const walDir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `g2-${n}-`));
const place = (u: number, s: string, p: string, q: string): { command: unknown } => ({
  command: { kind: "place", userId: u, side: s, price: p, quantity: q },
});
const credit = (u: number, a: string, amt: string): { command: unknown } => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt },
});

const harnesses: Harness[] = [];
const dirs: string[] = [];

async function freshRig(label: string): Promise<{ harness: Harness; directory: string }> {
  const harness = await freshDatabase(label, { market: false });
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, MARKET);
  harnesses.push(harness);
  const directory = walDir(label);
  dirs.push(directory);
  return { harness, directory };
}

/** A populated exchange that announces its boundary. */
async function populate(directory: string, orders: number): Promise<DurableExchange> {
  const x = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", queueCapacity: 8192,
  });
  x.announceBoundaryTo(0);
  await x.submitAdmin(credit(1, "USDT", usdt(10_000_000)));
  await x.submitAdmin(credit(2, "BTC", btc(1_000)));
  await x.submit(place(2, "sell", usdt(100), btc(500)));
  for (let i = 0; i < orders; i++) {
    await x.submit(place(1, "buy", usdt(100), btc(0.01)));
  }
  return x;
}

async function tradeCount(harness: Harness): Promise<number> {
  const q = await harness.db.query("SELECT count(*)::bigint AS n FROM readmodel.trades");
  return Number((q.rows[0] as Record<string, unknown>)["n"]);
}

describe("Stage G2: independent worker, resume and rebuild", () => {
  after(async () => {
    for (const h of harnesses) await h.drop();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  test("G2.1 the writer announces a coherent boundary and the worker consumes it", pgOpt(), async () => {
    const { harness, directory } = await freshRig("announce");
    const x = await populate(directory, 20);
    const boundary = readBoundary(directory, genesisDigest(directory));
    assert.notEqual(boundary, null, "the writer published a boundary");
    assert.equal(boundary?.decisionSeq, x.publishedBoundary().decisionSeq,
      "and it matches the writer's own view");
    assert.equal(boundary?.walOffset, x.publishedBoundary().walOffset);

    const worker = new ProjectionWorker(harness.db, directory, MARKET, {
      pollMs: 1, stopWhenIdle: true, maxDecisionsPerBatch: 8,
    });
    const stats = await worker.run();
    assert.ok(stats.batches > 1, "bounded batches, so more than one");
    const cursor = await readCursor(harness.db);
    assert.equal(cursor?.decisionSeq, boundary?.decisionSeq, "the projection caught up");
    assert.equal(await tradeCount(harness), 20, "every trade projected");
    console.log(`#       G2.1 ${stats.batches} batches, ${stats.decisions} decisions, `
      + `${stats.trades} trades, ${x.boundaryWrites} boundary writes`);
    await x.shutdown();
  });

  test("G2.2 the worker never consumes past the announced boundary", pgOpt(), async () => {
    const { harness, directory } = await freshRig("notpast");
    const x = await populate(directory, 10);
    const full = x.publishedBoundary();

    // Freeze the announced boundary part-way through, then add more decisions.
    // The extra frames are on disk, complete and fsynced - and still must not
    // be consumed, because they were not announced.
    const frozen = { decisionSeq: full.decisionSeq, walOffset: full.walOffset };
    for (let i = 0; i < 10; i++) await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    const publisher = new BoundaryPublisher(directory, genesisDigest(directory), 0);
    publisher.publish(frozen, true);

    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await worker.run();
    const cursor = await readCursor(harness.db);
    assert.equal(cursor?.decisionSeq, frozen.decisionSeq,
      "the projection stops at the announced boundary, not at the end of the file");
    assert.ok(x.publishedBoundary().decisionSeq > frozen.decisionSeq,
      "even though the writer had published more");
    assert.equal(await tradeCount(harness), 10, "only the authorised trades are projected");
    console.log(`#       G2.2 announced ${frozen.decisionSeq}, writer at `
      + `${x.publishedBoundary().decisionSeq}, projected ${String(cursor?.decisionSeq)}`);
    await x.shutdown();
  });

  test("G2.3 with no announcement there is nothing authorised to read", pgOpt(), async () => {
    const { harness, directory } = await freshRig("silent");
    // An exchange that never announces: the log fills, but nothing is
    // authorised. File length is NOT a durability signal.
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.submit(place(1, "buy", usdt(100), btc(1)));
    assert.ok(fs.statSync(path.join(directory, "wal.log")).size > 0, "the log has content");
    assert.equal(readBoundary(directory, genesisDigest(directory)), null, "but nothing is announced");

    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    const stats = await worker.run();
    assert.equal(stats.decisions, 0, "the worker consumed nothing");
    assert.ok(stats.idleWaits > 0, "and reported itself idle rather than guessing");
    await x.shutdown();
  });

  test("G2.4 a missed announcement costs time, not work", pgOpt(), async () => {
    const { harness, directory } = await freshRig("missed");
    const x = await populate(directory, 15);
    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await worker.run();
    const half = await readCursor(harness.db);

    // Cut the notification channel, then add work: the worker idles. The
    // writer must actually STOP announcing - deleting the file alone proves
    // nothing, because the next submission recreates it.
    x.stopAnnouncing();
    fs.unlinkSync(boundaryPath(directory));
    for (let i = 0; i < 5; i++) await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    assert.equal(readBoundary(directory, genesisDigest(directory)), null,
      "the channel is genuinely silent");
    const blind = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    const blindStats = await blind.run();
    assert.equal(blindStats.decisions, 0, "with no announcement it consumes nothing");
    assert.equal((await readCursor(harness.db))?.decisionSeq, half?.decisionSeq, "and loses nothing");

    // Restore announcements: the cursor - not any remembered notification -
    // determines where it resumes, so the gap is picked up in full.
    x.announceBoundaryTo(0);
    await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    const resumed = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await resumed.run();
    const finalCursor = await readCursor(harness.db);
    assert.equal(finalCursor?.decisionSeq, x.publishedBoundary().decisionSeq,
      "every decision the announcement was missing for is projected");
    assert.equal(await tradeCount(harness), 21, "all 21 trades are present");
    console.log(`#       G2.4 resumed from ${String(half?.decisionSeq)} to ${String(finalCursor?.decisionSeq)}, no work lost`);
    await x.shutdown();
  });

  test("G2.5 the worker resumes from the persistent cursor after a restart", pgOpt(), async () => {
    const { harness, directory } = await freshRig("resume");
    const x = await populate(directory, 30);

    const first = new ProjectionWorker(harness.db, directory, MARKET, {
      pollMs: 1, maxDecisionsPerBatch: 5,
      onBatch: (report) => { if (report.toDecisionSeq >= 10) first.stop(); },
    });
    await first.run();
    const partial = await readCursor(harness.db);
    assert.ok((partial?.decisionSeq ?? 0) >= 10, "the first worker made partial progress");
    assert.ok((partial?.decisionSeq ?? 0) < x.publishedBoundary().decisionSeq, "but did not finish");
    const partialTrades = await tradeCount(harness);

    // A brand-new worker object, as a restarted process would be.
    const second = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await second.run();
    const final = await readCursor(harness.db);
    assert.equal(final?.decisionSeq, x.publishedBoundary().decisionSeq, "the second worker finished the job");
    assert.equal(await tradeCount(harness), 30, "with no duplicated or missing trades");
    assert.ok(partialTrades < 30);
    console.log(`#       G2.5 stopped at ${String(partial?.decisionSeq)}, resumed to ${String(final?.decisionSeq)}`);
    await x.shutdown();
  });

  test("G2.6 the exchange keeps trading while the projector is absent", pgOpt(), async () => {
    const { harness, directory } = await freshRig("absent");
    const x = await populate(directory, 10);
    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await worker.run();

    // No projector at all for a long stretch of trading.
    for (let i = 0; i < 200; i++) await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    assert.deepEqual(x.checkInvariants(), [], "the exchange is unaffected by the projector's absence");
    const status = await projectionStatus(harness.db, directory);
    assert.ok((status.lagDecisions ?? 0) >= 200, `lag should have grown, saw ${String(status.lagDecisions)}`);

    // And it catches up completely.
    const catchUp = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    const started = Date.now();
    await catchUp.run();
    const elapsed = Date.now() - started;
    const final = await projectionStatus(harness.db, directory);
    assert.equal(final.lagDecisions, 0, "lag returns to zero");
    assert.equal(await tradeCount(harness), 210, "and every trade is present");
    console.log(`#       G2.6 lag ${String(status.lagDecisions)} decisions, caught up in ${elapsed} ms`);
    await x.shutdown();
  });

  test("G2.7 a rebuild reconstructs the whole history from the WAL", pgOpt(), async () => {
    const { harness, directory } = await freshRig("rebuild");
    const x = await populate(directory, 25);
    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await worker.run();
    const before = await harness.db.query(
      "SELECT trade_id, price, quantity, quote_amount FROM readmodel.trades ORDER BY trade_id");
    const beforeOrders = await harness.db.query(
      "SELECT order_id, status, open_qty FROM readmodel.orders ORDER BY order_id");
    assert.ok((before.rowCount ?? 0) > 0);
    await x.shutdown();

    const report = await rebuildReadModel(harness.db, directory, MARKET, { maxDecisionsPerBatch: 10 });
    assert.ok(report.decisions > 0, "the rebuild replayed decisions");
    const after = await harness.db.query(
      "SELECT trade_id, price, quantity, quote_amount FROM readmodel.trades ORDER BY trade_id");
    const afterOrders = await harness.db.query(
      "SELECT order_id, status, open_qty FROM readmodel.orders ORDER BY order_id");
    assert.equal(JSON.stringify(after.rows), JSON.stringify(before.rows),
      "the rebuilt trade history is identical");
    assert.equal(JSON.stringify(afterOrders.rows), JSON.stringify(beforeOrders.rows),
      "and so is every order");
    console.log(`#       G2.7 rebuilt ${report.decisions} decisions, ${report.trades} trades in ${report.durationMs} ms`);
  });

  test("G2.8 a rebuild destroys only the read model", pgOpt(), async () => {
    const { harness, directory } = await freshRig("scoped");
    const x = await populate(directory, 5);
    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await worker.run();
    await x.shutdown();

    // Put a row in a Stage B table; the rebuild must not touch it.
    await harness.db.query(
      `INSERT INTO account (user_id) VALUES (4242) ON CONFLICT DO NOTHING`);
    const before = await harness.db.query("SELECT count(*)::bigint AS n FROM account");
    await rebuildReadModel(harness.db, directory, MARKET);
    const after = await harness.db.query("SELECT count(*)::bigint AS n FROM account");
    assert.equal(
      String((after.rows[0] as Record<string, unknown>)["n"]),
      String((before.rows[0] as Record<string, unknown>)["n"]),
      "Stage B's tables survive a read-model rebuild",
    );
  });

  test("G2.9 the worker process runs standalone and exits cleanly", pgOpt(), async () => {
    const { harness, directory } = await freshRig("standalone");
    const x = await populate(directory, 12);
    await x.shutdown();

    const result = spawnSync(process.execPath, [
      path.resolve("build/src/readmodel/main.js"), "--wal", directory, "--once",
    ], {
      encoding: "utf8", timeout: 120_000,
      env: {
        ...process.env,
        PGHOST: process.env["PGHOST"] ?? "/tmp/pgrun",
        PGPORT: process.env["PGPORT"] ?? "5433",
        PGDATABASE: harness.databaseName,
        PGUSER: process.env["PGUSER"] ?? "postgres",
      },
    });
    assert.equal(result.status, 0, `the worker exited non-zero: ${(result.stderr ?? "").slice(0, 400)}`);
    const cursor = await readCursor(harness.db);
    assert.ok((cursor?.decisionSeq ?? 0) > 0, "a separate process projected the history");
    assert.equal(await tradeCount(harness), 12, "every trade projected by the child");
    console.log(`#       G2.9 standalone worker projected to decision ${String(cursor?.decisionSeq)}`);
  });

  test("G2.10 the worker holds no engine and writes nothing to the log", pgOpt(), async () => {
    const { harness, directory } = await freshRig("readonly");
    const x = await populate(directory, 10);
    const logFile = path.join(directory, "wal.log");
    const before = fs.readFileSync(logFile);
    await x.shutdown();

    const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
    await worker.run();
    assert.ok(fs.readFileSync(logFile).equals(before), "the log is byte-identical after projection");

    // And the writer's ownership lock is free, proving the projector never
    // took it: a second exchange can open the directory.
    const reopened = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    assert.deepEqual(reopened.checkInvariants(), []);
    await reopened.shutdown();
  });
});
