import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { createMarket, settle, type Market } from "../src/domain/units.js";
import { Accounts } from "../src/state/Accounts.js";
import { OrderStore } from "../src/state/OrderStore.js";
import { OrderBook } from "../src/state/OrderBook.js";

interface BookOp { readonly kind: string; readonly orderId: number }
import {
  plan, planCredit, prepare,
  type Counters, type PlanningState, type PlanResult, type ResolvedTransaction,
} from "../src/engine/Planner.js";
import type { TradingCommand, CreditBalanceCommand } from "../src/domain/validate.js";

// ═══ Fixtures ═══════════════════════════════════════════════════
//
// baseDecimals 8, quoteDecimals 6: 1e8 base units = 1 BTC, 1e6 quote units =
// 1 USDT. A price is quote units per WHOLE base unit, so 1e8 means 100
// USDT/BTC. Every expectation is hand-calculated from settle(p,q) = p*q/1e8.

const MARKET: Market = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const at = (n: number): bigint => usdt(n);

const ALICE = 1, BOB = 2, CAROL = 3;

interface Fixture extends PlanningState {
  counters: Counters;
  fund(userId: number, asset: string, amount: bigint): void;
  rest(userId: number, side: "buy" | "sell", price: bigint, qty: bigint): number;
  fingerprints(): string;
  apply(t: ResolvedTransaction, ctx: Parameters<typeof prepare>[2]): void;
}

function fixture(limits?: { maxBalance: bigint; maxSupply: bigint; maxRevision: number }): Fixture {
  const accounts = limits === undefined ? new Accounts(MARKET) : new Accounts(MARKET, limits);
  const store = new OrderStore(MARKET);
  const book = new OrderBook(MARKET, store);
  const f: Fixture = {
    accounts, store, book,
    counters: { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 },
    fund(userId, asset, amount) {
      const r = accounts.stageCredit({ userId, asset, amount });
      if (!r.ok) throw new Error(`fund: ${r.code} ${r.message}`);
      accounts.commit(r.staged);
      f.counters = { ...f.counters, nextTransactionSeq: f.counters.nextTransactionSeq + 1 };
    },
    /** Rests an order directly, bypassing the Planner, to build a scenario. */
    rest(userId, side, price, qty) {
      const asset = side === "buy" ? MARKET.quote : MARKET.base;
      const reserve = side === "buy" ? settle(MARKET, price, qty) : qty;
      const b = accounts.balanceOf(userId, asset);
      const bal = accounts.stageTrade([{ userId, asset, availableAfter: b.available - reserve, lockedAfter: b.locked + reserve }]);
      if (!bal.ok) throw new Error(`rest reserve: ${bal.code} ${bal.message}`);
      accounts.commit(bal.staged);
      const id = f.counters.nextOrderId;
      const s = store.stage([{
        orderId: id, userId, side, price, originalQty: qty, openQty: qty,
        executedQty: 0n, cancelledQty: 0n, status: "OPEN",
      }], []);
      if (!s.ok) throw new Error(`rest store: ${s.code} ${s.message}`);
      const bk = book.stage([{ kind: "insert", orderId: id, side, price, openQty: qty }], s.staged);
      if (!bk.ok) throw new Error(`rest book: ${bk.code} ${bk.message}`);
      store.commit(s.staged);
      book.commit(bk.staged);
      f.counters = {
        nextTransactionSeq: f.counters.nextTransactionSeq + 1,
        nextOrderId: id + 1,
        nextTradeId: f.counters.nextTradeId,
      };
      return id;
    },
    fingerprints() {
      return `A:${accounts.fingerprint()}\nS:${store.fingerprint()}\nB:${book.fingerprint()}`;
    },
    apply(t, ctx) {
      const p = prepare(f, t, ctx, f.counters);
      if (!p.ok) throw new Error(`prepare: ${p.stage}/${p.code} ${p.message}`);
      accounts.commit(p.prepared.stagedBalances);
      if (p.prepared.stagedOrders !== null) store.commit(p.prepared.stagedOrders);
      if (p.prepared.stagedBook !== null) book.commit(p.prepared.stagedBook);
      f.counters = t.countersAfter;
    },
  };
  return f;
}

/** Plans, asserting the authoritative state did not move. */
function planPure(f: Fixture, command: TradingCommand): PlanResult {
  const before = f.fingerprints();
  const result = plan(MARKET, f, command, f.counters);
  assert.equal(f.fingerprints(), before, "plan must not mutate authoritative state");
  return result;
}

function accepted(f: Fixture, command: TradingCommand): { t: ResolvedTransaction; ctx: Parameters<typeof prepare>[2] } {
  const r = planPure(f, command);
  if (!r.ok) assert.fail(`expected acceptance, got ${r.fault ? "FAULT " : ""}${r.code}: ${r.message}`);
  const net = new Map<string, bigint>();
  for (const u of r.transaction.balanceUpdates) {
    const b = f.accounts.balanceOf(u.userId, u.asset);
    net.set(u.asset, (net.get(u.asset) ?? 0n) + (u.availableAfter + u.lockedAfter) - (b.available + b.locked));
  }
  for (const [asset, delta] of net) assert.equal(delta, 0n, `plan must conserve ${asset}`);
  return { t: r.transaction, ctx: r.context };
}

