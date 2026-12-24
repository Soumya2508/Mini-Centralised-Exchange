import { describe, test, after } from "node:test";
import assert from "node:assert/strict";

import { ExchangeEngine } from "../../src/engine/ExchangeEngine.js";
import { ReferenceExchange, type RefMarket, type RefOutcome } from "../reference/ReferenceExchange.js";
import { PostgresExchange, type PgOutcome } from "../../src/postgres/PostgresExchange.js";
import { initialiseMarket } from "../../src/postgres/migrate.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, type Harness } from "./support.js";
import { SCENARIOS, generate, toRaw, type Command, type WorkloadShape } from "../workloads.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping the B2 differential: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const REF_MARKET: RefMarket = {
  base: "BTC", quote: "USDT", baseDecimals: 8,
  tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n, maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n, maxCreditAmount: 10n ** 18n,
};

const j = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/**
 * Reference rejection codes that differ by NAME from the production ones.
 *
 * The reference validates structurally with its own vocabulary; production
 * goes through domain/validate.ts. Where the two name the same refusal
 * differently, the mapping is written out here so the comparison is strict
 * everywhere else - an unmapped mismatch fails the test rather than being
 * waved through.
 */
const NORMALISE_REFERENCE_CODE: Readonly<Record<string, string>> = {
  // The reference names grid violations after the field; production names them
  // after the grid. Same refusal, different vocabulary.
  PRICE_NOT_ALIGNED: "TICK_MISALIGNED",
  QUANTITY_NOT_ALIGNED: "LOT_MISALIGNED",
};

interface Stats {
  commands: number; accepted: number; rejected: number; fills: number;
  sweeps: number; multiBatch: number; cancellations: number; selfTrades: number; refunds: number;
  roundTrips: number; maxRoundTrips: number; codes: Record<string, number>;
}

/**
 * Runs one command sequence against PostgreSQL, the reference and the frozen
 * Stage A engine, comparing all three after every command.
 *
 * The reference is the oracle. Stage A is compared as well, because the point
 * of the exercise is that the database implementation is semantically
 * equivalent to it - a disagreement between them that the reference does not
 * see would mean the reference is blind to something.
 */
