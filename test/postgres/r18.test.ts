/**
 * Review 18 corrections, as permanent regressions.
 *
 * Each of these asserted the DEFECTIVE behaviour first; see the commit that
 * introduced them.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket, type Market } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import {
  migrateReadModel, setReadModelMarket, ensureReadModelMarket, readReadModelMarket,
  MarketMismatchError,
} from "../../src/readmodel/migrate.js";
import { ProjectionWorker } from "../../src/readmodel/worker.js";
import { Projector } from "../../src/readmodel/Projector.js";
import { ProjectionError, readCursor } from "../../src/readmodel/cursor.js";
import { readBoundary } from "../../src/readmodel/boundary.js";
import { genesisDigest } from "../../src/wal/scanner.js";
import { rebuildReadModel } from "../../src/readmodel/rebuild.js";
import { acquireProjectorLease, maintenanceLockHolders } from "../../src/readmodel/maintenance.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, type Harness } from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping Review 18 regressions: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const walDir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `r18-${n}-`));
const place = (u: number, s: string, p: string, q: string): { command: unknown } => ({
  command: { kind: "place", userId: u, side: s, price: p, quantity: q },
});
const credit = (u: number, a: string, amt: string): { command: unknown } => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt },
});

const harnesses: Harness[] = [];
const dirs: string[] = [];

async function rig(label: string): Promise<{ harness: Harness; directory: string }> {
  const harness = await freshDatabase(label, { market: false });
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, MARKET);
  harnesses.push(harness);
  const directory = walDir(label);
  dirs.push(directory);
  return { harness, directory };
}

async function drain(harness: Harness, directory: string): Promise<void> {
  const worker = new ProjectionWorker(harness.db, directory, MARKET, { pollMs: 1, stopWhenIdle: true });
  await worker.run();
}

describe("Review 18: boundary publication", () => {
  after(async () => {
    for (const h of harnesses) await h.drop();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  test("R18.1 a throttled boundary is eventually announced when trading goes idle", pgOpt(), async () => {
    const { harness, directory } = await rig("trailing");
    // A 150 ms interval, so decisions land inside the throttle window and the
    // trailing publication is observable without waiting a minute.
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", queueCapacity: 4096,
    });
    x.announceBoundaryTo(150);
    await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await x.submitAdmin(credit(2, "BTC", btc(100)));
    await x.submit(place(2, "sell", usdt(100), btc(50)));
    for (let i = 0; i < 5; i++) await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    const writerAt = x.publishedBoundary().decisionSeq;

    const throttled = readBoundary(directory, genesisDigest(directory));
    assert.ok((throttled?.decisionSeq ?? -1) < writerAt, "some announcements were throttled");
    assert.ok(x.boundaryTrailingPending, "and a trailing publication is pending");

    // Trading stops. The trailing timer must announce the LATEST boundary.
    await new Promise<void>((r) => { setTimeout(r, 600); });
    const trailing = readBoundary(directory, genesisDigest(directory));
    assert.equal(trailing?.decisionSeq, writerAt,
      "the final boundary is announced once trading goes quiet");

    await drain(harness, directory);
    const cursor = await readCursor(harness.db);
    assert.equal(cursor?.decisionSeq, writerAt, "so the projector reaches the writer exactly");
    console.log(`#       R18.1 throttled at ${String(throttled?.decisionSeq)}, trailing announced `
      + `${String(trailing?.decisionSeq)}, projector reached ${String(cursor?.decisionSeq)}`);
    await x.shutdown();
  });

  test("R18.2 a clean shutdown announces the final boundary", pgOpt(), async () => {
    const { harness, directory } = await rig("shutdown");
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", queueCapacity: 4096,
    });
    // A long interval: without shutdown publication nothing more would be
    // announced for a minute.
    x.announceBoundaryTo(60_000);
    await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await x.submitAdmin(credit(2, "BTC", btc(100)));
    await x.submit(place(2, "sell", usdt(100), btc(50)));
    for (let i = 0; i < 5; i++) await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    const writerAt = x.publishedBoundary().decisionSeq;
    assert.ok((readBoundary(directory, genesisDigest(directory))?.decisionSeq ?? -1) < writerAt);

    await x.shutdown();
    const final = readBoundary(directory, genesisDigest(directory));
    assert.equal(final?.decisionSeq, writerAt, "shutdown publishes the final authorised boundary");

    await drain(harness, directory);
    assert.equal((await readCursor(harness.db))?.decisionSeq, writerAt,
      "a projector started after shutdown reaches the writer's last decision");
    console.log(`#       R18.2 shutdown announced decision ${String(final?.decisionSeq)}`);
  });

  test("R18.3 a notification failure never changes a committed outcome", pgOpt(), async () => {
    const { harness, directory } = await rig("notifyfail");
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", queueCapacity: 4096,
    });
    x.announceBoundaryTo(10);
    await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));

    // Make the boundary path unwritable: a directory where the file belongs.
    const boundaryFile = path.join(directory, "boundary.json");
    fs.rmSync(boundaryFile, { force: true });
    fs.mkdirSync(boundaryFile);
    try {
      const outcomes = [];
      for (let i = 0; i < 5; i++) {
        outcomes.push(await x.submit(place(1, "buy", usdt(100 + i), btc(0.01))));
      }
      assert.ok(outcomes.every((o) => o.status === "accepted"),
        "every decision is accepted despite the notification failing");
      assert.deepEqual(x.checkInvariants(), []);
      console.log("#       R18.3 5 decisions accepted with an unwritable boundary path");
    } finally {
      fs.rmdirSync(boundaryFile);
    }

    // Once the path is writable again the retry announces the boundary.
    await new Promise<void>((r) => { setTimeout(r, 300); });
    await x.shutdown();
    const recovered = readBoundary(directory, genesisDigest(directory));
    assert.equal(recovered?.decisionSeq, x.publishedBoundary().decisionSeq,
      "and the notification recovers");
    await drain(harness, directory);
  });
});

describe("Review 18: market metadata", () => {
  test("R18.4 an incompatible market is refused without touching projected data", pgOpt(), async () => {
    const { harness, directory } = await rig("market");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.submit(place(1, "buy", usdt(100), btc(1)));
    await x.shutdown();
    await drain(harness, directory);
    const projectedBefore = await harness.db.query(
      "SELECT order_id, price FROM readmodel.orders ORDER BY order_id");
    assert.ok((projectedBefore.rowCount ?? 0) > 0);

    const incompatible = createMarket({
      base: "ETH", quote: "USDC", baseDecimals: 6, quoteDecimals: 6,
      tickSize: 10_000n, lotSize: 100n,
    });
    await assert.rejects(() => setReadModelMarket(harness.db, incompatible), MarketMismatchError,
      "an incompatible market is refused");

    const after = await readReadModelMarket(harness.db);
    assert.equal(after?.base, MARKET.base, "the stored market is unchanged");
    assert.equal(after?.baseDecimals, MARKET.baseDecimals);
    const projectedAfter = await harness.db.query(
      "SELECT order_id, price FROM readmodel.orders ORDER BY order_id");
    assert.equal(JSON.stringify(projectedAfter.rows), JSON.stringify(projectedBefore.rows),
      "and no projected row was touched");

    // The same market again is accepted, idempotently.
    await setReadModelMarket(harness.db, MARKET);
    console.log("#       R18.4 incompatible market refused, projected rows untouched");
  });

  test("R18.5 a market that disagrees with WAL genesis is refused", pgOpt(), async () => {
    const { harness, directory } = await rig("genesis-market");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.shutdown();

    // Agreeing with genesis is accepted.
    await ensureReadModelMarket(harness.db, directory, MARKET);

    const different = createMarket({
      base: "ETH", quote: "USDC", baseDecimals: 6, quoteDecimals: 6,
      tickSize: 10_000n, lotSize: 100n,
    });
    await assert.rejects(() => ensureReadModelMarket(harness.db, directory, different),
      /genesis record/, "the WAL is authoritative for which market a history belongs to");
    console.log("#       R18.5 a market disagreeing with genesis is refused");
  });

  test("R18.6 every incompatible field is detected", pgOpt(), async () => {
    const { harness } = await rig("fields");
    const variants: Array<[string, Record<string, unknown>]> = [
      ["base asset", { ...MARKET_INPUT, base: "ETH" }],
      ["quote asset", { ...MARKET_INPUT, quote: "USDC" }],
      ["base decimals", { ...MARKET_INPUT, baseDecimals: 6, lotSize: 100n }],
      ["quote decimals", { ...MARKET_INPUT, quoteDecimals: 8 }],
      ["tick size", { ...MARKET_INPUT, tickSize: 20_000n }],
      ["lot size", { ...MARKET_INPUT, lotSize: 20_000n }],
    ];
    for (const [label, input] of variants) {
      let market: Market;
      try {
        market = createMarket(input);
      } catch {
        continue;                      // not a valid market; nothing to check
      }
      await assert.rejects(() => setReadModelMarket(harness.db, market), MarketMismatchError,
        `a different ${label} must be refused`);
    }
    console.log(`#       R18.6 ${variants.length} incompatible field variants all refused`);
  });
});

describe("Review 18: the published-boundary contract", () => {
  test("R18.7 consumption never passes the authorised decision sequence", pgOpt(), async () => {
    const { harness, directory } = await rig("seqbound");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 5; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));
    const real = x.publishedBoundary();

    const projector = new Projector(harness.db, directory, MARKET);
    try {
      await projector.start();
      // An offset that covers more records than the sequence names.
      await assert.rejects(
        () => projector.projectOnce({ decisionSeq: real.decisionSeq - 2, walOffset: real.walOffset }),
        ProjectionError,
        "an inconsistent sequence/offset pair is refused",
      );
      const cursor = await readCursor(harness.db);
      assert.equal(cursor?.decisionSeq, 0, "and nothing was consumed");
      console.log("#       R18.7 inconsistent pair refused, cursor unmoved");
    } finally {
      await projector.close();
    }
    await x.shutdown();
  });

  test("R18.8 a stale boundary from a replaced history is refused", pgOpt(), async () => {
    const { harness, directory } = await rig("stale-dir");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 5; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));
    const far = readBoundary(directory, genesisDigest(directory));
    await x.shutdown();

    // Recreate the log: same market, same counters, so the genesis digest is
    // IDENTICAL and cannot distinguish the two histories.
    fs.rmSync(path.join(directory, "wal.log"));
    fs.rmSync(path.join(directory, "wal.lock"), { force: true });
    const y = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    await y.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await y.shutdown();
    assert.equal(genesisDigest(directory), far?.genesisDigest, "the digests match");

    const projector = new Projector(harness.db, directory, MARKET);
    try {
      await projector.start();
      await assert.rejects(
        () => projector.projectOnce({
          decisionSeq: far?.decisionSeq ?? 0, walOffset: far?.walOffset ?? 0,
        }),
        /replaced or truncated history|beyond the log/,
        "a boundary larger than the log is refused even with a matching digest",
      );
      console.log(`#       R18.8 stale boundary (decision ${String(far?.decisionSeq)}, offset `
        + `${String(far?.walOffset)}) refused against a ${fs.statSync(path.join(directory, "wal.log")).size}-byte log`);
    } finally {
      await projector.close();
    }
  });

  test("R18.9 a restart verifies cursor sequence, frame boundary and chain", pgOpt(), async () => {
    const { harness, directory } = await rig("restart-verify");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 5; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));
    await x.shutdown();
    await drain(harness, directory);
    const good = await readCursor(harness.db);

    // A cursor offset that is not a frame boundary.
    await harness.db.query(
      "UPDATE readmodel.projection_cursor SET wal_offset = wal_offset - 3 WHERE only_row = TRUE");
    const broken = new Projector(harness.db, directory, MARKET);
    try {
      // Refused either by the chain mismatch or because the offset does not
      // land on a frame boundary - both are correct, and which fires depends
      // on where the tampered offset lands.
      await assert.rejects(() => broken.start(),
        /different history|inside a record|frame boundary/,
        "an offset that is not a frame boundary is refused");
    } finally {
      await broken.close();
    }

    // Restored, it verifies.
    await harness.db.query(
      "UPDATE readmodel.projection_cursor SET wal_offset = $1 WHERE only_row = TRUE",
      [String(good?.walOffset)]);
    const fine = new Projector(harness.db, directory, MARKET);
    try {
      const cursor = await fine.start();
      assert.equal(cursor.decisionSeq, good?.decisionSeq);
      console.log("#       R18.9 a tampered cursor offset is refused, the correct one verifies");
    } finally {
      await fine.close();
    }
  });
});

describe("Review 18: maintenance exclusion", () => {
  test("R18.10 a rebuild is refused while a projector holds its lease", pgOpt(), async () => {
    const { harness, directory } = await rig("exclusion");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.submit(place(1, "buy", usdt(100), btc(1)));
    await x.shutdown();

    const projector = new Projector(harness.db, directory, MARKET);
    try {
      await projector.start();
      const held = await maintenanceLockHolders(harness.db);
      assert.equal(held.shared, 1, "the projector holds a shared lease");

      await assert.rejects(() => rebuildReadModel(harness.db, directory, MARKET),
        /holds the read-model maintenance lock|Stop the projector/,
        "a rebuild cannot drop the schema beneath an active projector");

      // The schema survived.
      const orders = await harness.db.query("SELECT count(*)::bigint AS n FROM readmodel.orders");
      assert.ok(Number((orders.rows[0] as Record<string, unknown>)["n"]) >= 0,
        "the read model is intact");
      console.log("#       R18.10 rebuild refused while a projector is live; schema intact");
    } finally {
      await projector.close();
    }

    // With the projector stopped, the rebuild proceeds - and its own internal
    // replay does not deadlock against its own exclusive lock.
    const report = await rebuildReadModel(harness.db, directory, MARKET);
    assert.ok(report.decisions > 0, "the rebuild replayed the history");
    const after = await maintenanceLockHolders(harness.db);
    assert.equal(after.exclusive, 0, "and released its lock");
    console.log(`#       R18.10 rebuild then succeeded: ${report.decisions} decisions, no self-deadlock`);
  });

  test("R18.11 a projector waits rather than writing into a dropped schema", pgOpt(), async () => {
    const { harness, directory } = await rig("lease-wait");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.shutdown();

    // Hold the exclusive lock, as a rebuild would.
    const { acquireRebuildLock } = await import("../../src/readmodel/maintenance.js");
    const release = await acquireRebuildLock(harness.db);
    let leaseFailed: unknown = null;
    try {
      // The projector must not proceed. It waits, bounded, then reports.
      await assert.rejects(
        async () => {
          try {
            const lease = await acquireProjectorLease(harness.db, 300);
            await lease.release();
          } catch (error) { leaseFailed = error; throw error; }
        },
        /maintenance lease|timeout/,
        "a projector blocked behind a rebuild reports rather than hanging",
      );
      assert.notEqual(leaseFailed, null);
      console.log("#       R18.11 projector lease bounded-waited and reported while a rebuild held the lock");
    } finally {
      await release();
    }

    // Once released, the lease is available.
    const lease = await acquireProjectorLease(harness.db, 2_000);
    assert.ok(lease.held);
    await lease.release();
  });

  test("R18.12 locks are released when a worker fails", pgOpt(), async () => {
    const { harness, directory } = await rig("lock-release");
    const x = DurableExchange.open(directory, MARKET_INPUT, { durability: "group-commit" });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.shutdown();

    // A worker pointed at a cursor that cannot verify: it must fail AND
    // release, or every later rebuild would be blocked by a dead worker.
    await drain(harness, directory);
    await harness.db.query(
      "UPDATE readmodel.projection_cursor SET history_chain = $1 WHERE only_row = TRUE",
      ["c".repeat(64)]);
    const worker = new ProjectionWorker(harness.db, directory, MARKET, {
      pollMs: 1, stopWhenIdle: true, maxConsecutiveErrors: 1,
    });
    await assert.rejects(() => worker.run(), /different history/);

    const held = await maintenanceLockHolders(harness.db);
    assert.equal(held.shared, 0, "the failed worker released its lease");
    assert.equal(held.exclusive, 0);
    console.log("#       R18.12 a failed worker left no lock behind");
  });
});

describe("Review 18: parameter bounds", () => {
  test("R18.13 a large multi-maker transaction projects in chunks", pgOpt(), async () => {
    const { harness, directory } = await rig("params");
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", queueCapacity: 65_536, idempotencyCapacity: 100_000,
    });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(100_000_000)));
    await x.submitAdmin(credit(2, "BTC", btc(1_000_000)));

    // 6,000 trades in one transaction is 72,000 bind parameters for the trades
    // insert alone - above PostgreSQL's 65,535 limit, and well within the
    // 8 MiB WAL record limit.
    const makers = 6_000;
    const resting: Promise<unknown>[] = [];
    for (let i = 0; i < makers; i++) {
      resting.push(x.submit(place(2, "sell", usdt(100), btc(0.0001))));
      if (resting.length >= 512) await Promise.all(resting.splice(0));
    }
    await Promise.all(resting);
    const sweep = await x.submit(place(1, "buy", usdt(100), btc(0.0001 * makers)));
    assert.equal(sweep.status, "accepted");
    const trades = sweep.status === "accepted" ? sweep.transaction.trades.length : 0;
    assert.ok(trades > 5_461, `the sweep must exceed the parameter limit, got ${trades}`);

    await drain(harness, directory);
    const projected = await harness.db.query(
      "SELECT count(*)::bigint AS n, count(DISTINCT trade_id)::bigint AS d FROM readmodel.trades");
    const row = projected.rows[0] as Record<string, unknown>;
    assert.equal(Number(row["n"]), trades, "every trade projected");
    assert.equal(Number(row["d"]), trades, "none duplicated");

    const cursor = await readCursor(harness.db);
    assert.equal(cursor?.decisionSeq, x.publishedBoundary().decisionSeq,
      "and the cursor reached the boundary");
    console.log(`#       R18.13 ${trades} trades (${trades * 12} parameters) projected in chunks, `
      + "one transaction, no duplicates");
    await x.shutdown();
  });

  test("R18.14 one oversized record is consumed atomically despite the byte limit", pgOpt(), async () => {
    const { harness, directory } = await rig("softlimit");
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", queueCapacity: 16_384, idempotencyCapacity: 50_000,
    });
    x.announceBoundaryTo(0);
    await x.submitAdmin(credit(1, "USDT", usdt(10_000_000)));
    await x.submitAdmin(credit(2, "BTC", btc(100_000)));
    const makers = 2_000;
    const resting: Promise<unknown>[] = [];
    for (let i = 0; i < makers; i++) {
      resting.push(x.submit(place(2, "sell", usdt(100), btc(0.0001))));
      if (resting.length >= 512) await Promise.all(resting.splice(0));
    }
    await Promise.all(resting);
    const sweep = await x.submit(place(1, "buy", usdt(100), btc(0.0001 * makers)));
    assert.equal(sweep.status, "accepted");
    await x.shutdown();

    // A byte limit far SMALLER than that one record. The limit is soft: a
    // single WAL record must be consumed whole, because splitting one
    // financial transaction across two committed cursors is not permitted.
    const worker = new ProjectionWorker(harness.db, directory, MARKET, {
      pollMs: 1, stopWhenIdle: true, maxBytesPerBatch: 2_048,
    });
    await worker.run();
    const trades = await harness.db.query("SELECT count(*)::bigint AS n FROM readmodel.trades");
    assert.equal(Number((trades.rows[0] as Record<string, unknown>)["n"]), makers,
      "the oversized record was projected whole");
    console.log(`#       R18.14 a ${makers}-trade record consumed whole under a 2 KiB soft byte limit`);
  });
});