function rejected(f: Fixture, command: TradingCommand, code: string): void {
  const r = planPure(f, command);
  assert.equal(r.ok, false, `expected rejection ${code}`);
  if (!r.ok) {
    assert.equal(r.fault, false, `${code} must be a business rejection, not an internal fault`);
    assert.equal(r.code, code);
  }
}

const place = (userId: number, side: "buy" | "sell", price: bigint, quantity: bigint): TradingCommand =>
  ({ kind: "place", userId, side, price, quantity });
const cancelCmd = (userId: number, orderId: number): TradingCommand => ({ kind: "cancel", userId, orderId });
const credit = (userId: number, asset: string, amount: bigint): CreditBalanceCommand =>
  ({ kind: "credit", userId, asset, amount });

/**
 * The post-transaction balance, whether or not the plan emitted an update.
 *
 * The overlay omits accounts whose balance did not actually change, and in a
 * self-trade a whole asset leg can net out exactly - the taker pays itself and
 * is paid, so the quote side ends where it began and is correctly absent.
 */
function balEither(f: Fixture, t: ResolvedTransaction, userId: number, asset: string): { available: bigint; locked: bigint } {
  const u = t.balanceUpdates.find((x) => x.userId === userId && x.asset === asset);
  if (u !== undefined) return { available: u.availableAfter, locked: u.lockedAfter };
  const b = f.accounts.balanceOf(userId, asset);
  return { available: b.available, locked: b.locked };
}

function netsOut(t: ResolvedTransaction, userId: number, asset: string): boolean {
  return t.balanceUpdates.find((x) => x.userId === userId && x.asset === asset) === undefined;
}

function bal(t: ResolvedTransaction, userId: number, asset: string): { available: bigint; locked: bigint } {
  const u = t.balanceUpdates.find((x) => x.userId === userId && x.asset === asset);
  if (u === undefined) assert.fail(`no balance update for user ${userId} ${asset}`);
  return { available: u.availableAfter, locked: u.lockedAfter };
}

// ═══ 1-4. Purity and determinism ════════════════════════════════

describe("Planner: purity", () => {
  test("1. a fully-filling place leaves every fingerprint unchanged", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const before = f.fingerprints();
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(t.executedQty, btc(1));
    assert.equal(f.fingerprints(), before);
  });

  test("2. a rejected command leaves every fingerprint unchanged", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1));
    const before = f.fingerprints();
    rejected(f, place(ALICE, "buy", at(100), btc(1)), "INSUFFICIENT_BALANCE");
    assert.equal(f.fingerprints(), before);
  });

  test("3. planning a cancel leaves every fingerprint unchanged", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(1));
    const before = f.fingerprints();
    accepted(f, cancelCmd(ALICE, id));
    assert.equal(f.fingerprints(), before);
  });

  test("4. planning the same command twice yields an identical transaction", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(BOB, "sell", at(101), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const cmd = place(ALICE, "buy", at(101), btc(1.5));
    const a = accepted(f, cmd).t;
    const b = accepted(f, cmd).t;
    const show = (t: ResolvedTransaction): string => JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    assert.equal(show(a), show(b));
  });
});

// ═══ 5-7. Reserve before matching ═══════════════════════════════

describe("Planner: reserve before matching", () => {
  test("5. an underfunded buy is rejected even though the book could fill it", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(99.99));
    rejected(f, place(ALICE, "buy", at(100), btc(1)), "INSUFFICIENT_BALANCE");
  });

  test("6. an underfunded sell is rejected", () => {
    const f = fixture();
    f.fund(ALICE, "BTC", btc(0.9999));
    rejected(f, place(ALICE, "sell", at(100), btc(1)), "INSUFFICIENT_BALANCE");
  });

  test("7. a buy reserves its own limit price, not the market price", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(110), btc(1)));
    assert.equal(bal(t, ALICE, "USDT").locked, usdt(110));
    assert.equal(bal(t, ALICE, "USDT").available, usdt(1_000) - usdt(110));
  });
});

// ═══ 8-11. Crossing, checked before traversal ═══════════════════

describe("Planner: crossing", () => {
  test("8. a non-crossing buy never walks the book", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    (f.book as unknown as { walk: () => never }).walk = () => {
      throw new Error("walk() was called for an order that does not cross");
    };
    const { t } = accepted(f, place(ALICE, "buy", at(99), btc(1)));
    assert.equal(t.trades.length, 0);
    assert.equal(t.restingQty, btc(1));
  });

  test("9. an empty book rests the whole order", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(t.trades.length, 0);
    assert.equal(t.executedQty, 0n);
    assert.equal(t.restingQty, btc(1));
    assert.equal(t.acceptedOrder?.status, "OPEN");
  });

  test("10. a buy at exactly the best ask crosses", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(t.trades.length, 1);
    assert.equal(t.trades[0]?.price, at(100));
  });

  test("11. a sell at exactly the best bid crosses", () => {
    const f = fixture();
    f.fund(BOB, "USDT", usdt(1_000));
    f.rest(BOB, "buy", at(100), btc(1));
    f.fund(ALICE, "BTC", btc(10));
    const { t } = accepted(f, place(ALICE, "sell", at(100), btc(1)));
    assert.equal(t.trades.length, 1);
    assert.equal(t.trades[0]?.price, at(100));
  });
});