async function runThreeWay(h: Harness, commands: readonly Command[], label: string): Promise<Stats> {
  const market = await initialiseMarket(h.db, MARKET_INPUT);
  const pg = await PostgresExchange.open(h.db, market);
  const ref = new ReferenceExchange(REF_MARKET);
  const mem = new ExchangeEngine(MARKET_INPUT);

  const s: Stats = {
    commands: 0, accepted: 0, rejected: 0, fills: 0, sweeps: 0, multiBatch: 0,
    cancellations: 0, selfTrades: 0, refunds: 0, roundTrips: 0, maxRoundTrips: 0, codes: {},
  };

  for (let i = 0; i < commands.length; i++) {
    const c = commands[i] as Command;
    const raw = toRaw(c);
    const where = `${label} #${i} ${j(c)}`;

    const before = await pg.snapshot();

    const pgOut: PgOutcome = c.kind === "credit" ? await pg.executeAdmin(raw) : await pg.execute(raw);
    const memOut = c.kind === "credit" ? mem.executeAdmin(raw) : mem.execute(raw);
    const refOut: RefOutcome = c.kind === "credit" ? ref.credit(c.userId, c.asset, c.amount)
      : c.kind === "place" ? ref.place(c.userId, c.side, c.price, c.quantity)
      : ref.cancel(c.userId, c.orderId);

    s.commands++;

    // An internal or unknown outcome is never a business answer.
    if (!pgOut.ok && pgOut.kind !== "rejected") {
      assert.fail(`${where}: PostgreSQL returned ${pgOut.kind}/${pgOut.code}: ${pgOut.message}`);
    }

    // 1. Acceptance must agree three ways.
    assert.equal(pgOut.ok, refOut.ok, `${where}: pg ${pgOut.ok ? "accepted" : `rejected(${pgOut.code})`} vs ref ${refOut.ok ? "accepted" : `rejected(${refOut.code})`}`);
    assert.equal(pgOut.ok, memOut.ok, `${where}: pg vs Stage A acceptance differs`);

    if (!pgOut.ok) {
      s.rejected++;
      if (!refOut.ok) s.codes[refOut.code] = (s.codes[refOut.code] ?? 0) + 1;

      // 1b. Rejection CODES, not just the fact of rejection.
      //
      // Against Stage A the comparison is strict: both share
      // domain/validate.ts for input-contract rejections and use the same
      // business codes, so any difference is a real divergence.
      if (!memOut.ok) {
        assert.equal(pgOut.code, memOut.code, `${where}: rejection code differs from Stage A`);
      }
      // Against the reference it is normalised, because the reference models
      // only business rejections and names two of them differently. The
      // mapping is explicit rather than assumed.
      if (!refOut.ok) {
        const normalised = NORMALISE_REFERENCE_CODE[refOut.code] ?? refOut.code;
        assert.equal(pgOut.code, normalised,
          `${where}: rejection code ${pgOut.code} does not match the reference's ${refOut.code} (normalised to ${normalised})`);
      }

      // 2. A rejection must leave the database byte-identical.
      const after = await pg.snapshot();
      assert.equal(j(after), j(before), `${where}: a rejected command changed the database`);
      continue;
    }
    if (!refOut.ok || !memOut.ok) continue;

    s.accepted++;
    s.roundTrips += pgOut.roundTrips;
    s.maxRoundTrips = Math.max(s.maxRoundTrips, pgOut.roundTrips);
    const t = pgOut.transaction;
    s.fills += t.trades.length;
    if (t.trades.length > 1) s.sweeps++;
    if (t.trades.length > 32) s.multiBatch++;
    if (t.kind === "cancel") s.cancellations++;
    if (t.overReservationRefund > 0n) s.refunds++;
    if (t.trades.some((x) => x.buyerUserId === x.sellerUserId)) s.selfTrades++;

    // 3. Transaction content, against the reference.
    assert.equal(t.transactionSeq, refOut.transactionSeq, `${where}: transaction sequence`);
    assert.equal(t.acceptedOrder?.orderId ?? null, refOut.orderId, `${where}: accepted order id`);
    assert.equal(t.executedQty, refOut.executedQty, `${where}: executed quantity`);
    assert.equal(t.restingQty, refOut.restingQty, `${where}: resting quantity`);
    assert.equal(t.overReservationRefund, refOut.refund, `${where}: refund`);
    assert.equal(j(t.trades.map((x) => [x.tradeId, x.makerOrderId, x.takerOrderId, x.buyerUserId, x.sellerUserId, x.price, x.quantity, x.quoteAmount])),
      j(refOut.trades.map((x) => [x.tradeId, x.makerOrderId, x.takerOrderId, x.buyerUserId, x.sellerUserId, x.price, x.quantity, x.quoteAmount])),
      `${where}: trades and execution order`);

    // ... and against Stage A, which must agree on the same fields.
    const mt = memOut.transaction;
    assert.equal(j([mt.transactionSeq, mt.acceptedOrder?.orderId ?? null, mt.executedQty, mt.restingQty, mt.overReservationRefund]),
      j([t.transactionSeq, t.acceptedOrder?.orderId ?? null, t.executedQty, t.restingQty, t.overReservationRefund]),
      `${where}: Stage A disagrees with PostgreSQL`);
    assert.equal(j(mt.trades.map((x) => [x.tradeId, x.makerOrderId, x.price, x.quantity, x.quoteAmount])),
      j(t.trades.map((x) => [x.tradeId, x.makerOrderId, x.price, x.quantity, x.quoteAmount])),
      `${where}: Stage A trades differ from PostgreSQL`);

    // 3b. The bookOperations contract.
    //
    // Stage A emits explicit insert/reduce/remove operations because it drives
    // an in-memory index. PostgreSQL has no such index - the book is derived
    // from order_ by query - so it emits NONE, deliberately. That is a
    // normalised outcome contract, not an oversight, and it is asserted in
    // both directions so neither side can drift.
    assert.equal(t.bookOperations.length, 0, `${where}: PostgreSQL must emit no book operations`);
    if (mt.kind !== "credit") {
      assert.ok(mt.bookOperations.length > 0 || mt.restingQty === 0n,
        `${where}: Stage A should emit book operations for anything that rests`);
    }
    // What both MUST agree on is the derived book itself, checked below.

    // 4. Full state, from one coherent read.
    const snap = await pg.snapshot();
    const everyone = [...new Set([...snap.accounts, ...ref.knownAccounts()])].sort((a, b) => a - b);
    assert.equal(j(snap.accounts), j(ref.knownAccounts()), `${where}: accounts`);
    for (const u of everyone) {
      for (const asset of ["BTC", "USDT"]) {
        const row = snap.balances.find((b) => b.userId === u && b.asset === asset);
        const pgBal = row === undefined ? { available: 0n, locked: 0n } : { available: row.available, locked: row.locked };
        const refBal = ref.balance(u, asset);
        assert.equal(j(pgBal), j({ available: refBal.available, locked: refBal.locked }), `${where}: balance ${u}/${asset}`);
        const memBal = mem.balanceOf(u, asset);
        assert.equal(j(pgBal), j({ available: memBal.available, locked: memBal.locked }), `${where}: balance ${u}/${asset} vs Stage A`);
      }
    }
    for (const asset of ["BTC", "USDT"]) {
      const sup = snap.supply.find((x) => x.asset === asset)?.credited ?? 0n;
      assert.equal(sup, ref.supplyOf(asset), `${where}: supply ${asset}`);
    }
    assert.equal(j(snap.orders.map((o) => [o.orderId, o.userId, o.side, o.price, o.originalQty, o.openQty, o.executedQty, o.cancelledQty, o.status])),
      j(ref.allOrders().map((o) => [o.orderId, o.userId, o.side, o.price, o.originalQty, o.openQty, o.executedQty, o.cancelledQty, o.status])),
      `${where}: order lifecycle`);
    assert.equal(j(snap.counters), j({ nextTransactionSeq: ref.nextSeq, nextOrderId: ref.nextOrderId, nextTradeId: ref.nextTradeId }), `${where}: counters`);
    assert.equal(j(snap.counters), j(mem.counters), `${where}: counters vs Stage A`);

    assert.equal(await pg.bestBid(), ref.bestBid(), `${where}: best bid`);
    assert.equal(await pg.bestAsk(), ref.bestAsk(), `${where}: best ask`);
    for (const side of ["buy", "sell"] as const) {
      assert.equal(j(await pg.bookLevels(side)), j(ref.bookLevels(side)), `${where}: book ${side}`);
    }

    // 5. Aggregate reservations and the uncrossed book, from the database.
    assert.deepEqual(await pg.checkInvariants(), [], `${where}: database invariants`);
    assert.deepEqual(mem.checkInvariants(), [], `${where}: Stage A invariants`);
  }
  return s;
}

