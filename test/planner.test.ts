import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { createMarket, settle, MAX_BALANCE, type Market } from "../src/domain/units.js";
import { Accounts } from "../src/state/Accounts.js";
import { OrderStore } from "../src/state/OrderStore.js";
import { OrderBook } from "../src/state/OrderBook.js";
import { plan, prepare, type PlanningState, type PlanResult, type TransactionPlan } from "../src/engine/Planner.js";
import type { TradingCommand } from "../src/domain/validate.js";

// ═══ Fixtures ═══════════════════════════════════════════════════
//
// baseDecimals 8, quoteDecimals 6, so 1e8 base units = 1 BTC and 1e6 quote
// units = 1 USDT. A price is quote units per WHOLE base unit, so price 1e8
// means 100 USDT/BTC. Every expectation below is hand-calculated from
//   settle(p, q) = p * q / 1e8.

const MARKET: Market = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

/** n USDT in quote units. */
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
/** n BTC in base units. */
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
/** A price of n USDT per BTC, in quote units per whole base unit. */
const at = (n: number): bigint => usdt(n);

const ALICE = 1, BOB = 2, CAROL = 3;

interface Fixture extends PlanningState {
  readonly market: Market;
  nextOrderId: number;
  fund(userId: number, asset: string, amount: bigint): void;
  rest(userId: number, side: "buy" | "sell", price: bigint, qty: bigint): number;
  fingerprints(): string;
}

function fixture(limits?: { maxBalance: bigint; maxSupply: bigint; maxRevision: number }): Fixture {
  const accounts = limits === undefined ? new Accounts(MARKET) : new Accounts(MARKET, limits);
  const store = new OrderStore(MARKET);
  const book = new OrderBook(MARKET, store);
  const f: Fixture = {
    market: MARKET, accounts, store, book, nextOrderId: 1,
    fund(userId, asset, amount) {
      const r = accounts.stageCredit({ userId, asset, amount });
      if (!r.ok) throw new Error(`fund: ${r.code} ${r.message}`);
      accounts.commit(r.staged);
    },
    /** Rests an order the honest way: reserve, record, index. */
    rest(userId, side, price, qty) {
      const asset = side === "buy" ? MARKET.quote : MARKET.base;
      const reserve = side === "buy" ? settle(MARKET, price, qty) : qty;
      const b = accounts.balanceOf(userId, asset);
      const bal = accounts.stageTrade([{ userId, asset, availableAfter: b.available - reserve, lockedAfter: b.locked + reserve }]);
      if (!bal.ok) throw new Error(`rest reserve: ${bal.code} ${bal.message}`);
      accounts.commit(bal.staged);
      const id = f.nextOrderId++;
      const s = store.stage([{
        orderId: id, userId, side, price, originalQty: qty, openQty: qty,
        executedQty: 0n, cancelledQty: 0n, status: "OPEN",
      }], []);
      if (!s.ok) throw new Error(`rest store: ${s.code} ${s.message}`);
      const bk = book.stage([{ kind: "insert", orderId: id, side, price, openQty: qty }], s);
      if (!bk.ok) throw new Error(`rest book: ${bk.code} ${bk.message}`);
      store.commit(s.staged);
      book.commit(bk.staged);
      return id;
    },
    fingerprints() {
      return `A:${accounts.fingerprint()}\nS:${store.fingerprint()}\nB:${book.fingerprint()}`;
    },
  };
  return f;
}

/** Plans, and asserts the authoritative state did not move. */
function planPure(f: Fixture, command: TradingCommand): PlanResult {
  const before = f.fingerprints();
  const result = plan(MARKET, f, command, { newOrderId: f.nextOrderId });
  assert.equal(f.fingerprints(), before, "plan must not mutate authoritative state");
  return result;
}

function accepted(f: Fixture, command: TradingCommand): TransactionPlan {
  const r = planPure(f, command);
  if (!r.ok) assert.fail(`expected acceptance, got ${r.code}: ${r.message}`);
  // Every accepted plan must conserve every asset it touches.
  const net = new Map<string, bigint>();
  for (const u of r.plan.balanceUpdates) {
    const before = f.accounts.balanceOf(u.userId, u.asset);
    const delta = (u.availableAfter + u.lockedAfter) - (before.available + before.locked);
    net.set(u.asset, (net.get(u.asset) ?? 0n) + delta);
  }
  for (const [asset, delta] of net) assert.equal(delta, 0n, `plan must conserve ${asset}`);
  return r.plan;
}