// ═══ 12-15. Maker-price execution, over-reservation refunds ═════

describe("Planner: maker-price execution", () => {
  test("12. a buy above the ask executes at the ASK and is refunded the difference", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(110), btc(1)));
    assert.equal(t.trades[0]?.price, at(100));
    assert.equal(t.trades[0]?.quoteAmount, usdt(100));
    assert.equal(t.overReservationRefund, usdt(10));
    assert.equal(bal(t, ALICE, "USDT").locked, 0n);
    assert.equal(bal(t, ALICE, "USDT").available, usdt(1_000) - usdt(100));
    assert.equal(bal(t, ALICE, "BTC").available, btc(1));
    assert.equal(bal(t, BOB, "USDT").available, usdt(100));
    assert.equal(bal(t, BOB, "BTC").locked, 0n);
  });

  test("13. a sell below the bid gets a BETTER PRICE, which is not a refund", () => {
    const f = fixture();
    f.fund(BOB, "USDT", usdt(1_000));
    f.rest(BOB, "buy", at(100), btc(1));
    f.fund(ALICE, "BTC", btc(10));
    const { t } = accepted(f, place(ALICE, "sell", at(90), btc(1)));
    assert.equal(t.trades[0]?.price, at(100));
    // Alice receives 100, not 90 - but she reserved base, which is exact at
    // any price, so nothing was over-reserved and nothing is refunded.
    assert.equal(t.overReservationRefund, 0n);
    assert.equal(bal(t, ALICE, "USDT").available, usdt(100));
    assert.equal(bal(t, ALICE, "BTC").available, btc(9));
    assert.equal(bal(t, ALICE, "BTC").locked, 0n);
  });

  test("14. a partial fill refunds only the executed portion's over-reservation", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(0.5));
    f.fund(ALICE, "USDT", usdt(1_000));
    // Reserve settle(110,1)=110. Fill 0.5 at 100 -> pay 50.
    // Reserved for the executed half: settle(110,0.5)=55. Refund 5.
    // Still locked for the resting half: settle(110,0.5)=55.
    const { t } = accepted(f, place(ALICE, "buy", at(110), btc(1)));
    assert.equal(t.executedQty, btc(0.5));
    assert.equal(t.restingQty, btc(0.5));
    assert.equal(t.overReservationRefund, usdt(5));
    assert.equal(bal(t, ALICE, "USDT").locked, usdt(55));
    assert.equal(bal(t, ALICE, "USDT").available, usdt(1_000) - usdt(110) + usdt(5));
  });

  test("15. a sweep pays each maker their own price", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.fund(CAROL, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(CAROL, "sell", at(102), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(105), btc(2)));
    assert.deepEqual(t.trades.map((x) => x.price), [at(100), at(102)]);
    assert.deepEqual(t.trades.map((x) => x.quoteAmount), [usdt(100), usdt(102)]);
    assert.equal(t.overReservationRefund, usdt(8));
    assert.equal(bal(t, ALICE, "USDT").available, usdt(1_000) - usdt(202));
    assert.equal(bal(t, ALICE, "USDT").locked, 0n);
    assert.equal(bal(t, BOB, "USDT").available, usdt(100));
    assert.equal(bal(t, CAROL, "USDT").available, usdt(102));
  });
});

// ═══ 16-18. Fills, resting, maker lifecycle ═════════════════════

describe("Planner: fills and resting", () => {
  test("16. a buy larger than the book rests the remainder", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(3)));
    assert.equal(t.executedQty, btc(1));
    assert.equal(t.restingQty, btc(2));
    assert.equal(t.acceptedOrder?.status, "PARTIALLY_FILLED");
    assert.equal(t.acceptedOrder?.openQty, btc(2));
    assert.equal(t.acceptedOrder?.executedQty, btc(1));
    assert.equal(t.acceptedOrder?.originalQty, btc(3));
    assert.equal(bal(t, ALICE, "USDT").locked, usdt(200));
    assert.deepEqual(t.bookOperations.at(-1), { kind: "insert", orderId: t.acceptedOrder?.orderId, side: "buy", price: at(100), openQty: btc(2) });
  });

  test("17. a partially-filled maker is reduced, not removed", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    const makerId = f.rest(BOB, "sell", at(100), btc(2));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(0.5)));
    assert.deepEqual([...t.orderUpdates], [{
      orderId: makerId, executedQty: btc(0.5), openQty: btc(1.5), cancelledQty: 0n, status: "PARTIALLY_FILLED",
    }]);
    assert.deepEqual([...t.bookOperations], [{ kind: "reduce", orderId: makerId, openQtyAfter: btc(1.5) }]);
  });

  test("18. a fully-filled maker is removed", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    const makerId = f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(t.orderUpdates[0]?.status, "FILLED");
    assert.equal(t.orderUpdates[0]?.openQty, 0n);
    assert.deepEqual(t.bookOperations[0], { kind: "remove", orderId: makerId });
  });
});

// ═══ 19-20. Priority and the overlay ════════════════════════════