describe("B2: PostgreSQL vs reference vs Stage A — deterministic scenarios", () => {
  const harnesses: Harness[] = [];
  after(async () => { for (const h of harnesses) await h.drop(); });

  for (const scenario of SCENARIOS) {
    test(`PG: ${scenario.name}`, pgOpt(), async () => {
      const h = await freshDatabase("det", { market: false });
      harnesses.push(h);
      const s = await runThreeWay(h, scenario.commands, scenario.name);
      assert.ok(s.accepted > 0, "the scenario must do something");
    });
  }
});

describe("B2: PostgreSQL vs reference vs Stage A — randomized workloads", () => {
  const harnesses: Harness[] = [];
  after(async () => { for (const h of harnesses) await h.drop(); });

  const shapes: Array<{ label: string; shape: WorkloadShape }> = [
    { label: "crossing-heavy", shape: { users: 4, commands: 120, priceSpread: 1, cancelRate: 0.1, invalidRate: 0.05, funding: "rich" } },
    { label: "resting-heavy", shape: { users: 5, commands: 120, priceSpread: 12, cancelRate: 0.1, invalidRate: 0.05, funding: "rich" } },
    { label: "cancel-heavy", shape: { users: 3, commands: 120, priceSpread: 5, cancelRate: 0.45, invalidRate: 0.05, funding: "normal" } },
    { label: "thin-balances", shape: { users: 3, commands: 120, priceSpread: 3, cancelRate: 0.1, invalidRate: 0.1, funding: "thin" } },
    { label: "two-user-self-trade", shape: { users: 2, commands: 120, priceSpread: 2, cancelRate: 0.15, invalidRate: 0.05, funding: "rich" } },
  ];
  const totals: Stats = {
    commands: 0, accepted: 0, rejected: 0, fills: 0, sweeps: 0, multiBatch: 0,
    cancellations: 0, selfTrades: 0, refunds: 0, roundTrips: 0, maxRoundTrips: 0, codes: {},
  };

  for (const { label, shape } of shapes) {
    for (const seed of [0xC0FFEE, 0x5EED]) {
      test(`PG: ${label}, seed 0x${seed.toString(16)}`, pgOpt(), async () => {
        const h = await freshDatabase(`rnd_${label}`, { market: false });
        harnesses.push(h);
        const { commands } = generate(seed, shape);
        const s = await runThreeWay(h, commands, `${label}/0x${seed.toString(16)}`);
        totals.commands += s.commands; totals.accepted += s.accepted; totals.rejected += s.rejected;
        totals.fills += s.fills; totals.sweeps += s.sweeps; totals.cancellations += s.cancellations;
        totals.selfTrades += s.selfTrades; totals.refunds += s.refunds;
        totals.roundTrips += s.roundTrips;
        totals.maxRoundTrips = Math.max(totals.maxRoundTrips, s.maxRoundTrips);
        for (const [k, v] of Object.entries(s.codes)) totals.codes[k] = (totals.codes[k] ?? 0) + v;
      });
    }
  }

  test("PG: the workloads exercised what they claim", pgOpt(), () => {
    assert.ok(totals.commands > 1_000, `commands: ${totals.commands}`);
    assert.ok(totals.fills > 100, `fills: ${totals.fills}`);
    assert.ok(totals.sweeps > 20, `sweeps: ${totals.sweeps}`);
    assert.ok(totals.cancellations > 20, `cancellations: ${totals.cancellations}`);
    assert.ok(totals.selfTrades > 5, `self-trades: ${totals.selfTrades}`);
    assert.ok(totals.refunds > 10, `refunds: ${totals.refunds}`);
    const avg = totals.accepted > 0 ? (totals.roundTrips / totals.accepted).toFixed(2) : "0";
    console.log(`#       pg differential: ${totals.commands} commands, ${totals.accepted} accepted, ${totals.fills} fills, ${totals.sweeps} sweeps, ${totals.cancellations} cancels, ${totals.selfTrades} self-trades, ${totals.refunds} refunds, ${totals.rejected} rejected ${JSON.stringify(totals.codes)}`);
    console.log(`#       pg round trips: ${avg} mean per accepted command, ${totals.maxRoundTrips} max (measured from the driver, not assumed)`);
  });
});

