/**
 * Review 20 regressions: the local deployment contract.
 *
 * A read model belongs to exactly one write-ahead log. Attaching a database
 * projected from a different one produced a working-looking exchange serving
 * another history's orders as its own, which is the worst kind of failure
 * here: nothing errored, and the numbers were wrong.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { startApp } from "../../src/http/app.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { genesisDigest } from "../../src/wal/scanner.js";
import { LOCK_FILENAME } from "../../src/wal/lock.js";
import { ProjectionWorker } from "../../src/readmodel/worker.js";
import { migrateReadModel, setReadModelMarket } from "../../src/readmodel/migrate.js";
import { createMarket } from "../../src/domain/units.js";
import {
  postgresAvailable, freshDatabase, baseConfig, MARKET_INPUT, type Harness,
} from "./support.js";

const available = await postgresAvailable();
const harnesses: Harness[] = [];
const directories: string[] = [];

function scratch(label: string): string {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), `r20-${label}-`));
  directories.push(made);
  return made;
}

/** A log with `decisions` orders placed in it, then closed. */
async function buildLog(directory: string, decisions: number, priceBase: number): Promise<void> {
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", maxBatchSize: 16, queueCapacity: 256,
  });
  // Without this nothing is ever PUBLISHED, so a projector has no authorised
  // range to read and the cursor stays at decision 0 - which is correctly not
  // a mismatch, and is why these tests first passed startApp when they should
  // have been refused.
  exchange.announceBoundaryTo(5);
  try {
    await exchange.submitAdmin({
      command: { kind: "credit", userId: 1, asset: "USDT", amount: "100000000000000" },
      idempotencyKey: "fund",
    });
    for (let i = 0; i < decisions; i++) {
      await exchange.submit({
        command: {
          kind: "place", userId: 1, side: "buy",
          price: String((priceBase + i) * 1_000_000), quantity: "100000",
        },
        idempotencyKey: `o${String(i)}`,
      });
    }
  } finally {
    await exchange.shutdown();
  }
}

/** Project `directory` into `harness`, to completion. */
async function project(harness: Harness, directory: string): Promise<void> {
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, createMarket(MARKET_INPUT));
  const worker = new ProjectionWorker(harness.db, directory, createMarket(MARKET_INPUT), {
    stopWhenIdle: true, pollMs: 1,
  });
  await worker.run();
}

describe("Review 20: the local deployment contract", { skip: !available }, () => {
  after(async () => {
    for (const h of harnesses) await h.drop();
    for (const d of directories) fs.rmSync(d, { recursive: true, force: true });
  });

  test("R20.1 two independent logs of one market share a genesis digest", async () => {
    // The finding that made a genesis comparison insufficient. Genesis records
    // the MARKET, so it cannot distinguish two logs of the same market - and
    // the first version of this check compared exactly that, and accepted a
    // database projected from a different history.
    const a = scratch("ga");
    const b = scratch("gb");
    await buildLog(a, 1, 60_000);
    await buildLog(b, 1, 70_000);
    assert.equal(genesisDigest(a), genesisDigest(b),
      "two fresh logs of the same market hash to the same genesis");
    // The histories differ immediately, which is what the chain catches.
    assert.notEqual(
      fs.readFileSync(path.join(a, "wal.log")).toString("hex"),
      fs.readFileSync(path.join(b, "wal.log")).toString("hex"));
  });

  test("R20.2 a projection of a LONGER history is refused", async () => {
    const projected = scratch("long");
    await buildLog(projected, 12, 60_000);
    const harness = await freshDatabase("r20long", { migrate: false, market: false });
    harnesses.push(harness);
    await project(harness, projected);

    // A different, shorter log of the same market.
    const other = scratch("short");
    await buildLog(other, 2, 60_000);

    await assert.rejects(
      () => startApp({
        walDirectory: other, port: 0, provisionDemoBalances: false,
        database: { ...baseConfig(), database: harness.databaseName },
      }),
      /DIFFERENT write-ahead log/,
      "a projection ahead of the writer must not be served",
    );
  });

  test("R20.3 a DIVERGENT history of the same length is refused", async () => {
    const projected = scratch("diva");
    await buildLog(projected, 8, 60_000);
    const harness = await freshDatabase("r20div", { migrate: false, market: false });
    harnesses.push(harness);
    await project(harness, projected);

    // Same market, same number of decisions, different prices: the lengths
    // are comparable and only the chain tells them apart.
    const other = scratch("divb");
    await buildLog(other, 8, 70_000);

    await assert.rejects(
      () => startApp({
        walDirectory: other, port: 0, provisionDemoBalances: false,
        database: { ...baseConfig(), database: harness.databaseName },
      }),
      /DIFFERENT write-ahead log/,
      "a divergent history of the same shape must not be served",
    );
  });

  test("R20.4 the MATCHING pair starts, and an unprojected database is accepted", async () => {
    const directory = scratch("match");
    await buildLog(directory, 6, 60_000);
    const harness = await freshDatabase("r20match", { migrate: false, market: false });
    harnesses.push(harness);
    await project(harness, directory);

    const app = await startApp({
      walDirectory: directory, port: 0, provisionDemoBalances: false,
      database: { ...baseConfig(), database: harness.databaseName },
    });
    assert.ok(app.port > 0, "the matching pair starts");
    await app.shutdown();

    // A database with no projection yet is not a mismatch: the projector will
    // initialise it from this log.
    const empty = await freshDatabase("r20empty", { migrate: false, market: false });
    harnesses.push(empty);
    const second = await startApp({
      walDirectory: directory, port: 0, provisionDemoBalances: false,
      database: { ...baseConfig(), database: empty.databaseName },
    });
    assert.ok(second.port > 0, "an unprojected database is accepted");
    await second.shutdown();
  });

  test("R20.5 a refused startup releases WAL ownership", async () => {
    const projected = scratch("rel");
    await buildLog(projected, 10, 60_000);
    const harness = await freshDatabase("r20rel", { migrate: false, market: false });
    harnesses.push(harness);
    await project(harness, projected);

    const other = scratch("relb");
    await buildLog(other, 2, 60_000);

    await assert.rejects(() => startApp({
      walDirectory: other, port: 0, provisionDemoBalances: false,
      database: { ...baseConfig(), database: harness.databaseName },
    }), /DIFFERENT write-ahead log/);

    // The contract check happens after the exchange has taken the log, so the
    // refusal must hand it back or a corrected retry is impossible.
    // LOCK_FILENAME, not a hardcoded name. This assertion first used
    // "wal.lock", which the exchange never creates, so it passed without
    // testing anything.
    assert.equal(fs.existsSync(path.join(other, LOCK_FILENAME)), false,
      "ownership must not be retained by a refused startup");
    const corrected = await startApp({
      walDirectory: other, port: 0, provisionDemoBalances: false,
    });
    assert.ok(corrected.port > 0, "a corrected retry opens the same log");
    await corrected.shutdown();
  });
});