function rejected(f: Fixture, command: TradingCommand, code: string): void {
  const r = planPure(f, command);
  assert.equal(r.ok, false, `expected rejection ${code}`);
  if (!r.ok) assert.equal(r.code, code);
}

const place = (userId: number, side: "buy" | "sell", price: bigint, quantity: bigint): TradingCommand =>
  ({ kind: "place", userId, side, price, quantity });
const cancel = (userId: number, orderId: number): TradingCommand => ({ kind: "cancel", userId, orderId });

function balanceAfter(p: TransactionPlan, userId: number, asset: string): { available: bigint; locked: bigint } {
  const u = p.balanceUpdates.find((x) => x.userId === userId && x.asset === asset);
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
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(p.executedQty, btc(1));
    assert.equal(f.fingerprints(), before);
  });

  test("2. a rejected command leaves every fingerprint unchanged", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    const before = f.fingerprints();
    rejected(f, place(ALICE, "buy", at(100), btc(1)), "INSUFFICIENT_BALANCE");
    assert.equal(f.fingerprints(), before);
  });

  test("3. planning a cancel leaves every fingerprint unchanged", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(1));
    const before = f.fingerprints();
    accepted(f, cancel(ALICE, id));
    assert.equal(f.fingerprints(), before);
  });

  test("4. planning the same command twice yields an identical plan", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(BOB, "sell", at(101), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const cmd = place(ALICE, "buy", at(101), btc(1.5));
    const a = accepted(f, cmd);
    const b = accepted(f, cmd);
    const show = (p: TransactionPlan): string => JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    assert.equal(show(a), show(b));
  });
});

// ═══ 5-7. Reserve before matching ═══════════════════════════════

describe("Planner: reserve before matching", () => {
  test("5. an underfunded buy is rejected even though the book could fill it", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(99.99));         // 0.01 USDT short of the limit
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
    // Nothing resting, so the whole order rests and the whole reserve stays
    // locked: settle(110e6, 1e8) = 110e6 * 1e8 / 1e8 = 110e6 = 110 USDT.
    const p = accepted(f, place(ALICE, "buy", at(110), btc(1)));
    const alice = balanceAfter(p, ALICE, "USDT");
    assert.equal(alice.locked, usdt(110));
    assert.equal(alice.available, usdt(1_000) - usdt(110));
  });
});

// ═══ 8-11. Crossing, checked before traversal ═══════════════════

describe("Planner: crossing", () => {
  test("8. a non-crossing buy never walks the book", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    // If the crossing test came after the first candidate was fetched, this
    // would throw. It must not.
    (f.book as unknown as { walk: () => never }).walk = () => {
      throw new Error("walk() was called for an order that does not cross");
    };
    const p = accepted(f, place(ALICE, "buy", at(99), btc(1)));
    assert.equal(p.fills.length, 0);
    assert.equal(p.restingQty, btc(1));
  });

  test("9. an empty book rests the whole order", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(p.fills.length, 0);
    assert.equal(p.executedQty, 0n);
    assert.equal(p.restingQty, btc(1));
    assert.equal(p.orderCreations[0]?.status, "OPEN");
  });

  test("10. a buy at exactly the best ask crosses", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(p.fills.length, 1);
    assert.equal(p.fills[0]?.price, at(100));
  });

  test("11. a sell at exactly the best bid crosses", () => {
    const f = fixture();
    f.fund(BOB, "USDT", usdt(1_000));
    f.rest(BOB, "buy", at(100), btc(1));
    f.fund(ALICE, "BTC", btc(10));
    const p = accepted(f, place(ALICE, "sell", at(100), btc(1)));
    assert.equal(p.fills.length, 1);
    assert.equal(p.fills[0]?.price, at(100));
  });
});

// ═══ 12-15. Maker-price execution and price improvement ═════════

