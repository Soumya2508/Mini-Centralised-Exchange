/**
 * Stage G1: PostgreSQL read model and transactional result application.
 *
 * Every test here compares the PROJECTION against the authoritative exchange
 * at the SAME decision sequence. Comparing a stale projection against a later
 * writer state and calling the difference corruption would be a measurement
 * error, not a finding.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket, type Market } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import type { Database } from "../../src/postgres/db.js";
import { migrateReadModel, setReadModelMarket, readReadModelMarket } from "../../src/readmodel/migrate.js";
import { Projector } from "../../src/readmodel/Projector.js";
import { ProjectionError, readCursor, advanceChain } from "../../src/readmodel/cursor.js";
import { genesisDigest, readDecisions } from "../../src/readmodel/reader.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, type Harness } from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping Stage G1: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const walDir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `g1-${n}-`));

const place = (u: number, s: string, p: string, q: string): { command: unknown } => ({
  command: { kind: "place", userId: u, side: s, price: p, quantity: q },
});
const credit = (u: number, a: string, amt: string): { command: unknown } => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt },
});

interface Rig {
  readonly harness: Harness;
  readonly directory: string;
  readonly exchange: DurableExchange;
  readonly projector: Projector;
  /** Any additional projectors a test starts, closed with the rig. */
  readonly extraProjectors: Projector[];
  drain(): Promise<number>;
}

const rigs: Rig[] = [];

async function rig(label: string, options: Record<string, unknown> = {}): Promise<Rig> {
  const harness = await freshDatabase(label, { market: false });
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, MARKET);
  const directory = walDir(label);
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", queueCapacity: 4096, ...options,
  });
  const projector = new Projector(harness.db, directory, MARKET, { maxDecisionsPerBatch: 50 });
  await projector.start();
  const r: Rig = {
    harness, directory, exchange, projector, extraProjectors: [],
    async drain(): Promise<number> {
      let batches = 0;
      for (;;) {
        const report = await projector.projectOnce(exchange.publishedBoundary());
        if (report === null) break;
        batches += 1;
        if (batches > 1_000) throw new Error("the projector did not converge");
      }
      return batches;
    },
  };
  rigs.push(r);
  return r;
}

/** The projection's view, for comparison with the writer's. */
async function projected(db: Database): Promise<Record<string, unknown>> {
  const balances = await db.query(
    "SELECT user_id, asset, available, locked FROM readmodel.balances ORDER BY user_id, asset");
  const supply = await db.query("SELECT asset, supply FROM readmodel.supply ORDER BY asset");
  const orders = await db.query(
    `SELECT order_id, user_id, side, price, original_qty, executed_qty, open_qty, cancelled_qty, status
       FROM readmodel.orders ORDER BY order_id`);
  const trades = await db.query(
    `SELECT trade_id, maker_order_id, taker_order_id, buy_order_id, sell_order_id,
            buyer_user_id, seller_user_id, price, quantity, quote_amount
       FROM readmodel.trades ORDER BY trade_id`);
  const accounts = await db.query("SELECT user_id FROM readmodel.accounts ORDER BY user_id");
  return {
    accounts: accounts.rows.map((r) => Number((r as Record<string, unknown>)["user_id"])),
    balances: balances.rows.map((r) => {
      const o = r as Record<string, unknown>;
      return [Number(o["user_id"]), String(o["asset"]), String(o["available"]), String(o["locked"])];
    }),
    supply: supply.rows.map((r) => {
      const o = r as Record<string, unknown>;
      return [String(o["asset"]), String(o["supply"])];
    }),
    orders: orders.rows.map((r) => {
      const o = r as Record<string, unknown>;
      return [
        Number(o["order_id"]), Number(o["user_id"]), String(o["side"]), String(o["price"]),
        String(o["original_qty"]), String(o["executed_qty"]), String(o["open_qty"]),
        String(o["cancelled_qty"]), String(o["status"]),
      ];
    }),
    trades: trades.rows.map((r) => {
      const o = r as Record<string, unknown>;
      return [
        Number(o["trade_id"]), Number(o["maker_order_id"]), Number(o["taker_order_id"]),
        Number(o["buy_order_id"]), Number(o["sell_order_id"]),
        Number(o["buyer_user_id"]), Number(o["seller_user_id"]),
        String(o["price"]), String(o["quantity"]), String(o["quote_amount"]),
      ];
    }),
  };
}