describe("B2: persistence across reconnection", () => {
  let h: Harness;
  after(async () => { if (h !== undefined) await h.drop(); });

  test("PG: committed state survives closing every connection and reconnecting", pgOpt(), async () => {
    h = await freshDatabase("persist");
    const market = await initialiseMarket(h.db, MARKET_INPUT);
    const first = await PostgresExchange.open(h.db, market);
    await first.executeAdmin(toRaw({ kind: "credit", userId: 1, asset: "USDT", amount: 1_000_000_000n }));
    const placed = await first.execute(toRaw({ kind: "place", userId: 1, side: "buy", price: 100_000_000n, quantity: 100_000_000n }));
    assert.equal(placed.ok, true);
    const before = await first.snapshot();

    // Close the pool entirely, then build a new one against the same database.
    await h.db.close();
    const reopened = await freshDatabaseReconnect(h.databaseName);
    try {
      const second = await PostgresExchange.open(reopened, market);
      const after = await second.snapshot();
      assert.equal(j(after), j(before), "committed state must survive reconnection");
      assert.deepEqual(await second.checkInvariants(), []);
      // This is an ORDINARY RECONNECTION, not a crash test. It shows the data
      // is in the database rather than in a process. It says nothing about
      // crash or power-loss durability, which depends on fsync and
      // synchronous_commit and is not tested here.
    } finally {
      await reopened.close();
    }
  });
});

async function freshDatabaseReconnect(name: string): Promise<import("../../src/postgres/db.js").Database> {
  const { Database } = await import("../../src/postgres/db.js");
  return new Database({
    host: process.env["PGEX_HOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGEX_PORT"] ?? 5433),
    user: process.env["PGEX_USER"] ?? "postgres",
    database: name,
  });
}