describe("Planner: maker-price execution", () => {
  test("12. a buy above the ask executes at the ASK and is refunded the difference", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    // Reserve settle(110, 1) = 110 USDT; pay settle(100, 1) = 100; refund 10.
    const p = accepted(f, place(ALICE, "buy", at(110), btc(1)));
    assert.equal(p.fills[0]?.price, at(100));
    assert.equal(p.fills[0]?.quoteAmount, usdt(100));
    assert.equal(p.priceImprovement, usdt(10));
    const alice = balanceAfter(p, ALICE, "USDT");
    assert.equal(alice.locked, 0n, "nothing rests, so nothing stays locked");
    assert.equal(alice.available, usdt(1_000) - usdt(100));
    assert.equal(balanceAfter(p, ALICE, "BTC").available, btc(1));
    assert.equal(balanceAfter(p, BOB, "USDT").available, usdt(100));
    assert.equal(balanceAfter(p, BOB, "BTC").locked, 0n);
  });

  test("13. a sell below the bid executes at the BID, with no refund", () => {
    const f = fixture();
    f.fund(BOB, "USDT", usdt(1_000));
    f.rest(BOB, "buy", at(100), btc(1));
    f.fund(ALICE, "BTC", btc(10));
    // The sell reserved 1 BTC, which is exact whatever the price, so there is
    // nothing over-reserved. Alice simply receives 100 USDT, not 90.
    const p = accepted(f, place(ALICE, "sell", at(90), btc(1)));
    assert.equal(p.fills[0]?.price, at(100));
    assert.equal(p.priceImprovement, 0n);
    assert.equal(balanceAfter(p, ALICE, "USDT").available, usdt(100));
    assert.equal(balanceAfter(p, ALICE, "BTC").available, btc(9));
    assert.equal(balanceAfter(p, ALICE, "BTC").locked, 0n);
  });

  test("14. a partial fill refunds only the executed portion's improvement", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(0.5));
    f.fund(ALICE, "USDT", usdt(1_000));
    // Reserve settle(110, 1) = 110. Fill 0.5 at 100 -> pay 50.
    // Reserved for the executed half: settle(110, 0.5) = 55. Refund 55-50 = 5.
    // Still locked for the resting half: settle(110, 0.5) = 55.
    const p = accepted(f, place(ALICE, "buy", at(110), btc(1)));
    assert.equal(p.executedQty, btc(0.5));
    assert.equal(p.restingQty, btc(0.5));
    assert.equal(p.priceImprovement, usdt(5));
    const alice = balanceAfter(p, ALICE, "USDT");
    assert.equal(alice.locked, usdt(55));
    assert.equal(alice.available, usdt(1_000) - usdt(110) + usdt(5));
  });

  test("15. a sweep pays each maker their own price", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.fund(CAROL, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(CAROL, "sell", at(102), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    // Reserve settle(105, 2) = 210. Pay 100 + 102 = 202. Refund 8.
    const p = accepted(f, place(ALICE, "buy", at(105), btc(2)));
    assert.deepEqual(p.fills.map((x) => x.price), [at(100), at(102)]);
    assert.deepEqual(p.fills.map((x) => x.quoteAmount), [usdt(100), usdt(102)]);
    assert.equal(p.priceImprovement, usdt(8));
    assert.equal(balanceAfter(p, ALICE, "USDT").available, usdt(1_000) - usdt(202));
    assert.equal(balanceAfter(p, ALICE, "USDT").locked, 0n);
    assert.equal(balanceAfter(p, BOB, "USDT").available, usdt(100));
    assert.equal(balanceAfter(p, CAROL, "USDT").available, usdt(102));
  });
});

// ═══ 16-18. Partial fills, resting, maker lifecycle ═════════════

