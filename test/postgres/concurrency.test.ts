import { describe, test, after } from "node:test";
import assert from "node:assert/strict";

import { ReferenceExchange, type RefMarket } from "../reference/ReferenceExchange.js";
import { PostgresExchange, type PgOutcome } from "../../src/postgres/PostgresExchange.js";
import { initialiseMarket } from "../../src/postgres/migrate.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, usdt, btc, at, type Harness } from "./support.js";
import { toRaw, type Command } from "../workloads.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping the B3 concurrency suite: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const REF_MARKET: RefMarket = {
  base: "BTC", quote: "USDT", baseDecimals: 8, tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n, maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n, maxCreditAmount: 10n ** 18n,
};

const j = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

interface Submitted { readonly command: Command; readonly outcome: PgOutcome; readonly waitedMs: number }

/**
 * Submit every command at once and wait for all of them.
 *
 * Each `execute` checks out its own connection, so these are genuinely
 * independent submissions. They serialise on the gate, and the wait each one
 * experienced is recorded rather than hidden - queueing is the cost of this
 * architecture and reporting it is the point.
 */
async function submitAll(pg: PostgresExchange, commands: readonly Command[]): Promise<Submitted[]> {
  return Promise.all(commands.map(async (command) => {
    const started = performance.now();
    const raw = toRaw(command);
    const outcome = command.kind === "credit" ? await pg.executeAdmin(raw) : await pg.execute(raw);
    return { command, outcome, waitedMs: performance.now() - started };
  }));
}

/**
 * Replay the accepted transactions against the reference IN THEIR OBSERVED
 * SERIALISATION ORDER, then compare the final state.
 *
 * Submission order is not execution order: the gate decides, and
 * transactionSeq records what it decided. Replaying in submission order would
 * be comparing against a history that never happened.
 */
function replayAccepted(ref: ReferenceExchange, submitted: readonly Submitted[]): void {
  const accepted = submitted
    .filter((s): s is Submitted & { outcome: Extract<PgOutcome, { ok: true }> } => s.outcome.ok)
    .sort((a, b) => a.outcome.transaction.transactionSeq - b.outcome.transaction.transactionSeq);
  for (const { command } of accepted) {
    const r = command.kind === "credit" ? ref.credit(command.userId, command.asset, command.amount)
      : command.kind === "place" ? ref.place(command.userId, command.side, command.price, command.quantity)
      : ref.cancel(command.userId, command.orderId);
    assert.equal(r.ok, true,
      `the reference refused a command PostgreSQL accepted, replayed in serialisation order: ${j(command)} -> ${r.ok ? "" : r.code}`);
  }
}

async function compareToReference(pg: PostgresExchange, ref: ReferenceExchange, where: string): Promise<void> {
  const snap = await pg.snapshot();
  assert.equal(j(snap.accounts), j(ref.knownAccounts()), `${where}: accounts`);
  for (const u of ref.knownAccounts()) {
    for (const asset of ["BTC", "USDT"]) {
      const row = snap.balances.find((b) => b.userId === u && b.asset === asset);
      const pgBal = row === undefined ? { available: 0n, locked: 0n } : { available: row.available, locked: row.locked };
      assert.equal(j(pgBal), j(ref.balance(u, asset)), `${where}: balance ${u}/${asset}`);
    }
  }
  for (const asset of ["BTC", "USDT"]) {
    assert.equal(snap.supply.find((x) => x.asset === asset)?.credited ?? 0n, ref.supplyOf(asset), `${where}: supply ${asset}`);
  }
  assert.equal(
    j(snap.orders.map((o) => [o.orderId, o.userId, o.side, o.price, o.originalQty, o.openQty, o.executedQty, o.cancelledQty, o.status])),
    j(ref.allOrders().map((o) => [o.orderId, o.userId, o.side, o.price, o.originalQty, o.openQty, o.executedQty, o.cancelledQty, o.status])),
    `${where}: order lifecycle`);
  assert.equal(j(snap.counters),
    j({ nextTransactionSeq: ref.nextSeq, nextOrderId: ref.nextOrderId, nextTradeId: ref.nextTradeId }), `${where}: counters`);
  assert.deepEqual(await pg.checkInvariants(), [], `${where}: database invariants`);
}