/** The writer's own view, in the same shape. */
function authoritative(x: DurableExchange, trades: unknown[]): Record<string, unknown> {
  const accounts = [...x.knownAccounts()].sort((a, b) => a - b);
  const balances: unknown[] = [];
  for (const u of accounts) {
    for (const asset of [MARKET.base, MARKET.quote]) {
      const b = x.balanceOf(u, asset);
      if (b.available !== 0n || b.locked !== 0n) {
        balances.push([u, asset, b.available.toString(), b.locked.toString()]);
      }
    }
  }
  balances.sort((a, b) => {
    const x1 = a as [number, string]; const y1 = b as [number, string];
    return x1[0] - y1[0] || x1[1].localeCompare(y1[1]);
  });
  const supply: unknown[] = [];
  for (const asset of [...[MARKET.base, MARKET.quote]].sort()) {
    const total = x.supplyOf(asset);
    if (total !== 0n) supply.push([asset, total.toString()]);
  }
  const orders = [...x.allOrders()].sort((a, b) => a.orderId - b.orderId).map((o) => [
    o.orderId, o.userId, o.side, o.price.toString(), o.originalQty.toString(),
    o.executedQty.toString(), o.openQty.toString(), o.cancelledQty.toString(), o.status,
  ]);
  return { accounts, balances, supply, orders, trades };
}

const J = (v: unknown): string => JSON.stringify(v);