describe("Planner: fills and resting", () => {
  test("16. a buy larger than the book rests the remainder", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(3)));
    assert.equal(p.executedQty, btc(1));
    assert.equal(p.restingQty, btc(2));
    const created = p.orderCreations[0];
    assert.equal(created?.status, "PARTIALLY_FILLED");
    assert.equal(created?.openQty, btc(2));
    assert.equal(created?.executedQty, btc(1));
    assert.equal(created?.originalQty, btc(3));
    // Reserved settle(100,3)=300, paid 100, no improvement at an equal price,
    // so exactly settle(100,2)=200 stays locked.
    assert.equal(balanceAfter(p, ALICE, "USDT").locked, usdt(200));
    assert.deepEqual(p.bookOperations.at(-1), { kind: "insert", orderId: p.orderCreations[0]?.orderId, side: "buy", price: at(100), openQty: btc(2) });
  });

  test("17. a partially-filled maker is reduced, not removed", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    const makerId = f.rest(BOB, "sell", at(100), btc(2));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(0.5)));
    assert.deepEqual(p.orderUpdates, [{
      orderId: makerId, executedQty: btc(0.5), openQty: btc(1.5), cancelledQty: 0n, status: "PARTIALLY_FILLED",
    }]);
    assert.deepEqual(p.bookOperations, [{ kind: "reduce", orderId: makerId, openQtyAfter: btc(1.5) }]);
  });

  test("18. a fully-filled maker is removed", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    const makerId = f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    assert.equal(p.orderUpdates[0]?.status, "FILLED");
    assert.equal(p.orderUpdates[0]?.openQty, 0n);
    assert.deepEqual(p.bookOperations[0], { kind: "remove", orderId: makerId });
  });
});

// ═══ 19-21. Priority, overlay, self-trade ═══════════════════════

describe("Planner: priority and the overlay", () => {
  test("19. two makers at one price fill in arrival order", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.fund(CAROL, "BTC", btc(10));
    const first = f.rest(BOB, "sell", at(100), btc(1));
    const second = f.rest(CAROL, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1.5)));
    assert.deepEqual(p.fills.map((x) => x.makerOrderId), [first, second]);
    assert.deepEqual(p.fills.map((x) => x.quantity), [btc(1), btc(0.5)]);
  });

  test("20. two fills against the SAME maker accumulate, they do not overwrite", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(BOB, "sell", at(101), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(101), btc(2)));
    assert.equal(p.fills.length, 2);
    // Without the overlay each fill would be computed against Bob's original
    // balance and the second would overwrite the first. Bob must receive both.
    assert.equal(balanceAfter(p, BOB, "USDT").available, usdt(201));
    assert.equal(balanceAfter(p, BOB, "BTC").locked, 0n);
    assert.equal(balanceAfter(p, BOB, "BTC").available, btc(8));
  });

  test("21. an order crossing its owner's resting order is rejected", () => {
    const f = fixture();
    f.fund(ALICE, "BTC", btc(10));
    f.fund(ALICE, "USDT", usdt(1_000));
    f.rest(ALICE, "sell", at(100), btc(1));
    rejected(f, place(ALICE, "buy", at(100), btc(1)), "SELF_TRADE");
  });
});

// ═══ 22-23. Cancellation ════════════════════════════════════════

describe("Planner: cancellation", () => {
  test("22. cancelling a resting buy releases exactly its reserve", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(2));   // locks settle(100,2) = 200
    const p = accepted(f, cancel(ALICE, id));
    const alice = balanceAfter(p, ALICE, "USDT");
    assert.equal(alice.locked, 0n);
    assert.equal(alice.available, usdt(1_000));
    assert.deepEqual(p.orderUpdates, [{ orderId: id, executedQty: 0n, openQty: 0n, cancelledQty: btc(2), status: "CANCELLED" }]);
    assert.deepEqual(p.bookOperations, [{ kind: "remove", orderId: id }]);
  });

  test("23. cancelling another user's order is refused, and leaks nothing", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const id = f.rest(ALICE, "buy", at(100), btc(1));
    const mine = planPure(f, cancel(BOB, id));
    const missing = planPure(f, cancel(BOB, 9_999));
    assert.equal(mine.ok, false);
    assert.equal(missing.ok, false);
    if (!mine.ok && !missing.ok) {
      assert.equal(mine.code, "NOT_ORDER_OWNER");
      assert.equal(missing.code, "UNKNOWN_ORDER");
      // The codes differ internally, but the message must not let a caller
      // tell "exists but is not yours" from "does not exist".
      assert.equal(mine.message, missing.message.replace("9999", String(id)));
    }
  });
});

// ═══ Preparation: the plan actually applies ═════════════════════