describe("Planner: priority and the overlay", () => {
  test("19. two makers at one price fill in arrival order", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.fund(CAROL, "BTC", btc(10));
    const first = f.rest(BOB, "sell", at(100), btc(1));
    const second = f.rest(CAROL, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(100), btc(1.5)));
    assert.deepEqual(t.trades.map((x) => x.makerOrderId), [first, second]);
    assert.deepEqual(t.trades.map((x) => x.quantity), [btc(1), btc(0.5)]);
  });

  test("20. two fills against the SAME maker accumulate, they do not overwrite", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(BOB, "sell", at(101), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(101), btc(2)));
    assert.equal(t.trades.length, 2);
    assert.equal(bal(t, BOB, "USDT").available, usdt(201));
    assert.equal(bal(t, BOB, "BTC").locked, 0n);
    assert.equal(bal(t, BOB, "BTC").available, btc(8));
  });
});

// ═══ 21-25. SELF-TRADING IS PERMITTED (review 10 part 1.1) ══════
//
// An earlier version rejected self-trades. That was an unapproved product
// change: Stage A permits them. These replace the rejection tests.

describe("Planner: self-trading is permitted", () => {
  test("21. the reviewer's worked example, to the unit", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    f.fund(ALICE, "BTC", btc(2));
    f.rest(ALICE, "sell", at(90), btc(2));          // 2 BTC locked behind a sell at 90
    assert.equal(f.accounts.balanceOf(ALICE, "BTC").locked, btc(2));

    const { t, ctx } = accepted(f, place(ALICE, "buy", at(110), btc(5)));

    // Execution: 2 BTC at 90. Remaining buy: 3 BTC at 110.
    assert.equal(t.executedQty, btc(2));
    assert.equal(t.restingQty, btc(3));
    assert.equal(t.trades.length, 1);
    assert.equal(t.trades[0]?.price, at(90));
    assert.equal(t.trades[0]?.buyerUserId, ALICE);
    assert.equal(t.trades[0]?.sellerUserId, ALICE);

    // Reserve settle(110,5) = 550. Pay settle(90,2) = 180.
    // Refund settle(110,2) - 180 = 220 - 180 = 40.
    // Available: 1000 - 550 + 180(received as seller) + 40(refund) = 670.
    // Locked:    550 - 180 - 40 = 330  == settle(110,3).
    assert.equal(t.overReservationRefund, usdt(40));
    assert.equal(bal(t, ALICE, "USDT").available, usdt(670));
    assert.equal(bal(t, ALICE, "USDT").locked, usdt(330));
    assert.equal(bal(t, ALICE, "BTC").available, btc(2));
    assert.equal(bal(t, ALICE, "BTC").locked, 0n);

    // And it actually applies.
    f.apply(t, ctx);
    assert.equal(f.accounts.balanceOf(ALICE, "USDT").available, usdt(670));
    assert.equal(f.accounts.balanceOf(ALICE, "USDT").locked, usdt(330));
    assert.equal(f.accounts.balanceOf(ALICE, "BTC").available, btc(2));
    assert.equal(f.accounts.balanceOf(ALICE, "BTC").locked, 0n);
    assert.deepEqual(f.accounts.checkInvariants(), []);
    assert.deepEqual(f.book.checkInvariants({ crossComponent: true }), []);
  });

  test("22. a fully executed self-trade, buy taker", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(500));
    f.fund(ALICE, "BTC", btc(1));
    f.rest(ALICE, "sell", at(100), btc(1));
    const { t, ctx } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(t.executedQty, btc(1));
    assert.equal(t.restingQty, 0n);
    // Alice reserves 100, pays herself 100 and is paid 100. The quote leg
    // therefore ends exactly where it began (500/0) and is correctly absent
    // from the updates - omitting an unchanged balance is deliberate.
    assert.ok(netsOut(t, ALICE, "USDT"), "the quote leg of a full self-trade nets out");
    assert.equal(balEither(f, t, ALICE, "USDT").available, usdt(500));
    assert.equal(balEither(f, t, ALICE, "USDT").locked, 0n);
    // The base leg does move: 1 BTC goes from locked to available.
    assert.equal(bal(t, ALICE, "BTC").available, btc(1));
    assert.equal(bal(t, ALICE, "BTC").locked, 0n);
    f.apply(t, ctx);
    assert.deepEqual(f.accounts.checkInvariants(), []);
    assert.equal(f.book.size, 0);
  });

  test("23. a partially executed self-trade with a resting taker remainder, SELL taker", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    f.fund(ALICE, "BTC", btc(5));
    f.rest(ALICE, "buy", at(100), btc(1));          // locks settle(100,1) = 100 USDT
    const { t, ctx } = accepted(f, place(ALICE, "sell", at(100), btc(3)));
    assert.equal(t.executedQty, btc(1));
    assert.equal(t.restingQty, btc(2));
    assert.equal(t.overReservationRefund, 0n, "a sell taker never over-reserves");
    // Quote: 900 available + 100 locked; the fill releases the 100 locked back
    // to the same account as proceeds -> 1000 available, 0 locked.
    assert.equal(bal(t, ALICE, "USDT").available, usdt(1_000));
    assert.equal(bal(t, ALICE, "USDT").locked, 0n);
    // Base: 5 available, reserve 3 -> 2/3. The sold BTC leaves LOCKED and the
    // bought BTC arrives in AVAILABLE, so it is 3 available and 2 locked, not
    // 2 and 2 - the two legs do not cancel because they touch different sides.
    assert.equal(bal(t, ALICE, "BTC").available, btc(3));
    assert.equal(bal(t, ALICE, "BTC").locked, btc(2));
    assert.equal(bal(t, ALICE, "BTC").available + bal(t, ALICE, "BTC").locked, btc(5));
    f.apply(t, ctx);
    assert.deepEqual(f.accounts.checkInvariants(), []);
    assert.deepEqual(f.store.checkInvariants(), []);
  });

  test("24. a sweep across self-owned AND another user's resting orders", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    f.fund(ALICE, "BTC", btc(2));
    f.fund(BOB, "BTC", btc(2));
    const ownAsk = f.rest(ALICE, "sell", at(100), btc(1));     // best
    const bobAsk = f.rest(BOB, "sell", at(102), btc(1));
    const { t, ctx } = accepted(f, place(ALICE, "buy", at(105), btc(2)));

    assert.deepEqual(t.trades.map((x) => x.makerOrderId), [ownAsk, bobAsk]);
    assert.deepEqual(t.trades.map((x) => x.sellerUserId), [ALICE, BOB]);
    // Reserve settle(105,2)=210. Pay 100 (to self) + 102 (to Bob) = 202.
    // Refund settle(105,2) - 202 = 210 - 202 = 8.
    // Alice quote: 1000 - 210 + 100(own sale) + 8 = 898. Locked 0.
    assert.equal(t.overReservationRefund, usdt(8));
    assert.equal(bal(t, ALICE, "USDT").available, usdt(898));
    assert.equal(bal(t, ALICE, "USDT").locked, 0n);
    // Alice started with 2 BTC, locked 1 behind her own ask, bought that 1
    // back from herself and 1 more from Bob: 3 available, nothing locked.
    assert.equal(bal(t, ALICE, "BTC").available, btc(3));
    assert.equal(bal(t, ALICE, "BTC").locked, 0n);
    assert.equal(bal(t, BOB, "USDT").available, usdt(102));
    assert.equal(bal(t, BOB, "BTC").locked, 0n);
    f.apply(t, ctx);
    assert.deepEqual(f.accounts.checkInvariants(), []);
    assert.deepEqual(f.book.checkInvariants({ crossComponent: true }), []);
  });

  test("25. an unrelated reservation on the same account is left alone", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    f.fund(ALICE, "BTC", btc(5));
    const faraway = f.rest(ALICE, "buy", at(50), btc(1));   // locks 50, never crosses
    f.rest(ALICE, "sell", at(100), btc(1));                 // locks 1 BTC
    const { t, ctx } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(t.executedQty, btc(1));
    // The quote leg nets out again, so there is no update - and that is the
    // strongest form of the assertion: the 50 locked behind the far-away buy
    // was never touched, not even transiently rewritten to the same value.
    assert.ok(netsOut(t, ALICE, "USDT"), "the unrelated reservation is not rewritten");
    assert.equal(balEither(f, t, ALICE, "USDT").locked, usdt(50));
    assert.equal(balEither(f, t, ALICE, "USDT").available, usdt(950));
    f.apply(t, ctx);
    assert.equal(f.store.view(faraway)?.openQty, btc(1), "the unrelated order is still open");
    assert.equal(f.accounts.balanceOf(ALICE, "USDT").locked, usdt(50));
    assert.deepEqual(f.accounts.checkInvariants(), []);
  });
});