/**
 * Sequences must be contiguous - no gaps, no duplicates.
 *
 * Contiguity is checked from whatever the lowest observed sequence is, not
 * from 1: setup commands run before the concurrent phase and consume
 * sequences of their own, so the phase under test starts wherever they left
 * off. What matters is that the concurrent commands took a consecutive block.
 */
function assertGaplessSequences(submitted: readonly Submitted[], expectedAccepted: number): number[] {
  const seqs = submitted.filter((s) => s.outcome.ok)
    .map((s) => (s.outcome as Extract<PgOutcome, { ok: true }>).transaction.transactionSeq)
    .sort((a, b) => a - b);
  assert.equal(seqs.length, expectedAccepted, `expected ${expectedAccepted} accepted, got ${seqs.length}`);
  assert.equal(new Set(seqs).size, seqs.length, "transaction sequences must be unique");
  const first = seqs[0] ?? 1;
  assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => first + i),
    `transaction sequences must be contiguous from ${first}`);
  return seqs;
}

function noFaults(submitted: readonly Submitted[], where: string): void {
  for (const s of submitted) {
    if (!s.outcome.ok && s.outcome.kind !== "rejected") {
      assert.fail(`${where}: ${s.outcome.kind}/${s.outcome.code} for ${j(s.command)}: ${s.outcome.message}`);
    }
  }
}

async function setup(label: string): Promise<{ h: Harness; pg: PostgresExchange; ref: ReferenceExchange }> {
  const h = await freshDatabase(label, { market: false });
  const market = await initialiseMarket(h.db, MARKET_INPUT);
  return { h, pg: await PostgresExchange.open(h.db, market), ref: new ReferenceExchange(REF_MARKET) };
}