describe("Planner: prepare and apply", () => {
  test("a planned sweep stages and commits, and the result matches the plan", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.fund(CAROL, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(1));
    f.rest(CAROL, "sell", at(102), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));

    const p = accepted(f, place(ALICE, "buy", at(105), btc(2)));
    const prepared = prepare(f, p);
    assert.equal(prepared.ok, true);
    if (!prepared.ok) return;

    f.accounts.commit(prepared.prepared.stagedBalances);
    f.store.commit(prepared.prepared.stagedOrders);
    f.book.commit(prepared.prepared.stagedBook);

    assert.equal(f.accounts.balanceOf(ALICE, "USDT").available, usdt(1_000) - usdt(202));
    assert.equal(f.accounts.balanceOf(ALICE, "USDT").locked, 0n);
    assert.equal(f.accounts.balanceOf(ALICE, "BTC").available, btc(2));
    assert.equal(f.accounts.balanceOf(BOB, "USDT").available, usdt(100));
    assert.equal(f.accounts.balanceOf(CAROL, "USDT").available, usdt(102));
    assert.equal(f.book.size, 0, "both makers were fully filled");
    assert.deepEqual(f.accounts.checkInvariants(), []);
    assert.deepEqual(f.store.checkInvariants(), []);
    assert.deepEqual(f.book.checkInvariants({ crossComponent: true }), []);
  });

  test("prepare stages the store before the book, so the book's check passes", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    const prepared = prepare(f, p);
    assert.equal(prepared.ok, true);
    if (!prepared.ok) return;
    // Committing the book first must be refused: the store has not gone yet.
    assert.throws(() => f.book.commit(prepared.prepared.stagedBook));
  });
});

// ═══ Gaps found while reviewing the tests above ═════════════════
//
// Every test to this point passed on the first run. That is the moment to
// distrust the tests rather than celebrate the code, so these cover the paths
// the first twenty-three missed.