// ═══ 26-28. Cancellation ════════════════════════════════════════

describe("Planner: cancellation", () => {
  test("26. cancelling a resting buy releases exactly its reserve", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(2));
    const { t } = accepted(f, cancelCmd(ALICE, id));
    assert.equal(bal(t, ALICE, "USDT").locked, 0n);
    assert.equal(bal(t, ALICE, "USDT").available, usdt(1_000));
    assert.deepEqual([...t.orderUpdates], [{ orderId: id, executedQty: 0n, openQty: 0n, cancelledQty: btc(2), status: "CANCELLED" }]);
    assert.deepEqual([...t.bookOperations], [{ kind: "remove", orderId: id }]);
    assert.equal(t.acceptedOrder, null, "a cancel creates no order");
  });

  test("27. cancelling another user's order is refused", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(1));
    rejected(f, cancelCmd(BOB, id), "NOT_ORDER_OWNER");
    rejected(f, cancelCmd(BOB, 9_999), "UNKNOWN_ORDER");
    // The messages match, but the CODES differ and are externally visible, so
    // this is not a confidentiality guarantee - only a cosmetic one.
  });

  test("28. an order with nothing open cannot be cancelled", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    const makerId = f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t, ctx } = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    f.apply(t, ctx);
    assert.equal(f.store.view(makerId)?.status, "FILLED");
    rejected(f, cancelCmd(BOB, makerId), "ORDER_NOT_CANCELLABLE");
  });
});

// ═══ 29-33. Review 10 regressions ═══════════════════════════════