describe("Stage G1: projecting recorded results into PostgreSQL", () => {
  after(async () => {
    for (const r of rigs) {
      try { await r.exchange.shutdown(); } catch { /* already closed */ }
      // A started Projector holds a pooled client for its maintenance lease;
      // DROP DATABASE waits on it, so it must be closed first.
      try { await r.projector.close(); } catch { /* already closed */ }
      for (const extra of r.extraProjectors) {
        try { await extra.close(); } catch { /* already closed */ }
      }
      await r.harness.drop();
      fs.rmSync(r.directory, { recursive: true, force: true });
    }
  });

  test("G1.1 an empty projection matches an empty exchange", pgOpt(), async () => {
    const r = await rig("empty");
    const batches = await r.drain();
    const cursor = await readCursor(r.harness.db);
    assert.equal(cursor?.decisionSeq, 0, "nothing has been projected");
    assert.ok((cursor?.walOffset ?? 0) > 0, "but the genesis frame has been consumed");
    const view = await projected(r.harness.db);
    assert.deepEqual(view["orders"], []);
    assert.deepEqual(view["trades"], []);
    assert.deepEqual(view["balances"], []);
    console.log(`#       G1.1 ${batches} batch(es), cursor at decision 0, offset ${String(cursor?.walOffset)}`);
    const market = await readReadModelMarket(r.harness.db);
    assert.equal(market?.base, MARKET.base);
    assert.equal(market?.tickSize, MARKET.tickSize);
  });

  test("G1.2 every command shape projects identically to the writer", pgOpt(), async () => {
    const r = await rig("shapes");
    const x = r.exchange;
    const trades: unknown[] = [];
    const record = (outcome: { status: string }): void => {
      if (outcome.status !== "accepted") return;
      const t = (outcome as unknown as { transaction: { trades: readonly Record<string, unknown>[] } }).transaction;
      for (const trade of t.trades) {
        trades.push([
          Number(trade["tradeId"]), Number(trade["makerOrderId"]), Number(trade["takerOrderId"]),
          Number(trade["buyOrderId"]), Number(trade["sellOrderId"]),
          Number(trade["buyerUserId"]), Number(trade["sellerUserId"]),
          String(trade["price"]), String(trade["quantity"]), String(trade["quoteAmount"]),
        ]);
      }
    };

    // Administrative credits, creating accounts.
    record(await x.submitAdmin(credit(1, "USDT", usdt(1_000_000))));
    record(await x.submitAdmin(credit(2, "BTC", btc(100))));
    record(await x.submitAdmin(credit(3, "BTC", btc(100))));
    // Resting sells and buys.
    record(await x.submit(place(2, "sell", usdt(100), btc(2))));
    record(await x.submit(place(3, "sell", usdt(101), btc(1))));
    record(await x.submit(place(1, "buy", usdt(50), btc(1))));
    // A single-maker execution, and a partial fill of the maker.
    record(await x.submit(place(1, "buy", usdt(100), btc(1))));
    // A multi-maker sweep across two price levels.
    record(await x.submit(place(1, "buy", usdt(101), btc(2))));
    // A price-improvement refund: a buy taker limited above the resting price.
    record(await x.submitAdmin(credit(4, "BTC", btc(5))));
    record(await x.submit(place(4, "sell", usdt(90), btc(1))));
    record(await x.submit(place(1, "buy", usdt(120), btc(1))));
    // Self-trading, which Stage A permits.
    record(await x.submitAdmin(credit(5, "BTC", btc(5))));
    record(await x.submitAdmin(credit(5, "USDT", usdt(100_000))));
    record(await x.submit(place(5, "sell", usdt(95), btc(1))));
    record(await x.submit(place(5, "buy", usdt(95), btc(1))));
    // A cancellation.
    const toCancel = await x.submit(place(1, "buy", usdt(40), btc(1)));
    assert.equal(toCancel.status, "accepted");
    record(toCancel);
    record(await x.submit({
      command: {
        kind: "cancel", userId: 1,
        orderId: toCancel.status === "accepted" ? toCancel.transaction.acceptedOrder?.orderId : 0,
      },
    }));
    // A rejection: an unfunded user.
    const refused = await x.submit(place(9, "buy", usdt(100), btc(1)));
    assert.equal(refused.status, "rejected");

    const batches = await r.drain();
    const boundary = x.publishedBoundary();
    const cursor = await readCursor(r.harness.db);
    assert.equal(cursor?.decisionSeq, boundary.decisionSeq,
      "the projection caught up to the published boundary");

    const theirs = await projected(r.harness.db);
    const ours = authoritative(x, trades);
    assert.equal(J(theirs["balances"]), J(ours["balances"]), "balances agree exactly");
    assert.equal(J(theirs["supply"]), J(ours["supply"]), "supply agrees exactly");
    assert.equal(J(theirs["orders"]), J(ours["orders"]), "every order agrees, terminal ones included");
    assert.equal(J(theirs["trades"]), J(ours["trades"]), "every recorded trade is present and exact");
    assert.equal(J(theirs["accounts"]), J(ours["accounts"]), "accounts agree");
    const tradeCount = (theirs["trades"] as unknown[]).length;
    assert.ok(tradeCount >= 5, `expected several trades, got ${tradeCount}`);
    console.log(`#       G1.2 ${batches} batch(es), ${String(boundary.decisionSeq)} decisions, `
      + `${(theirs["orders"] as unknown[]).length} orders, ${tradeCount} trades - all exact`);
  });

  test("G1.3 a rejected decision advances the cursor without touching financial state", pgOpt(), async () => {
    const r = await rig("rejection");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(1_000)));
    await r.drain();
    const before = await projected(r.harness.db);
    const cursorBefore = await readCursor(r.harness.db);

    const refused = await x.submit(place(9, "buy", usdt(100), btc(1)));
    assert.equal(refused.status, "rejected");
    const report = await r.projector.projectOnce(x.publishedBoundary());
    assert.notEqual(report, null);
    assert.equal(report?.rejected, 1, "the batch held one rejection");
    assert.equal(report?.accepted, 0);
    assert.equal(report?.trades, 0);

    const after = await projected(r.harness.db);
    const cursorAfter = await readCursor(r.harness.db);
    assert.equal(J(after), J(before), "no financial row changed");
    assert.ok((cursorAfter?.decisionSeq ?? 0) > (cursorBefore?.decisionSeq ?? 0),
      "but the cursor advanced past it");
  });

  test("G1.4 several changes to one row in a single batch keep sequential semantics", pgOpt(), async () => {
    const r = await rig("samerow", { maxBatchSize: 64 });
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
    await x.submitAdmin(credit(2, "BTC", btc(100)));
    await x.submit(place(2, "sell", usdt(100), btc(10)));

    // Three decisions in ONE projector batch, each changing user 1's balance
    // and each producing a trade.
    await Promise.all([
      x.submit(place(1, "buy", usdt(100), btc(1))),
      x.submit(place(1, "buy", usdt(100), btc(1))),
      x.submit(place(1, "buy", usdt(100), btc(1))),
    ]);

    const report = await r.projector.projectOnce(x.publishedBoundary());
    assert.notEqual(report, null);
    await r.drain();

    const theirs = await projected(r.harness.db);
    const balance = (theirs["balances"] as unknown[][]).find((b) => b[0] === 1 && b[1] === "USDT");
    const live = x.balanceOf(1, "USDT");
    assert.equal(balance?.[2], live.available.toString(),
      "the row carries the LAST decision's balance, not an earlier one");
    assert.equal(balance?.[3], live.locked.toString());
    assert.ok((theirs["trades"] as unknown[]).length >= 3,
      "while every trade from the batch survives");
    console.log(`#       G1.4 ${String(report?.decisions)} decisions in one batch, `
      + `${String(report?.balanceRows)} balance row(s) written, ${(theirs["trades"] as unknown[]).length} trades kept`);
  });

  test("G1.5 exact numeric round trips at the domain bounds", pgOpt(), async () => {
    const r = await rig("numeric");
    const x = r.exchange;
    // A credit near the balance ceiling, and quantities at lot granularity.
    await x.submitAdmin(credit(1, "USDT", "999999999999999999"));
    await x.submitAdmin(credit(2, "BTC", "100000000000"));
    await x.submit(place(2, "sell", "10000", "10000"));
    await x.submit(place(1, "buy", "10000", "10000"));
    await r.drain();

    const theirs = await projected(r.harness.db);
    const ours = authoritative(x, []);
    assert.equal(J(theirs["balances"]), J(ours["balances"]), "exact to the last unit");
    assert.equal(J(theirs["supply"]), J(ours["supply"]));
    const trades = theirs["trades"] as unknown[][];
    assert.equal(trades.length, 1);
    assert.equal(trades[0]?.[7], "10000", "the maker price survives exactly");
    assert.equal(trades[0]?.[8], "10000", "and the quantity");
  });

  test("G1.6 the projector refuses to read past the published boundary", pgOpt(), async () => {
    const r = await rig("boundary");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 6; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));
    const real = x.publishedBoundary();

    // Claim more than the writer authorised.
    await assert.rejects(
      () => r.projector.projectOnce({ decisionSeq: real.decisionSeq + 5, walOffset: real.walOffset + 10_000 }),
      // Refused by the boundary check now, which runs before any read.
      /beyond the log|scan bound|replaced or truncated/,
      "a boundary past the log is refused rather than read",
    );
    // And the cursor must not have moved.
    const cursor = await readCursor(r.harness.db);
    assert.equal(cursor?.decisionSeq, 0, "nothing was consumed");
  });

  test("G1.7 a projection ahead of the writer is an explicit inconsistency", pgOpt(), async () => {
    const r = await rig("ahead");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.submit(place(1, "buy", usdt(100), btc(1)));
    await r.drain();
    const boundary = x.publishedBoundary();

    await assert.rejects(
      () => r.projector.projectOnce({ decisionSeq: 0, walOffset: boundary.walOffset }),
      ProjectionError,
      "a cursor ahead of the authorised boundary is refused, not silently accepted",
    );
  });

  test("G1.8 a second projector cannot apply the same range", pgOpt(), async () => {
    const r = await rig("competing");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 10; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));

    const second = new Projector(r.harness.db, r.directory, MARKET, { maxDecisionsPerBatch: 50 });
    r.extraProjectors.push(second);
    await second.start();
    const boundary = x.publishedBoundary();

    // Both prepared from the same cursor; exactly one may commit.
    const outcomes = await Promise.allSettled([
      r.projector.projectOnce(boundary),
      second.projectOnce(boundary),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejectedRuns = outcomes.filter((o) => o.status === "rejected");
    assert.equal(fulfilled.length + rejectedRuns.length, 2);
    assert.ok(rejectedRuns.length >= 1 || fulfilled.length === 2,
      "either one is refused, or they serialised cleanly");

    // Whatever happened, no trade may be duplicated and the cursor is sane.
    const dupes = await r.harness.db.query(
      "SELECT trade_id, count(*) FROM readmodel.trades GROUP BY trade_id HAVING count(*) > 1");
    assert.equal(dupes.rowCount, 0, "no trade was applied twice");
    const cursor = await readCursor(r.harness.db);
    assert.ok((cursor?.decisionSeq ?? 0) <= boundary.decisionSeq);
    console.log(`#       G1.8 competing workers: ${fulfilled.length} committed, ${rejectedRuns.length} refused, 0 duplicate trades`);
  });

  test("G1.9 a batch that fails before cursor advancement writes nothing", pgOpt(), async () => {
    const r = await rig("rollback");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 4; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));
    const boundary = x.publishedBoundary();

    // Feed the applier a non-contiguous batch directly: it must refuse before
    // writing, and the transaction must leave no rows behind.
    const read = readDecisions(r.directory, MARKET, {
      fromOffset: 0, fromDecisionSeq: 1, untilOffset: boundary.walOffset,
      untilDecisionSeq: boundary.decisionSeq,
      maxDecisions: 50, maxBytes: 1 << 20, chain: "0".repeat(64),
    });
    assert.ok(read.decisions.length >= 3, "a gap needs at least three decisions to skip one");
    const first = read.decisions[0];
    const last = read.decisions[read.decisions.length - 1];
    assert.notEqual((last?.decisionSeq ?? 0), (first?.decisionSeq ?? 0) + 1, "these two are not adjacent");
    const gapped = [first as never, last as never];
    const { applyBatch } = await import("../../src/readmodel/apply.js");
    await assert.rejects(
      () => r.harness.db.transaction(async (client) => applyBatch(client, gapped)),
      /not contiguous/,
      "a gapped batch is refused",
    );
    const after = await projected(r.harness.db);
    assert.deepEqual(after["trades"], [], "and nothing was written");
    assert.deepEqual(after["orders"], []);
    const cursor = await readCursor(r.harness.db);
    assert.equal(cursor?.decisionSeq, 0, "the cursor never moved");
  });

  test("G1.10 a read model built from another log is refused", pgOpt(), async () => {
    const r = await rig("foreign");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.submit(place(1, "buy", usdt(100), btc(1)));
    await r.drain();

    // Two logs created for the same market with the same initial counters have
    // BYTE-IDENTICAL genesis frames, so the genesis digest alone does not
    // identify a log instance - it identifies the market and counters the log
    // started from. That is a real limit of this binding and is documented as
    // such; what distinguishes histories is the chain over consumed bytes.
    const twin = walDir("foreign-twin");
    const distinct = walDir("foreign-distinct");
    try {
      const sameOrigin = DurableExchange.open(twin, MARKET_INPUT, { durability: "group-commit" });
      await sameOrigin.shutdown();
      assert.equal(genesisDigest(twin), genesisDigest(r.directory),
        "a same-market, same-counters log has an identical genesis frame");

      // A log that started from different counters is a different origin, and
      // the digest does catch that.
      const other = DurableExchange.open(distinct, MARKET_INPUT, {
        durability: "group-commit",
        initialCounters: { nextTransactionSeq: 50, nextOrderId: 60, nextTradeId: 70 },
      });
      await other.shutdown();
      assert.notEqual(genesisDigest(distinct), genesisDigest(r.directory));
      const stranger = new Projector(r.harness.db, distinct, MARKET);
      r.extraProjectors.push(stranger);
      await assert.rejects(() => stranger.start(), /different log|Rebuild the read model/,
        "a read model from another origin is refused rather than mixed");

      // And the twin, whose genesis matches, is caught by the CHAIN as soon as
      // this projection has consumed any decision the twin does not hold.
      const twinProjector = new Projector(r.harness.db, twin, MARKET);
      r.extraProjectors.push(twinProjector);
      await assert.rejects(() => twinProjector.start(), /different history|ahead of the log/,
        "an identical origin with diverged history is still refused");
    } finally {
      fs.rmSync(twin, { recursive: true, force: true });
      fs.rmSync(distinct, { recursive: true, force: true });
    }
  });

  test("G1.11 a diverged history fails chain verification", pgOpt(), async () => {
    const r = await rig("diverged");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    for (let i = 0; i < 4; i++) await x.submit(place(1, "buy", usdt(100 + i), btc(0.01)));
    await r.drain();
    const cursor = await readCursor(r.harness.db);
    assert.ok((cursor?.decisionSeq ?? 0) > 0);

    // Corrupt the stored chain: the log is unchanged, so verification must
    // report the projection as belonging to a different history.
    await r.harness.db.query(
      "UPDATE readmodel.projection_cursor SET history_chain = $1 WHERE only_row = TRUE",
      ["b".repeat(64)]);
    const fresh = new Projector(r.harness.db, r.directory, MARKET);
    r.extraProjectors.push(fresh);
    await assert.rejects(() => fresh.start(), /different history/,
      "a chain that does not match the log is refused");
  });

  test("G1.12 the chain advances per batch, not per history", pgOpt(), async () => {
    const r = await rig("chain");
    const x = r.exchange;
    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await r.drain();
    const first = await readCursor(r.harness.db);

    await x.submit(place(1, "buy", usdt(100), btc(1)));
    await r.drain();
    const second = await readCursor(r.harness.db);
    assert.notEqual(first?.historyChain, second?.historyChain, "the chain moved");

    // And it is exactly the chain of the consumed frame on top of the previous
    // value - which is what makes advancing it O(batch) rather than O(history).
    const read = readDecisions(r.directory, MARKET, {
      fromOffset: first?.walOffset ?? 0, fromDecisionSeq: (first?.decisionSeq ?? 0) + 1,
      untilOffset: second?.walOffset ?? 0, untilDecisionSeq: second?.decisionSeq ?? 0,
      maxDecisions: 50, maxBytes: 1 << 20,
      chain: first?.historyChain ?? "",
    });
    assert.equal(read.chain, second?.historyChain, "the stored chain is reproducible from the frames");
    let manual = first?.historyChain ?? "";
    for (const d of read.decisions) manual = advanceChain(manual, d.frame);
    assert.equal(manual, second?.historyChain, "and from the chain function alone");
  });

  test("G1.14 an order created in one batch is updated correctly by a later batch", pgOpt(), async () => {
    const r = await rig("crossbatch");
    const x = r.exchange;
    // Small batches, so the resting order is CREATED in one batch and then
    // UPDATED by later ones. The single-batch tests above never reach that
    // path: they fold creation and updates together and emit one INSERT.
    const small = new Projector(r.harness.db, r.directory, MARKET, { maxDecisionsPerBatch: 3 });
    r.extraProjectors.push(small);
    await small.start();

    await x.submitAdmin(credit(1, "USDT", usdt(10_000)));
    await x.submitAdmin(credit(2, "BTC", btc(1_000)));
    const resting = await x.submit(place(2, "sell", usdt(100), btc(500)));
    assert.equal(resting.status, "accepted");
    const restingId = resting.status === "accepted" ? resting.transaction.acceptedOrder?.orderId : 0;

    let batches = 0;
    const drainSmall = async (): Promise<void> => {
      for (;;) {
        const report = await small.projectOnce(x.publishedBoundary());
        if (report === null) break;
        batches += 1;
        if (batches > 200) throw new Error("the projector did not converge");
      }
    };
    await drainSmall();
    const created = await r.harness.db.query(
      "SELECT executed_qty, open_qty, status FROM readmodel.orders WHERE order_id = $1",
      [String(restingId)]);
    assert.equal((created.rows[0] as Record<string, unknown>)["status"], "OPEN",
      "the resting order starts untouched");

    // Now consume it across several later batches.
    for (let i = 0; i < 6; i++) await x.submit(place(1, "buy", usdt(100), btc(0.01)));
    await drainSmall();

    const after = await r.harness.db.query(
      "SELECT executed_qty, open_qty, status FROM readmodel.orders WHERE order_id = $1",
      [String(restingId)]);
    const row = after.rows[0] as Record<string, unknown>;
    const live = x.allOrders().find((o) => o.orderId === restingId);
    assert.equal(String(row["executed_qty"]), live?.executedQty.toString(),
      "the cross-batch update wrote the writer's executed quantity");
    assert.equal(String(row["open_qty"]), live?.openQty.toString());
    assert.equal(String(row["status"]), live?.status);
    const trades = await r.harness.db.query("SELECT count(*)::bigint AS n FROM readmodel.trades");
    assert.equal(Number((trades.rows[0] as Record<string, unknown>)["n"]), 6, "every trade is present");
    console.log(`#       G1.14 ${batches} small batches, resting order updated across them to `
      + `${String(row["status"])} ${String(row["executed_qty"])}/${String(row["open_qty"])}`);
  });

  test("G1.13 the read model coexists with Stage B without touching it", pgOpt(), async () => {
    const r = await rig("isolation");
    const x = r.exchange;

    // Stage B's authoritative schema is present in this database: the test
    // harness migrates it. That is the situation worth testing - both schemas
    // in one database, with the projector writing only to its own.
    const tables = await r.harness.db.query(
      `SELECT table_schema, table_name FROM information_schema.tables
        WHERE table_schema NOT IN ('pg_catalog','information_schema')
        ORDER BY table_schema, table_name`);
    const rows = tables.rows.map((t) => {
      const o = t as Record<string, unknown>;
      return { schema: String(o["table_schema"]), name: String(o["table_name"]) };
    });
    const stageB = rows.filter((t) => t.schema === "public").map((t) => t.name);
    const readModel = rows.filter((t) => t.schema === "readmodel").map((t) => t.name);
    assert.ok(stageB.length > 0, "Stage B's tables are present");
    assert.ok(readModel.length > 0, "and so are the read model's");

    // Stage B's tables are empty before projection and must stay empty: the
    // projector writes to readmodel only.
    const countStageB = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      for (const name of stageB) {
        const q = await r.harness.db.query(`SELECT count(*)::bigint AS n FROM public."${name}"`);
        out[name] = Number((q.rows[0] as Record<string, unknown>)["n"]);
      }
      return out;
    };
    const before = await countStageB();

    await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await x.submitAdmin(credit(2, "BTC", btc(10)));
    await x.submit(place(2, "sell", usdt(100), btc(1)));
    await x.submit(place(1, "buy", usdt(100), btc(1)));
    await r.drain();

    const after = await countStageB();
    assert.equal(J(after), J(before), "no Stage B table changed while projecting");
    const trades = await r.harness.db.query("SELECT count(*)::bigint AS n FROM readmodel.trades");
    assert.ok(Number((trades.rows[0] as Record<string, unknown>)["n"]) > 0,
      "while the read model did receive the trade");
    console.log(`#       G1.13 Stage B: ${stageB.length} tables untouched (${J(Object.values(before))}), `
      + `read model: ${readModel.length} tables populated`);
  });
});