describe("Planner: paths the numbered tests missed", () => {
  test("24. a SELL taker that partially fills keeps the remainder locked in base", () => {
    const f = fixture();
    f.fund(BOB, "USDT", usdt(1_000));
    f.rest(BOB, "buy", at(100), btc(0.5));
    f.fund(ALICE, "BTC", btc(10));
    // Reserve 2 BTC. Fill 0.5 at 100 -> receive 50 USDT. 1.5 BTC stays locked.
    const p = accepted(f, place(ALICE, "sell", at(100), btc(2)));
    assert.equal(p.executedQty, btc(0.5));
    assert.equal(p.restingQty, btc(1.5));
    assert.equal(p.priceImprovement, 0n, "a sell reserves base, which is exact");
    const alice = balanceAfter(p, ALICE, "BTC");
    assert.equal(alice.locked, btc(1.5));
    assert.equal(alice.available, btc(8));
    assert.equal(balanceAfter(p, ALICE, "USDT").available, usdt(50));
    assert.equal(p.orderCreations[0]?.status, "PARTIALLY_FILLED");
  });

  test("25. a SELL sweep takes the highest bid first", () => {
    const f = fixture();
    f.fund(BOB, "USDT", usdt(1_000));
    f.fund(CAROL, "USDT", usdt(1_000));
    f.rest(BOB, "buy", at(98), btc(1));      // rested first, but worse price
    f.rest(CAROL, "buy", at(101), btc(1));   // rested second, better price
    f.fund(ALICE, "BTC", btc(10));
    const p = accepted(f, place(ALICE, "sell", at(98), btc(2)));
    assert.deepEqual(p.fills.map((x) => x.price), [at(101), at(98)], "price beats time");
    assert.equal(balanceAfter(p, ALICE, "USDT").available, usdt(199));
    assert.equal(balanceAfter(p, ALICE, "BTC").locked, 0n);
  });

  test("26. an order id already in use is rejected at planning, not at preparation", () => {
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1_000));
    const existing = f.rest(ALICE, "buy", at(100), btc(1));
    const before = f.fingerprints();
    const r = plan(MARKET, f, place(ALICE, "buy", at(100), btc(1)), { newOrderId: existing });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "DUPLICATE_ORDER_ID");
    assert.equal(f.fingerprints(), before);
  });

  test("27. cancelling a PARTIALLY_FILLED order releases only what is still open", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    f.rest(BOB, "sell", at(100), btc(0.5));
    f.fund(ALICE, "USDT", usdt(1_000));

    // Alice buys 2 at 100; 0.5 fills, 1.5 rests with settle(100,1.5)=150 locked.
    const p1 = accepted(f, place(ALICE, "buy", at(100), btc(2)));
    const prep = prepare(f, p1);
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    f.accounts.commit(prep.prepared.stagedBalances);
    f.store.commit(prep.prepared.stagedOrders);
    f.book.commit(prep.prepared.stagedBook);
    const aliceOrder = p1.orderCreations[0]?.orderId as number;
    assert.equal(f.accounts.balanceOf(ALICE, "USDT").locked, usdt(150));

    const p2 = accepted(f, cancel(ALICE, aliceOrder));
    assert.deepEqual(p2.orderUpdates, [{
      orderId: aliceOrder, executedQty: btc(0.5), openQty: 0n, cancelledQty: btc(1.5), status: "CANCELLED",
    }]);
    const alice = balanceAfter(p2, ALICE, "USDT");
    assert.equal(alice.locked, 0n);
    // 1000 - 50 paid for the fill, everything else back in available.
    assert.equal(alice.available, usdt(950));
  });

  test("28. an order with nothing open cannot be cancelled", () => {
    const f = fixture();
    f.fund(BOB, "BTC", btc(10));
    const makerId = f.rest(BOB, "sell", at(100), btc(1));
    f.fund(ALICE, "USDT", usdt(1_000));
    const p = accepted(f, place(ALICE, "buy", at(100), btc(1)));
    const prep = prepare(f, p);
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    f.accounts.commit(prep.prepared.stagedBalances);
    f.store.commit(prep.prepared.stagedOrders);
    f.book.commit(prep.prepared.stagedBook);
    assert.equal(f.store.view(makerId)?.status, "FILLED");
    rejected(f, cancel(BOB, makerId), "ORDER_NOT_CANCELLABLE");
  });

  test("29. the notional guard is UNREACHABLE by construction, and that is the point", () => {
    // Written expecting NOTIONAL_LIMIT_EXCEEDED. It cannot happen, and the
    // arithmetic says why: validation bounds price at maxAlignedPrice and
    // quantity at maxAlignedQuantity, and the market is constructed so that
    // settle() of those two maxima is EXACTLY maxNotional - never above it.
    const worstCase = settle(MARKET, MARKET.maxAlignedPrice, MARKET.maxAlignedQuantity);
    assert.equal(worstCase, MARKET.maxNotional, "the largest legal reserve saturates the notional bound exactly");
    assert.equal(MARKET.maxNotional, 10n ** 28n);

    // The same holds at baseDecimals = 6, the smallest value the exactness
    // condition permits, where the worst case saturates MAX_BALANCE too. That
    // is the earlier derivation of baseDecimals >= 6, confirmed from the
    // other direction.
    const extreme = createMarket({ base: "B", quote: "Q", baseDecimals: 6, quoteDecimals: 6, tickSize: 1_000n, lotSize: 1_000n });
    assert.equal(settle(extreme, extreme.maxAlignedPrice, extreme.maxAlignedQuantity), extreme.maxNotional);
    assert.equal(extreme.maxNotional, MAX_BALANCE);

    // So a caller reaches the funding check first, never the notional one.
    const f = fixture();
    f.fund(ALICE, "USDT", usdt(1));
    const r = plan(MARKET, f, place(ALICE, "buy", MARKET.maxAlignedPrice, MARKET.maxAlignedQuantity), { newOrderId: 1 });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "INSUFFICIENT_BALANCE");
    // The guard stays in the Planner as a tier-2 assertion: it fires only if
    // validation or market construction ever drift apart, and it mutates
    // nothing when it does.
  });

  test("30. a plan that would push a maker past the balance limit is rejected", () => {
    // The production cap is 1e30 and a single credit is capped at 1e18, so
    // reaching it would take 1e12 credits. A market with small limits tests
    // the same branch in one step.
    const f = fixture({ maxBalance: usdt(150), maxSupply: usdt(100_000), maxRevision: Number.MAX_SAFE_INTEGER });
    f.fund(BOB, "BTC", btc(1));
    f.rest(BOB, "sell", at(100), btc(1));
    f.fund(BOB, "USDT", usdt(100));          // receiving 100 more would make 200
    f.fund(ALICE, "USDT", usdt(100));
    rejected(f, place(ALICE, "buy", at(100), btc(1)), "BALANCE_LIMIT_EXCEEDED");
  });
});