describe("Planner: review 10 regressions", () => {
  test("29. a stale plan cannot be prepared", () => {
    const f = fixture();
    f.fund(7, "USDT", usdt(1_000));
    const o1 = f.rest(7, "buy", at(100), btc(1));            // locks 100
    assert.equal(f.accounts.balanceOf(7, "USDT").locked, usdt(100));

    // Plan order #2 against this state, but do not prepare it yet.
    const second = accepted(f, place(7, "buy", at(100), btc(1)));

    // Cancel #1 and APPLY it. Order #2's plan is now stale.
    const cancellation = accepted(f, cancelCmd(7, o1));
    f.apply(cancellation.t, cancellation.ctx);
    assert.equal(f.accounts.balanceOf(7, "USDT").locked, 0n);

    const stale = prepare(f, second.t, second.ctx, f.counters);
    assert.equal(stale.ok, false, "the stale plan must be refused");
    if (!stale.ok) {
      assert.equal(stale.stage, "context");
      assert.equal(stale.code, "STALE_PLAN");
    }
    // Without the gate this staged and committed, leaving 200 locked behind
    // orders requiring 0 - conserving perfectly and still false.
    assert.equal(f.accounts.balanceOf(7, "USDT").locked, 0n);
  });

  test("30. a base-denominated sell reserve is not compared to a quote bound", () => {
    // The reviewer's market: baseDecimals 18, so maxNotional (9e17, quote) is
    // SMALLER than maxAlignedQuantity (1e18, base). Comparing them rejected a
    // perfectly funded sell.
    const M = createMarket({
      base: "B", quote: "Q", baseDecimals: 18, quoteDecimals: 6,
      tickSize: 300_000_000_000_000_000n, lotSize: 10n,
    });
    assert.equal(M.maxAlignedPrice, 900_000_000_000_000_000n);
    assert.equal(M.maxAlignedQuantity, 1_000_000_000_000_000_000n);
    assert.equal(M.maxNotional, 900_000_000_000_000_000n);
    assert.ok(M.maxAlignedQuantity > M.maxNotional, "base quantity exceeds the quote bound in this market");

    const accounts = new Accounts(M);
    const store = new OrderStore(M);
    const book = new OrderBook(M, store);
    const state = { accounts, store, book };
    const c = accounts.stageCredit({ userId: 1, asset: "B", amount: 10n ** 18n });
    assert.equal(c.ok, true);
    if (c.ok) accounts.commit(c.staged);

    const r = plan(M, state, { kind: "place", userId: 1, side: "sell", price: M.maxAlignedPrice, quantity: 10n ** 18n },
      { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });
    assert.equal(r.ok, true, "a funded sell of the maximum quantity must be accepted");
    if (r.ok) assert.equal(r.transaction.restingQty, 10n ** 18n);
  });

  test("31. the resolved transaction is DEEPLY immutable", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const { t } = accepted(f, place(ALICE, "buy", at(110), btc(2)));

    const snapshot = JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const attempts: Array<() => void> = [
      () => { (t as { kind: string }).kind = "cancel"; },
      () => { (t.balanceUpdates[0] as { availableAfter: bigint }).availableAfter = usdt(999_999); },
      () => { (t.acceptedOrder as unknown as { openQty: bigint }).openQty = btc(500); },
      () => { (t.trades[0] as unknown as { quoteAmount: bigint }).quoteAmount = 0n; },
      () => { (t.orderUpdates[0] as unknown as { status: string }).status = "OPEN"; },
      () => { (t.bookOperations as unknown as BookOp[]).push({ kind: "remove", orderId: 1 }); },
      () => { (t.countersAfter as { nextOrderId: number }).nextOrderId = 10_000; },
    ];
    let threw = 0;
    for (const attempt of attempts) { try { attempt(); } catch { threw++; } }
    assert.equal(
      JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), snapshot,
      "nothing in the transaction may change by assignment",
    );
    assert.ok(threw >= 1, "frozen objects should throw on assignment in strict mode");
  });

  test("32. a staging token cannot be paired with another batch's records", () => {
    // The book now takes the TOKEN only and reads its records from OrderStore,
    // so the mismatch has no way to be expressed. TypeScript rejects the old
    // wrapper shape outright; at runtime a foreign object is refused too.
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const a = f.store.stage([{ orderId: 101, userId: ALICE, side: "buy", price: at(100), originalQty: btc(1), openQty: btc(1), executedQty: 0n, cancelledQty: 0n, status: "OPEN" }], []);
    const b = f.store.stage([{ orderId: 202, userId: ALICE, side: "buy", price: at(100), originalQty: btc(1), openQty: btc(1), executedQty: 0n, cancelledQty: 0n, status: "OPEN" }], []);
    assert.equal(a.ok && b.ok, true);
    if (!a.ok || !b.ok) return;

    const frankenstein = { ok: true, staged: a.staged, recordsAfter: b.recordsAfter } as unknown as Parameters<OrderBook["stage"]>[1];
    const r = f.book.stage([{ kind: "insert", orderId: 202, side: "buy", price: at(100), openQty: btc(1) }], frankenstein);
    assert.equal(r.ok, false, "a fabricated wrapper is not a token");
    if (!r.ok) assert.equal(r.code, "FOREIGN_STORE_BATCH");

    // With the REAL token for batch A, the op for 202 has no projected record.
    const honest = f.book.stage([{ kind: "insert", orderId: 202, side: "buy", price: at(100), openQty: btc(1) }], a.staged);
    assert.equal(honest.ok, false);
    if (!honest.ok) assert.equal(honest.code, "NO_PROJECTED_RECORD");
  });

  test("33. hasCommitted reports completed writes, not mere consumption", () => {
    const f = fixture();
    const s = f.store.stage([{ orderId: 1, userId: ALICE, side: "buy", price: at(100), originalQty: btc(1), openQty: btc(1), executedQty: 0n, cancelledQty: 0n, status: "OPEN" }], []);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    assert.equal(f.store.hasCommitted(s.staged), false, "staged but not committed");
    f.store.commit(s.staged);
    assert.equal(f.store.hasCommitted(s.staged), true, "writes finished");
    // A second commit is refused by consumption, which is a separate flag.
    assert.throws(() => f.store.commit(s.staged));
  });
});