describe("B3: concurrent submissions", () => {
  const harnesses: Harness[] = [];
  const waits: number[] = [];
  after(async () => {
    for (const h of harnesses) await h.drop();
    if (waits.length > 0) {
      const sorted = [...waits].sort((a, b) => a - b);
      console.log(`#       concurrency: ${waits.length} submissions, wait p50 ${sorted[Math.floor(sorted.length / 2)]?.toFixed(1)}ms, p99 ${sorted[Math.floor(sorted.length * 0.99)]?.toFixed(1)}ms, max ${sorted[sorted.length - 1]?.toFixed(1)}ms`);
    }
  });

  test("X1. simultaneous orders spending the same balance cannot double-spend", pgOpt(), async () => {
    const { h, pg, ref } = await setup("x1_doublespend");
    harnesses.push(h);
    // 100 USDT funds exactly one order of 1 BTC at 100.
    await pg.executeAdmin(toRaw({ kind: "credit", userId: 1, asset: "USDT", amount: usdt(100) }));
    ref.credit(1, "USDT", usdt(100));

    const commands: Command[] = Array.from({ length: 8 }, () => ({
      kind: "place" as const, userId: 1, side: "buy" as const, price: at(100), quantity: btc(1),
    }));
    const submitted = await submitAll(pg, commands);
    waits.push(...submitted.map((s) => s.waitedMs));
    noFaults(submitted, "X1");

    const accepted = submitted.filter((s) => s.outcome.ok).length;
    assert.equal(accepted, 1, `exactly one order is affordable; ${accepted} were accepted`);
    for (const s of submitted) {
      if (!s.outcome.ok) assert.equal(s.outcome.code, "INSUFFICIENT_BALANCE");
    }
    const bal = await pg.balanceOf(1, "USDT");
    assert.equal(bal.available, 0n);
    assert.equal(bal.locked, usdt(100), "exactly one reservation, not eight");
    replayAccepted(ref, submitted);
    await compareToReference(pg, ref, "X1");
  });

  test("X2. simultaneous takers against one maker cannot double-fill it", pgOpt(), async () => {
    const { h, pg, ref } = await setup("x2_doublefill");
    harnesses.push(h);
    for (const c of [
      { kind: "credit" as const, userId: 1, asset: "BTC", amount: btc(1) },
      { kind: "credit" as const, userId: 2, asset: "USDT", amount: usdt(10_000) },
      { kind: "credit" as const, userId: 3, asset: "USDT", amount: usdt(10_000) },
      { kind: "place" as const, userId: 1, side: "sell" as const, price: at(100), quantity: btc(1) },
    ]) {
      const r = c.kind === "credit" ? await pg.executeAdmin(toRaw(c)) : await pg.execute(toRaw(c));
      assert.equal(r.ok, true);
      if (c.kind === "credit") ref.credit(c.userId, c.asset, c.amount); else ref.place(c.userId, c.side, c.price, c.quantity);
    }

    // Four takers, each wanting the whole maker.
    const submitted = await submitAll(pg, [2, 3, 2, 3].map((u) => ({
      kind: "place" as const, userId: u, side: "buy" as const, price: at(100), quantity: btc(1),
    })));
    waits.push(...submitted.map((s) => s.waitedMs));
    noFaults(submitted, "X2");

    const snap = await pg.snapshot();
    const fillsOnMaker = snap.trades.filter((t) => t.makerOrderId === 1);
    const filled = fillsOnMaker.reduce((a, t) => a + t.quantity, 0n);
    assert.equal(filled, btc(1), `maker 1 was filled for ${filled}, not exactly its 1 BTC`);
    assert.equal(snap.orders.find((o) => o.orderId === 1)?.status, "FILLED");
    assert.equal(await pg.balanceOf(1, "BTC").then((b) => b.locked), 0n, "the maker's reservation is fully released");
    replayAccepted(ref, submitted);
    await compareToReference(pg, ref, "X2");
  });

  test("X3. crossing placements against an EMPTY book never leave it crossed", pgOpt(), async () => {
    // This is the anomaly the global gate exists to prevent. Neither command
    // has a maker row to lock, so row locking alone cannot help.
    const { h, pg, ref } = await setup("x3_crossing");
    harnesses.push(h);
    for (const c of [
      { kind: "credit" as const, userId: 1, asset: "USDT", amount: usdt(10_000) },
      { kind: "credit" as const, userId: 2, asset: "BTC", amount: btc(10) },
    ]) { await pg.executeAdmin(toRaw(c)); ref.credit(c.userId, c.asset, c.amount); }

    const submitted = await submitAll(pg, [
      { kind: "place", userId: 1, side: "buy", price: at(110), quantity: btc(1) },
      { kind: "place", userId: 2, side: "sell", price: at(100), quantity: btc(1) },
    ]);
    waits.push(...submitted.map((s) => s.waitedMs));
    noFaults(submitted, "X3");
    assertGaplessSequences(submitted, 2);

    const bid = await pg.bestBid(), ask = await pg.bestAsk();
    assert.ok(bid === null || ask === null || bid < ask, `book is crossed: bid ${bid}, ask ${ask}`);
    // Whichever went first, the second must have matched it: one trade.
    const snap = await pg.snapshot();
    assert.equal(snap.trades.length, 1, "the second order must have executed against the first");
    assert.equal(snap.orders.filter((o) => o.openQty > 0n).length, 0, "nothing should still rest");
    replayAccepted(ref, submitted);
    await compareToReference(pg, ref, "X3");
  });

  test("X4. the gate is load-bearing: bypassing it produces the crossed book", pgOpt(), async () => {
    // Deliberately NOT using the exchange. Two raw transactions that read the
    // book and insert without taking the gate, which is what the design says
    // must never happen. This proves the gate is doing the work rather than
    // being decorative.
    const { h, pg } = await setup("x4_bypass");
    harnesses.push(h);
    await pg.executeAdmin(toRaw({ kind: "credit", userId: 1, asset: "USDT", amount: usdt(10_000) }));
    await pg.executeAdmin(toRaw({ kind: "credit", userId: 2, asset: "BTC", amount: btc(10) }));
    await h.db.query(`INSERT INTO transaction_log (transaction_seq, kind, user_id) VALUES (900, 'place', 1), (901, 'place', 2)`);

    const bypass = async (orderId: number, userId: number, side: "buy" | "sell", price: bigint, seq: number): Promise<string> =>
      h.db.transaction(async (client) => {
        // Read the opposing side, as matching would - but no gate.
        const opp = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM order_ WHERE side = $1 AND open_qty > 0
            AND ($1 = 'sell' AND price <= $2 OR $1 = 'buy' AND price >= $2)`,
          [side === "buy" ? "sell" : "buy", price.toString()]);
        await new Promise((r) => setTimeout(r, 60));   // widen the window
        await client.query(
          `INSERT INTO order_ (order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status, created_seq)
           VALUES ($1, $2, $3::order_side, $4, 100000000, 100000000, 0, 0, 'OPEN', $5)`,
          [orderId, userId, side, price.toString(), seq]);
        return `saw ${opp.rows[0]?.n} eligible makers`;
      });

    const [a, b] = await Promise.all([
      bypass(5001, 1, "buy", at(110), 900),
      bypass(5002, 2, "sell", at(100), 901),
    ]);
    const bid = await pg.bestBid(), ask = await pg.bestAsk();
    assert.ok(bid !== null && ask !== null && bid >= ask,
      `expected a crossed book from gate-bypassing writers, got bid ${bid} ask ${ask} (${a}; ${b})`);
    const failures = await pg.checkInvariants();
    assert.ok(failures.some((f) => f.startsWith("I6")),
      `the invariant scan must detect the crossed book, got ${j(failures)}`);
  });

  test("X5. a fill racing a cancellation yields exactly one of the two", pgOpt(), async () => {
    const { h, pg, ref } = await setup("x5_fill_cancel");
    harnesses.push(h);
    for (const c of [
      { kind: "credit" as const, userId: 1, asset: "BTC", amount: btc(1) },
      { kind: "credit" as const, userId: 2, asset: "USDT", amount: usdt(10_000) },
      { kind: "place" as const, userId: 1, side: "sell" as const, price: at(100), quantity: btc(1) },
    ]) {
      if (c.kind === "credit") { await pg.executeAdmin(toRaw(c)); ref.credit(c.userId, c.asset, c.amount); }
      else { await pg.execute(toRaw(c)); ref.place(c.userId, c.side, c.price, c.quantity); }
    }

    const submitted = await submitAll(pg, [
      { kind: "place", userId: 2, side: "buy", price: at(100), quantity: btc(1) },
      { kind: "cancel", userId: 1, orderId: 1 },
    ]);
    waits.push(...submitted.map((s) => s.waitedMs));
    noFaults(submitted, "X5");

    const order = await pg.orderOf(1);
    assert.ok(order?.status === "FILLED" || order?.status === "CANCELLED",
      `order 1 ended as ${order?.status}; one of the two must have won outright`);
    assert.equal(order.openQty, 0n);
    // Whichever lost, the maker's reservation is released exactly once.
    assert.equal((await pg.balanceOf(1, "BTC")).locked, 0n);
    assert.equal((await pg.balanceOf(1, "BTC")).available + (await pg.balanceOf(1, "BTC")).locked,
      order.status === "FILLED" ? 0n : btc(1));
    replayAccepted(ref, submitted);
    await compareToReference(pg, ref, "X5");
  });

  test("X6. concurrent administrative credits all land, supply exactly once each", pgOpt(), async () => {
    const { h, pg, ref } = await setup("x6_credits");
    harnesses.push(h);
    const commands: Command[] = [];
    for (let u = 1; u <= 5; u++) for (let k = 0; k < 4; k++) {
      commands.push({ kind: "credit", userId: u, asset: "USDT", amount: usdt(10) });
    }
    const submitted = await submitAll(pg, commands);
    waits.push(...submitted.map((s) => s.waitedMs));
    noFaults(submitted, "X6");
    assertGaplessSequences(submitted, commands.length);

    assert.equal(await pg.supplyOf("USDT"), usdt(200), "20 credits of 10 must total 200, not more or fewer");
    for (let u = 1; u <= 5; u++) assert.equal((await pg.balanceOf(u, "USDT")).available, usdt(40));
    const created = submitted.flatMap((s) => (s.outcome.ok ? [...s.outcome.transaction.createdAccounts] : []));
    assert.deepEqual([...created].sort((a, b) => a - b), [1, 2, 3, 4, 5], "each account is created exactly once");
    replayAccepted(ref, submitted);
    await compareToReference(pg, ref, "X6");
  });

  test("X7. a mixed concurrent workload agrees with the reference in serialisation order", pgOpt(), async () => {
    const { h, pg, ref } = await setup("x7_mixed");
    harnesses.push(h);
    const users = [1, 2, 3, 4];
    for (const u of users) {
      for (const [asset, amt] of [["BTC", btc(20)], ["USDT", usdt(5_000)]] as const) {
        await pg.executeAdmin(toRaw({ kind: "credit", userId: u, asset, amount: amt }));
        ref.credit(u, asset, amt);
      }
    }
    // Rest some depth sequentially, so the concurrent phase has makers.
    for (let i = 0; i < 8; i++) {
      const c: Command = { kind: "place", userId: users[i % users.length] as number, side: i % 2 === 0 ? "buy" : "sell", price: at(i % 2 === 0 ? 99 : 101), quantity: btc(0.5) };
      await pg.execute(toRaw(c));
      ref.place(c.userId, c.side as "buy" | "sell", c.price as bigint, c.quantity as bigint);
    }

    let seed = 0x5A1A >>> 0;
    const rnd = (): number => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 0x1_0000_0000; };
    const commands: Command[] = [];
    for (let i = 0; i < 40; i++) {
      const roll = rnd();
      if (roll < 0.2) commands.push({ kind: "cancel", userId: users[Math.floor(rnd() * users.length)] as number, orderId: 1 + Math.floor(rnd() * 8) });
      else commands.push({
        kind: "place", userId: users[Math.floor(rnd() * users.length)] as number,
        side: rnd() < 0.5 ? "buy" : "sell", price: at(98 + Math.floor(rnd() * 5)),
        quantity: BigInt(1 + Math.floor(rnd() * 4)) * btc(0.25),
      });
    }

    const submitted = await submitAll(pg, commands);
    waits.push(...submitted.map((s) => s.waitedMs));
    noFaults(submitted, "X7");

    // Sequences must be contiguous across the sequential prelude and this phase.
    const seqs = submitted.filter((s) => s.outcome.ok)
      .map((s) => (s.outcome as Extract<PgOutcome, { ok: true }>).transaction.transactionSeq)
      .sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => seqs[0] as number + i), "gapless");

    replayAccepted(ref, submitted);
    await compareToReference(pg, ref, "X7");
    const bid = await pg.bestBid(), ask = await pg.bestAsk();
    assert.ok(bid === null || ask === null || bid < ask, "book must not be crossed");
  });

  test("X8. rejected commands whose position matters are scheduled deliberately", pgOpt(), async () => {
    // A rejection's position in the serialisation order changes whether it IS
    // a rejection: an order affordable before a concurrent sibling commits is
    // unaffordable after. Rather than guess, this schedules the pair.
    const { h, pg, ref } = await setup("x8_schedule");
    harnesses.push(h);
    await pg.executeAdmin(toRaw({ kind: "credit", userId: 1, asset: "USDT", amount: usdt(150) }));
    ref.credit(1, "USDT", usdt(150));

    // Sequentially: the first takes 100, the second then cannot afford 100.
    const first = await pg.execute(toRaw({ kind: "place", userId: 1, side: "buy", price: at(100), quantity: btc(1) }));
    assert.equal(first.ok, true);
    const second = await pg.execute(toRaw({ kind: "place", userId: 1, side: "buy", price: at(100), quantity: btc(1) }));
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.code, "INSUFFICIENT_BALANCE");
    ref.place(1, "buy", at(100), btc(1));

    // The reference, replayed in that exact order, agrees - including that the
    // second is refused.
    const refSecond = ref.place(1, "buy", at(100), btc(1));
    assert.equal(refSecond.ok, false);
    if (!refSecond.ok) assert.equal(refSecond.code, "INSUFFICIENT_BALANCE");
    await compareToReference(pg, ref, "X8");
  });
});