// ═══ Randomized soak ════════════════════════════════════════════
//
// Hand-written tests check the cases I thought of. This one checks the cases I
// did not: thousands of random-but-valid commands, with every component
// invariant plus a global conservation audit re-verified after EVERY
// committed transaction. A seeded PRNG makes a failure reproducible.

describe("Planner: randomized soak", () => {
  test("31. invariants and conservation hold across thousands of transactions", () => {
    const f = fixture();
    const users = [ALICE, BOB, CAROL, 4, 5];
    const credited = new Map<string, bigint>();
    const creditTo = (userId: number, asset: string, amount: bigint): void => {
      f.fund(userId, asset, amount);
      credited.set(asset, (credited.get(asset) ?? 0n) + amount);
    };
    for (const u of users) {
      creditTo(u, "BTC", btc(50));
      creditTo(u, "USDT", usdt(100_000));
    }

    // xorshift32, so a failure can be reproduced exactly from the seed.
    let seed = 0xC0FFEE >>> 0;
    const rnd = (): number => {
      seed ^= seed << 13; seed >>>= 0;
      seed ^= seed >>> 17;
      seed ^= seed << 5;  seed >>>= 0;
      return seed / 0x1_0000_0000;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;

    /** Total available+locked across every account, per asset. */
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

    const before = totals();
    assert.equal(before.get("BTC"), credited.get("BTC"));
    assert.equal(before.get("USDT"), credited.get("USDT"));

    const seen = new Map<string, number>();
    const count = (code: string): void => { seen.set(code, (seen.get(code) ?? 0) + 1); };
    let committed = 0;

    for (let i = 0; i < 4_000; i++) {
      const doCancel = rnd() < 0.3;
      let command: TradingCommand;
      if (doCancel) {
        const open = f.store.view(1 + Math.floor(rnd() * Math.max(1, f.nextOrderId - 1)));
        if (open === undefined) { count("no-such-order"); continue; }
        command = cancel(open.userId, open.orderId);
      } else {
        // Prices on the tick grid, quantities on the lot grid.
        const p = at(95 + Math.floor(rnd() * 11));
        const q = BigInt(1 + Math.floor(rnd() * 20)) * btc(0.05);
        command = place(pick(users), rnd() < 0.5 ? "buy" : "sell", p, q);
      }

      const fingerprintBefore = f.fingerprints();
      const r = plan(MARKET, f, command, { newOrderId: f.nextOrderId });
      assert.equal(f.fingerprints(), fingerprintBefore, `plan mutated state at iteration ${i}`);
      if (!r.ok) { count(r.code); continue; }

      const prepared = prepare(f, r.plan);
      if (!prepared.ok) {
        // A plan that cannot be staged is a planning bug, not a business
        // outcome: the Planner promised something the components refused.
        assert.fail(`iteration ${i}: plan accepted but ${prepared.stage} refused it with ${prepared.code}: ${prepared.message}`);
      }
      f.accounts.commit(prepared.prepared.stagedBalances);
      f.store.commit(prepared.prepared.stagedOrders);
      f.book.commit(prepared.prepared.stagedBook);
      if (r.plan.orderCreations.length > 0) f.nextOrderId++;
      committed++;

      assert.deepEqual(f.accounts.checkInvariants(), [], `Accounts invariants broke at iteration ${i}`);
      assert.deepEqual(f.store.checkInvariants(), [], `OrderStore invariants broke at iteration ${i}`);
      assert.deepEqual(f.book.checkInvariants({ crossComponent: true }), [], `OrderBook invariants broke at iteration ${i}`);

      const now = totals();
      assert.equal(now.get("BTC"), before.get("BTC"), `BTC was created or destroyed at iteration ${i}`);
      assert.equal(now.get("USDT"), before.get("USDT"), `USDT was created or destroyed at iteration ${i}`);
    }

    // The run must actually have exercised the engine, not just bounced off
    // rejections - otherwise this test passes while proving nothing.
    assert.ok(committed > 500, `expected a meaningful number of commits, got ${committed}`);
    const fills = f.store.checkInvariants().length;
    assert.equal(fills, 0);
    console.log(`#       soak: ${committed} committed, resting=${f.book.size}, orders=${f.nextOrderId - 1}, rejections=${JSON.stringify(Object.fromEntries(seen))}`);
  });
});