// ═══ 34-37. Counters, credit, unknown accounts ══════════════════

describe("Planner: counters and administration", () => {
  test("34. counter allocation follows the stated rules", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(BOB, "sell", at(101), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const before = f.counters;

    // A placement with two fills: one transaction, one order id, two trade ids.
    const { t } = accepted(f, place(ALICE, "buy", at(101), btc(2)));
    assert.equal(t.transactionSeq, before.nextTransactionSeq);
    assert.equal(t.expectedPredecessorSeq, before.nextTransactionSeq - 1);
    assert.equal(t.acceptedOrder?.orderId, before.nextOrderId);
    assert.deepEqual(t.trades.map((x) => x.tradeId), [before.nextTradeId, before.nextTradeId + 1]);
    assert.deepEqual(t.countersAfter, {
      nextTransactionSeq: before.nextTransactionSeq + 1,
      nextOrderId: before.nextOrderId + 1,
      nextTradeId: before.nextTradeId + 2,
    });
  });

  test("35. a cancellation consumes a transaction sequence and nothing else", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(1));
    const before = f.counters;
    const { t } = accepted(f, cancelCmd(ALICE, id));
    assert.deepEqual(t.countersAfter, {
      nextTransactionSeq: before.nextTransactionSeq + 1,
      nextOrderId: before.nextOrderId,
      nextTradeId: before.nextTradeId,
    });
  });

  test("36. a credit consumes a transaction sequence, creates the account, and agrees on re-staging", () => {
    const f = fixture();
    const before = f.counters;
    const r = planCredit(f, credit(ALICE, "USDT", usdt(500)), before);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    const t = r.transaction;
    assert.equal(t.kind, "credit");
    assert.deepEqual([...t.createdAccounts], [ALICE]);
    assert.deepEqual([...t.supplyUpdates], [{ asset: "USDT", supplyAfter: usdt(500) }]);
    assert.deepEqual([...t.balanceUpdates], [{ userId: ALICE, asset: "USDT", availableAfter: usdt(500), lockedAfter: 0n }]);
    assert.equal(t.acceptedOrder, null);
    assert.deepEqual(t.countersAfter, {
      nextTransactionSeq: before.nextTransactionSeq + 1,
      nextOrderId: before.nextOrderId,
      nextTradeId: before.nextTradeId,
    });
    f.apply(t, r.context);
    assert.equal(f.accounts.balanceOf(ALICE, "USDT").available, usdt(500));
    assert.equal(f.accounts.supplyOf("USDT"), usdt(500));
    assert.deepEqual(f.accounts.checkInvariants(), []);
  });

  test("37. an account that does not exist cannot place an order", () => {
    const f = fixture();
    rejected(f, place(99, "buy", at(100), btc(1)), "UNKNOWN_ACCOUNT");
  });

  test("38. a plan that would push a maker past the balance limit is rejected", () => {
    const f = fixture({ maxBalance: usdt(150), maxSupply: usdt(100_000), maxRevision: Number.MAX_SAFE_INTEGER });
    f.fund(BOB, "BTC", btc(1));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(BOB, "USDT", usdt(100));
    f.fund(ALICE, "USDT", usdt(100));
    rejected(f, place(ALICE, "buy", at(100), btc(1)), "BALANCE_LIMIT_EXCEEDED");
  });

  test("39. counter exhaustion is rejected, not overflowed", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const r = plan(MARKET, f, place(ALICE, "buy", at(100), btc(1)),
      { nextTransactionSeq: Number.MAX_SAFE_INTEGER, nextOrderId: 1, nextTradeId: 1 });
    assert.equal(r.ok, false);
    if (!r.ok) { assert.equal(r.fault, false); assert.equal(r.code, "COUNTER_EXHAUSTED"); }
  });
});

// ═══ 40. Randomized soak ════════════════════════════════════════

describe("Planner: randomized soak", () => {
  test("40. invariants, conservation and reservations hold across thousands of transactions", () => {
    const f = fixture();
    const users = [ALICE, BOB, CAROL, 4, 5];
    const credited = new Map<string, bigint>();
    for (const u of users) {
      for (const [asset, amount] of [["BTC", btc(50)], ["USDT", usdt(100_000)]] as const) {
        f.fund(u, asset, amount);
        credited.set(asset, (credited.get(asset) ?? 0n) + amount);
      }
    }

    let seed = 0xC0FFEE >>> 0;
    const rnd = (): number => {
      seed ^= seed << 13; seed >>>= 0;
      seed ^= seed >>> 17;
      seed ^= seed << 5;  seed >>>= 0;
      return seed / 0x1_0000_0000;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;

    const totals = (): Map<string, bigint> => {
      const t = new Map<string, bigint>();
      for (const u of f.accounts.knownAccounts()) {
        for (const asset of ["BTC", "USDT"]) {
          const b = f.accounts.balanceOf(u, asset);
          t.set(asset, (t.get(asset) ?? 0n) + b.available + b.locked);
        }
      }
      return t;
    };

    /**
     * Review 10 made this mandatory: conservation alone never checked that the
     * locked amounts correspond to anything. Reconstruct every account's
     * required reservation from its OWN open orders and compare.
     */
    const checkReservations = (where: string): void => {
      const needBase = new Map<number, bigint>();
      const needQuote = new Map<number, bigint>();
      for (let id = 1; id < f.counters.nextOrderId; id++) {
        const o = f.store.view(id);
        if (o === undefined || o.openQty === 0n) continue;
        if (o.side === "sell") needBase.set(o.userId, (needBase.get(o.userId) ?? 0n) + o.openQty);
        else needQuote.set(o.userId, (needQuote.get(o.userId) ?? 0n) + settle(MARKET, o.price, o.openQty));
      }
      for (const u of f.accounts.knownAccounts()) {
        assert.equal(f.accounts.balanceOf(u, "BTC").locked, needBase.get(u) ?? 0n,
          `${where}: user ${u}'s locked BTC must equal the open quantity of its active sells`);
        assert.equal(f.accounts.balanceOf(u, "USDT").locked, needQuote.get(u) ?? 0n,
          `${where}: user ${u}'s locked USDT must equal the exact reservations of its active buys`);
      }
    };

    /** The committed book must never be crossed. */
    const checkUncrossed = (where: string): void => {
      const bid = f.book.bestBid(), ask = f.book.bestAsk();
      if (bid !== null && ask !== null) {
        assert.ok(bid < ask, `${where}: book is crossed (bid ${bid} >= ask ${ask})`);
      }
    };

    const before = totals();
    checkReservations("initial");

    const seen = new Map<string, number>();
    const count = (code: string): void => { seen.set(code, (seen.get(code) ?? 0) + 1); };
    let committed = 0, selfTrades = 0, sweeps = 0, refunds = 0, fills = 0;

    for (let i = 0; i < 4_000; i++) {
      let command: TradingCommand;
      if (rnd() < 0.3) {
        const o = f.store.view(1 + Math.floor(rnd() * Math.max(1, f.counters.nextOrderId - 1)));
        if (o === undefined) { count("no-such-order"); continue; }
        command = cancelCmd(o.userId, o.orderId);
      } else {
        const p = at(95 + Math.floor(rnd() * 11));
        const q = BigInt(1 + Math.floor(rnd() * 20)) * btc(0.05);
        command = place(pick(users), rnd() < 0.5 ? "buy" : "sell", p, q);
      }

      const fpBefore = f.fingerprints();
      const r = plan(MARKET, f, command, f.counters);
      assert.equal(f.fingerprints(), fpBefore, `plan mutated state at iteration ${i}`);
      if (!r.ok) {
        assert.equal(r.fault, false, `iteration ${i}: internal fault ${r.code}: ${r.message}`);
        count(r.code);
        continue;
      }

      const prepared = prepare(f, r.transaction, r.context, f.counters);
      if (!prepared.ok) {
        assert.fail(`iteration ${i}: plan accepted but ${prepared.stage} refused it with ${prepared.code}: ${prepared.message}`);
      }
      f.accounts.commit(prepared.prepared.stagedBalances);
      if (prepared.prepared.stagedOrders !== null) f.store.commit(prepared.prepared.stagedOrders);
      if (prepared.prepared.stagedBook !== null) f.book.commit(prepared.prepared.stagedBook);
      f.counters = r.transaction.countersAfter;
      committed++;

      const t = r.transaction;
      fills += t.trades.length;
      if (t.trades.length > 1) sweeps++;
      if (t.overReservationRefund > 0n) refunds++;
      if (t.trades.some((x) => x.buyerUserId === x.sellerUserId)) selfTrades++;

      assert.deepEqual(f.accounts.checkInvariants(), [], `Accounts invariants broke at iteration ${i}`);
      assert.deepEqual(f.store.checkInvariants(), [], `OrderStore invariants broke at iteration ${i}`);
      assert.deepEqual(f.book.checkInvariants({ crossComponent: true }), [], `OrderBook invariants broke at iteration ${i}`);
      checkReservations(`iteration ${i}`);
      checkUncrossed(`iteration ${i}`);

      const now = totals();
      assert.equal(now.get("BTC"), before.get("BTC"), `BTC created or destroyed at iteration ${i}`);
      assert.equal(now.get("USDT"), before.get("USDT"), `USDT created or destroyed at iteration ${i}`);
    }

    // The run must have exercised the behaviours it claims to cover.
    assert.ok(committed > 500, `expected many commits, got ${committed}`);
    assert.ok(fills > 200, `expected many fills, got ${fills}`);
    assert.ok(sweeps > 20, `expected multi-maker sweeps, got ${sweeps}`);
    assert.ok(selfTrades > 10, `expected self-trades, got ${selfTrades}`);
    assert.ok(refunds > 10, `expected over-reservation refunds, got ${refunds}`);
    console.log(`#       soak: ${committed} committed, ${fills} fills, ${sweeps} sweeps, ${selfTrades} self-trades, ${refunds} refunds, resting=${f.book.size}, rejections=${JSON.stringify(Object.fromEntries(seen))}`);
  });
});
