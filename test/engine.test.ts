import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { createMarket, settle, type Market } from "../src/domain/units.js";
import { ExchangeEngine, EnginePoisonedError, type ExecutionOutcome } from "../src/engine/ExchangeEngine.js";
import { armApplyFault } from "../src/engine/faults.js";
import { OrderStore } from "../src/state/OrderStore.js";
import { OrderBook } from "../src/state/OrderBook.js";

// ═══ Fixtures ═══════════════════════════════════════════════════

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const at = (n: number): bigint => usdt(n);

const ALICE = 1, BOB = 2, CAROL = 3;

const creditCmd = (userId: number, asset: string, amount: bigint): unknown =>
  ({ kind: "credit", userId, asset, amount: amount.toString() });
const placeCmd = (userId: number, side: string, price: bigint, quantity: bigint): unknown =>
  ({ kind: "place", userId, side, price: price.toString(), quantity: quantity.toString() });
const cancelCmd = (userId: number, orderId: number): unknown =>
  ({ kind: "cancel", userId, orderId });

function engine(counters?: { nextTransactionSeq: number; nextOrderId: number; nextTradeId: number }): ExchangeEngine {
  return new ExchangeEngine(MARKET_INPUT, counters);
}

function ok(outcome: ExecutionOutcome): Extract<ExecutionOutcome, { ok: true }> {
  if (!outcome.ok) assert.fail(`expected acceptance, got ${outcome.kind}/${outcome.code}: ${outcome.message}`);
  return outcome;
}

function rejectedWith(outcome: ExecutionOutcome, code: string): void {
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.kind, "rejected", `expected a business rejection, got ${outcome.kind}: ${outcome.message}`);
    assert.equal(outcome.code, code);
  }
}

/** Whole-engine state, for asserting that a rejection changed nothing. */
function fingerprint(e: ExchangeEngine): string {
  const d = e.diagnosticSnapshot();
  return [d.accountsFingerprint, d.storeFingerprint, d.bookFingerprint, JSON.stringify(d.counters)].join("|");
}

/** Runs after every successful operation, as review 10 requires. */
function assertSound(e: ExchangeEngine, where: string): void {
  assert.deepEqual(e.checkInvariants(), [], `${where}: invariants`);
  const bid = e.bestBid(), ask = e.bestAsk();
  if (bid !== null && ask !== null) assert.ok(bid < ask, `${where}: book crossed`);
}

function fund(e: ExchangeEngine, userId: number, asset: string, amount: bigint): void {
  ok(e.executeAdmin(creditCmd(userId, asset, amount)));
}

// ═══ Administration ═════════════════════════════════════════════

describe("Engine: administration", () => {
  test("E1. a credit creates the account and mints supply", () => {
    const e = engine();
    assert.equal(e.knownAccounts().length, 0);
    const r = ok(e.executeAdmin(creditCmd(ALICE, "USDT", usdt(500))));
    assert.equal(r.transaction.kind, "credit");
    assert.deepEqual([...r.transaction.createdAccounts], [ALICE]);
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(500));
    assert.equal(e.supplyOf("USDT"), usdt(500));
    assertSound(e, "E1");
  });

  test("E2. a second credit does not re-create the account", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(500));
    const r = ok(e.executeAdmin(creditCmd(ALICE, "USDT", usdt(250))));
    assert.deepEqual([...r.transaction.createdAccounts], []);
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(750));
    assert.equal(e.supplyOf("USDT"), usdt(750));
    assertSound(e, "E2");
  });

  test("E3. a credit is unreachable through the trading entry point", () => {
    const e = engine();
    const r = e.execute(creditCmd(ALICE, "USDT", usdt(500)));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.kind, "rejected");
    assert.equal(e.knownAccounts().length, 0, "no account may be created this way");
    assert.equal(e.supplyOf("USDT"), 0n, "no supply may be minted this way");
  });

  test("E4. a trading command is unreachable through the admin entry point", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(500));
    const before = fingerprint(e);
    const r = e.executeAdmin(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(r.ok, false);
    assert.equal(fingerprint(e), before);
  });
});

// ═══ Validation ═════════════════════════════════════════════════

describe("Engine: command validation", () => {
  test("E5. malformed placements are rejected without touching state", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));
    const before = fingerprint(e);
    const bad: unknown[] = [
      null, 42, "place", [],
      { kind: "place" },
      { kind: "place", userId: ALICE, side: "sideways", price: "1000000", quantity: "10000" },
      { kind: "place", userId: ALICE, side: "buy", price: 1_000_000, quantity: "10000" },   // number, not string
      { kind: "place", userId: ALICE, side: "buy", price: "1000001", quantity: "10000" },   // off-tick
      { kind: "place", userId: ALICE, side: "buy", price: "1000000", quantity: "10001" },   // off-lot
      { kind: "place", userId: ALICE, side: "buy", price: "0", quantity: "10000" },
      { kind: "place", userId: 0, side: "buy", price: "1000000", quantity: "10000" },
      { kind: "place", userId: ALICE, side: "buy", price: "1000000", quantity: "10000", extra: 1 },
    ];
    for (const raw of bad) {
      const r = e.execute(raw);
      assert.equal(r.ok, false, `should reject ${JSON.stringify(raw)}`);
      if (!r.ok) assert.equal(r.kind, "rejected", `${JSON.stringify(raw)} must be a rejection, not ${r.kind}`);
    }
    assert.equal(fingerprint(e), before, "no malformed command may change anything");
  });

  test("E6. cancellation validation and ownership", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));
    const placed = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
    const id = placed.transaction.acceptedOrder?.orderId as number;
    rejectedWith(e.execute(cancelCmd(BOB, id)), "NOT_ORDER_OWNER");
    rejectedWith(e.execute(cancelCmd(ALICE, 9_999)), "UNKNOWN_ORDER");
    rejectedWith(e.execute({ kind: "cancel", userId: ALICE, orderId: "1" }), "INVALID_ORDER_ID");
    ok(e.execute(cancelCmd(ALICE, id)));
    rejectedWith(e.execute(cancelCmd(ALICE, id)), "ORDER_NOT_CANCELLABLE");
    assertSound(e, "E6");
  });
});

// ═══ Matching, through the Engine API ═══════════════════════════

describe("Engine: matching", () => {
  test("E7. maker-price execution with an over-reservation refund", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    const r = ok(e.execute(placeCmd(ALICE, "buy", at(110), btc(1))));
    assert.equal(r.transaction.trades[0]?.price, at(100));
    assert.equal(r.transaction.overReservationRefund, usdt(10));
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(900));
    assert.equal(e.balanceOf(ALICE, "USDT").locked, 0n);
    assert.equal(e.balanceOf(ALICE, "BTC").available, btc(1));
    assert.equal(e.balanceOf(BOB, "USDT").available, usdt(100));
    assertSound(e, "E7");
  });

  test("E8. several trades within one placement", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, CAROL, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(10_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    ok(e.execute(placeCmd(BOB, "sell", at(101), btc(1))));
    ok(e.execute(placeCmd(CAROL, "sell", at(102), btc(2))));

    const r = ok(e.execute(placeCmd(ALICE, "buy", at(105), btc(3.5))));
    const t = r.transaction;
    assert.equal(t.trades.length, 3, "three makers in one placement");
    assert.deepEqual(t.trades.map((x) => x.price), [at(100), at(101), at(102)]);
    assert.deepEqual(t.trades.map((x) => x.quantity), [btc(1), btc(1), btc(1.5)]);
    // Trade ids are consecutive within the placement.
    assert.deepEqual(t.trades.map((x) => x.tradeId), [1, 2, 3]);
    // Paid 100 + 101 + 153 = 354. Reserved settle(105, 3.5) = 367.5. Refund 13.5.
    assert.equal(t.trades.reduce((a, x) => a + x.quoteAmount, 0n), usdt(354));
    assert.equal(t.overReservationRefund, usdt(13.5));
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(10_000) - usdt(354));
    assert.equal(e.balanceOf(ALICE, "BTC").available, btc(3.5));
    // Carol's order is partially filled and still resting.
    assert.equal(e.bestAsk(), at(102));
    assertSound(e, "E8");
  });

  test("E9. self-trading works end to end", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));
    fund(e, ALICE, "BTC", btc(2));
    ok(e.execute(placeCmd(ALICE, "sell", at(90), btc(2))));
    const r = ok(e.execute(placeCmd(ALICE, "buy", at(110), btc(5))));
    assert.equal(r.transaction.trades[0]?.buyerUserId, ALICE);
    assert.equal(r.transaction.trades[0]?.sellerUserId, ALICE);
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(670));
    assert.equal(e.balanceOf(ALICE, "USDT").locked, usdt(330));
    assert.equal(e.balanceOf(ALICE, "BTC").available, btc(2));
    assert.equal(e.balanceOf(ALICE, "BTC").locked, 0n);
    assertSound(e, "E9");
  });

  test("E10. price-time priority across a mixed book", () => {
    const e = engine();
    for (const u of [ALICE, BOB, CAROL]) fund(e, u, "BTC", btc(10));
    fund(e, 4, "USDT", usdt(10_000));
    const first = ok(e.execute(placeCmd(ALICE, "sell", at(100), btc(1)))).transaction.acceptedOrder?.orderId;
    const second = ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1)))).transaction.acceptedOrder?.orderId;
    const better = ok(e.execute(placeCmd(CAROL, "sell", at(99), btc(1)))).transaction.acceptedOrder?.orderId;
    const r = ok(e.execute(placeCmd(4, "buy", at(100), btc(2.5))));
    assert.deepEqual(r.transaction.trades.map((x) => x.makerOrderId), [better, first, second]);
    assertSound(e, "E10");
  });
});

// ═══ Counters ═══════════════════════════════════════════════════

describe("Engine: counters", () => {
  test("E11. a mixed sequence allocates exactly as specified", () => {
    const e = engine();
    const seqOf = (o: ExecutionOutcome): number => (o.ok ? o.transaction.transactionSeq : -1);

    // credit: one sequence, no order id, no trade id
    const c1 = ok(e.executeAdmin(creditCmd(BOB, "BTC", btc(10))));
    assert.equal(seqOf(c1), 1);
    assert.deepEqual(e.counters, { nextTransactionSeq: 2, nextOrderId: 1, nextTradeId: 1 });

    const c2 = ok(e.executeAdmin(creditCmd(ALICE, "USDT", usdt(1_000))));
    assert.equal(seqOf(c2), 2);
    assert.deepEqual(e.counters, { nextTransactionSeq: 3, nextOrderId: 1, nextTradeId: 1 });

    // placement, no fill: one sequence, one order id, no trade id
    const p1 = ok(e.execute(placeCmd(BOB, "sell", at(100), btc(2))));
    assert.equal(p1.transaction.acceptedOrder?.orderId, 1);
    assert.deepEqual(e.counters, { nextTransactionSeq: 4, nextOrderId: 2, nextTradeId: 1 });

    // placement with one fill: one sequence, one order id, one trade id
    const p2 = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
    assert.equal(p2.transaction.acceptedOrder?.orderId, 2);
    assert.deepEqual(p2.transaction.trades.map((x) => x.tradeId), [1]);
    assert.deepEqual(e.counters, { nextTransactionSeq: 5, nextOrderId: 3, nextTradeId: 2 });

    // cancellation: one sequence only
    ok(e.execute(cancelCmd(BOB, 1)));
    assert.deepEqual(e.counters, { nextTransactionSeq: 6, nextOrderId: 3, nextTradeId: 2 });
    assertSound(e, "E11");
  });

  test("E12. a rejected command consumes no order id and no sequence", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(100));
    const before = e.counters;
    const beforeFp = fingerprint(e);

    rejectedWith(e.execute(placeCmd(ALICE, "buy", at(100), btc(5))), "INSUFFICIENT_BALANCE");
    rejectedWith(e.execute(placeCmd(99, "buy", at(100), btc(1))), "UNKNOWN_ACCOUNT");
    rejectedWith(e.execute(cancelCmd(ALICE, 7)), "UNKNOWN_ORDER");
    e.execute({ kind: "place", userId: ALICE, side: "buy", price: "1", quantity: "10000" });

    assert.deepEqual(e.counters, before, "no counter may move");
    assert.equal(fingerprint(e), beforeFp, "nothing at all may change");

    // And the next accepted placement takes the id the rejections did not.
    const r = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
    assert.equal(r.transaction.acceptedOrder?.orderId, before.nextOrderId);
  });

  test("E13. counter exhaustion is rejected, not overflowed", () => {
    // An exhausted TRANSACTION sequence stops everything, credits included -
    // every accepted command consumes one, so there is nothing left to do.
    const seqDone = engine({ nextTransactionSeq: Number.MAX_SAFE_INTEGER, nextOrderId: 1, nextTradeId: 1 });
    rejectedWith(seqDone.executeAdmin(creditCmd(ALICE, "USDT", usdt(1_000))), "COUNTER_EXHAUSTED");
    assert.equal(seqDone.poisoned, false, "exhaustion is a rejection, not a fault");

    // An exhausted ORDER id stops placements but not credits or cancellations,
    // because those consume no order id.
    const orderDone = engine({ nextTransactionSeq: 1, nextOrderId: Number.MAX_SAFE_INTEGER, nextTradeId: 1 });
    ok(orderDone.executeAdmin(creditCmd(ALICE, "USDT", usdt(1_000))));
    rejectedWith(orderDone.execute(placeCmd(ALICE, "buy", at(100), btc(1))), "COUNTER_EXHAUSTED");
    assert.equal(orderDone.poisoned, false);

    // An exhausted TRADE id stops a placement that would fill, but a
    // non-crossing placement needs no trade id at all.
    const tradeDone = engine({ nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: Number.MAX_SAFE_INTEGER });
    ok(tradeDone.executeAdmin(creditCmd(BOB, "BTC", btc(10))));
    ok(tradeDone.executeAdmin(creditCmd(ALICE, "USDT", usdt(1_000))));
    ok(tradeDone.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    rejectedWith(tradeDone.execute(placeCmd(ALICE, "buy", at(100), btc(1))), "COUNTER_EXHAUSTED");
    assert.equal(tradeDone.poisoned, false);
  });

  test("E14. invalid initial counters are refused at construction", () => {
    assert.throws(() => engine({ nextTransactionSeq: 0, nextOrderId: 1, nextTradeId: 1 }), RangeError);
    assert.throws(() => engine({ nextTransactionSeq: 1, nextOrderId: -5, nextTradeId: 1 }), RangeError);
    assert.throws(() => engine({ nextTransactionSeq: 1.5, nextOrderId: 1, nextTradeId: 1 }), RangeError);
  });
});

// ═══ Immutability of returned results ═══════════════════════════

describe("Engine: returned results are immutable", () => {
  test("E15. nothing in an outcome can be mutated", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    const r = ok(e.execute(placeCmd(ALICE, "buy", at(110), btc(2))));
    const t = r.transaction;

    const before = JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const attempts: Array<() => void> = [
      () => { (t as { kind: string }).kind = "cancel"; },
      () => { (t as { transactionSeq: number }).transactionSeq = 999; },
      () => { (t.balanceUpdates[0] as { availableAfter: bigint }).availableAfter = usdt(10_000_000); },
      () => { (t.trades[0] as unknown as { quantity: bigint }).quantity = btc(99); },
      () => { (t.acceptedOrder as unknown as { status: string }).status = "CANCELLED"; },
      () => { (t.countersAfter as { nextTradeId: number }).nextTradeId = 1; },
      () => { (t.bookOperations as unknown as { push: (x: unknown) => void }).push({ kind: "remove", orderId: 1 }); },
      () => { (t.orderUpdates as unknown as { length: number }).length = 0; },
    ];
    let threw = 0;
    for (const a of attempts) { try { a(); } catch { threw++; } }
    assert.equal(JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), before);
    assert.ok(threw >= 6, `expected most mutations to throw, ${threw}/8 did`);

    // And the engine's own state is unaffected by any of it. Alice bought 2
    // at limit 110 against a single 1 BTC ask at 100: reserve settle(110,2) =
    // 220, pay 100, refund settle(110,1) - 100 = 10, so 1000 - 220 + 10 = 790
    // available with settle(110,1) = 110 still locked behind the resting half.
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(790));
    assert.equal(e.balanceOf(ALICE, "USDT").locked, usdt(110));
    assertSound(e, "E15");
  });

  test("E16. a diagnostic snapshot is frozen", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(100));
    const d = e.diagnosticSnapshot();
    assert.throws(() => { (d as { poisoned: boolean }).poisoned = true; });
    assert.equal(d.potentiallyInconsistent, true);
  });
});

// ═══ Fail-stop ══════════════════════════════════════════════════

describe("Engine: poisoning and fail-stop", () => {
  test("E17. a fault after Accounts commits poisons the engine", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    const seqBefore = e.counters.nextTransactionSeq;

    armApplyFault(e, "afterAccounts");
    const r = e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(r.ok, false);
    if (!r.ok) { assert.equal(r.kind, "poisoned"); assert.equal(r.code, "ENGINE_POISONED"); }
    assert.equal(e.poisoned, true);

    const d = e.diagnosticSnapshot();
    assert.deepEqual([...(d.poison?.completed ?? [])], ["accounts"], "accounts committed, nothing else did");
    assert.equal(d.poison?.failedAt, "store");
    assert.equal(d.poison?.transactionSeq, seqBefore);
    assert.equal(d.counters.nextTransactionSeq, seqBefore, "counters did not advance");
    // Balances moved but orders did not: the state is genuinely inconsistent,
    // which is precisely why no rollback is claimed.
    assert.ok(d.invariantFailures.length > 0, "a half-applied transaction must fail invariants");
  });

  test("E18. a fault after OrderStore commits poisons the engine", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));

    armApplyFault(e, "afterStore");
    const r = e.execute(placeCmd(ALICE, "buy", at(100), btc(2)));
    assert.equal(r.ok, false);
    assert.equal(e.poisoned, true);
    const d = e.diagnosticSnapshot();
    assert.deepEqual([...(d.poison?.completed ?? [])], ["accounts", "store"]);
    assert.equal(d.poison?.failedAt, "book");
    assert.ok(d.invariantFailures.length > 0, "orders moved but the book did not");
  });

  test("E19. a poisoned engine refuses commands and ordinary reads", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    armApplyFault(e, "afterAccounts");
    e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(e.poisoned, true);

    for (const attempt of [
      () => e.execute(placeCmd(ALICE, "buy", at(100), btc(1))),
      () => e.executeAdmin(creditCmd(ALICE, "USDT", usdt(1))),
    ]) {
      const r = attempt();
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.kind, "poisoned");
    }

    for (const read of [
      () => e.market, () => e.counters,
      () => e.balanceOf(ALICE, "USDT"), () => e.supplyOf("USDT"),
      () => e.orderOf(1), () => e.bestBid(), () => e.bestAsk(),
      () => e.bookSnapshot("buy"), () => e.knownAccounts(), () => e.allOrders(),
    ]) {
      assert.throws(read, EnginePoisonedError, "ordinary reads must be refused");
    }
  });

  test("E20. diagnostics remain available after poisoning, and say so", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    armApplyFault(e, "afterAccounts");
    e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));

    const d = e.diagnosticSnapshot();
    assert.equal(d.potentiallyInconsistent, true, "a snapshot must declare itself unreliable");
    assert.equal(d.poisoned, true);
    assert.ok(d.poison !== null);
    assert.ok(d.accountsFingerprint.length > 0);
    assert.doesNotThrow(() => e.checkInvariants());
    assert.equal(e.poisoned, true);
  });

  test("E21. a business rejection does not poison the engine (see E29 for a real planning fault)", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));
    const before = fingerprint(e);
    // A rejection is not a fault, and neither leaves the engine poisoned.
    rejectedWith(e.execute(placeCmd(ALICE, "buy", at(100), btc(1_000))), "INSUFFICIENT_BALANCE");
    assert.equal(e.poisoned, false);
    assert.equal(fingerprint(e), before);
    ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
  });
});

// ═══ Soundness after every operation ════════════════════════════

describe("Engine: soundness", () => {
  test("E22. reservations and book ordering hold after every operation in a long sequence", () => {
    const e = engine();
    for (const u of [ALICE, BOB, CAROL, 4]) {
      fund(e, u, "BTC", btc(20));
      fund(e, u, "USDT", usdt(50_000));
      assertSound(e, "after credit");
    }

    let seed = 0xBEEF >>> 0;
    const rnd = (): number => {
      seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
      return seed / 0x1_0000_0000;
    };
    const users = [ALICE, BOB, CAROL, 4];
    let accepted = 0, rejections = 0, fills = 0;

    for (let i = 0; i < 600; i++) {
      const raw = rnd() < 0.25
        ? cancelCmd(users[Math.floor(rnd() * users.length)] as number, 1 + Math.floor(rnd() * 40))
        : placeCmd(
            users[Math.floor(rnd() * users.length)] as number,
            rnd() < 0.5 ? "buy" : "sell",
            at(95 + Math.floor(rnd() * 11)),
            BigInt(1 + Math.floor(rnd() * 10)) * btc(0.1),
          );
      const before = fingerprint(e);
      const r = e.execute(raw);
      if (r.ok) {
        accepted++;
        fills += r.transaction.trades.length;
        assertSound(e, `iteration ${i}`);
      } else {
        assert.equal(r.kind, "rejected", `iteration ${i}: ${r.kind} ${r.code} ${r.message}`);
        rejections++;
        assert.equal(fingerprint(e), before, `iteration ${i}: a rejection changed state`);
      }
    }

    assert.ok(accepted > 200, `expected many accepted commands, got ${accepted}`);
    assert.ok(fills > 50, `expected many fills, got ${fills}`);
    assert.ok(rejections > 10, `expected some rejections, got ${rejections}`);
    assert.equal(e.poisoned, false);
    console.log(`#       engine: ${accepted} accepted, ${fills} fills, ${rejections} rejected, resting=${e.bookSnapshot("buy").length + e.bookSnapshot("sell").length} levels`);
  });

  test("E23. the market is validated at construction", () => {
    assert.throws(() => new ExchangeEngine({ ...MARKET_INPUT, tickSize: 3n }), /EXACTNESS|exact/i);
    assert.throws(() => new ExchangeEngine({ ...MARKET_INPUT, base: "BTC", quote: "BTC" }));
    assert.throws(() => new ExchangeEngine(null));
    const e = engine();
    const m: Market = e.market;
    assert.equal(Object.isFrozen(m), true, "the market must be frozen");
  });

  test("E24. settlement through the Engine matches hand arithmetic", () => {
    const e = engine();
    const m = e.market;
    assert.equal(settle(m, at(100), btc(1)), usdt(100));
    assert.equal(settle(m, at(100), btc(0.5)), usdt(50));
    assert.equal(settle(m, at(99.99), btc(2)), usdt(199.98));
  });
});

// ═══ Structural guarantees ══════════════════════════════════════

describe("Engine: structural guarantees", () => {
  test("E25. a stale plan is structurally impossible through the Engine", () => {
    // The Planner's PlanContext exists because a caller CAN hold a plan across
    // a mutation. The Engine cannot: plan, prepare and apply happen inside one
    // synchronous execute() with no suspension point, so there is no interval
    // in which the state could move. This asserts the absence of the seam.
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));

    // Interleaving is impossible without an await, and there is none - so the
    // closest observable check is that two placements that would conflict over
    // the same reservation both resolve correctly in sequence.
    const first = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(5))));   // locks 500
    assert.equal(e.balanceOf(ALICE, "USDT").locked, usdt(500));
    const second = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(5))));  // locks the rest
    assert.equal(e.balanceOf(ALICE, "USDT").locked, usdt(1_000));
    assert.equal(e.balanceOf(ALICE, "USDT").available, 0n);
    rejectedWith(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))), "INSUFFICIENT_BALANCE");

    // Cancelling the first frees exactly its own reservation and no more.
    ok(e.execute(cancelCmd(ALICE, first.transaction.acceptedOrder?.orderId as number)));
    assert.equal(e.balanceOf(ALICE, "USDT").locked, usdt(500));
    assert.equal(e.balanceOf(ALICE, "USDT").available, usdt(500));
    assert.equal(e.orderOf(second.transaction.acceptedOrder?.orderId as number)?.openQty, btc(5));
    assertSound(e, "E25");

    // No method on the engine hands out a component or a staging token.
    const surface = [
      ...Object.getOwnPropertyNames(ExchangeEngine.prototype),
      ...Object.getOwnPropertyNames(e),
    ];
    for (const name of surface) {
      assert.ok(
        !/accounts$|store$|book$|staged|token/i.test(name) || name === "knownAccounts",
        `the public surface must not expose ${name}`,
      );
    }
  });

  test("E26. the engine's execution path contains no asynchrony", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));
    const r = e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    // A Promise here would mean a suspension point in the critical section.
    assert.equal(r instanceof Promise, false);
    assert.equal(typeof (r as { then?: unknown }).then, "undefined");
    assert.equal(e.execute.constructor.name, "Function", "not AsyncFunction");
    assert.equal(e.executeAdmin.constructor.name, "Function");
  });

  test("E27. an engine with no market cannot be built, and a built one is sound from the start", () => {
    const e = engine();
    assert.deepEqual(e.checkInvariants(), [], "an empty engine satisfies every invariant");
    assert.equal(e.bestBid(), null);
    assert.equal(e.bestAsk(), null);
    assert.deepEqual(e.counters, { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });
  });
});

// ═══ Review 11 regressions ══════════════════════════════════════

describe("Engine: review 11 regressions", () => {
  test("E28. initialCounters must be complete, positive and inert", () => {
    // Previously `{}` passed: Object.entries saw nothing to object to, every
    // counter became undefined, and undefined + 1 is NaN - which a future WAL
    // would have persisted as null.
    for (const bad of [
      {},
      { nextOrderId: 1 },
      { nextTransactionSeq: 1, nextOrderId: 1 },
      { nextTransactionSeq: 0, nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: -1, nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: 1.5, nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: NaN, nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: Infinity, nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: "1", nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: 1n, nextOrderId: 1, nextTradeId: 1 },
      { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1, surplus: 2 },
      null, 42, "counters", [],
    ]) {
      assert.throws(() => new ExchangeEngine(MARKET_INPUT, bad), RangeError,
        `should refuse ${JSON.stringify(bad, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    }

    // A configuration object with accessors is refused WITHOUT running them.
    let getterRan = false;
    const withAccessor = Object.defineProperty({ nextOrderId: 1, nextTradeId: 1 }, "nextTransactionSeq", {
      get() { getterRan = true; return 1; }, enumerable: true, configurable: true,
    });
    assert.throws(() => new ExchangeEngine(MARKET_INPUT, withAccessor), RangeError);
    assert.equal(getterRan, false, "no getter may be executed");

    // A valid set is copied, so later mutation of the caller's object is inert.
    const mine = { nextTransactionSeq: 5, nextOrderId: 7, nextTradeId: 9 };
    const e = new ExchangeEngine(MARKET_INPUT, mine);
    mine.nextOrderId = 999;
    assert.deepEqual(e.counters, { nextTransactionSeq: 5, nextOrderId: 7, nextTradeId: 9 });
    assert.equal(Object.isFrozen(e.counters), true);

    // And the counters it was given are actually used.
    fund(e, ALICE, "USDT", usdt(1_000));
    const r = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
    assert.equal(r.transaction.transactionSeq, 6, "seq 5 was the credit");
    assert.equal(r.transaction.acceptedOrder?.orderId, 7);
  });

  test("E29. a fault during planning reports an internal failure and leaves the engine usable", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));

    const before = fingerprint(e);
    const countersBefore = e.counters;

    armApplyFault(e, "planning");
    const r = e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.kind, "internal", "a thrown planning error is an internal failure, not a rejection");
      assert.equal(r.code, "PLANNING_THREW");
    }
    assert.equal(e.poisoned, false, "nothing was applied, so nothing is poisoned");
    assert.equal(fingerprint(e), before, "authoritative state unchanged");
    assert.deepEqual(e.counters, countersBefore, "counters unchanged");

    // Still usable: the very same command now succeeds.
    const good = ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
    assert.equal(good.transaction.trades.length, 1);
    assertSound(e, "E29");
  });

  test("E30. a fault during preparation behaves the same way", () => {
    const e = engine();
    fund(e, ALICE, "USDT", usdt(1_000));
    const before = fingerprint(e);
    const countersBefore = e.counters;

    armApplyFault(e, "preparation");
    const r = e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(r.ok, false);
    if (!r.ok) { assert.equal(r.kind, "internal"); assert.equal(r.code, "PLANNING_THREW"); }
    assert.equal(e.poisoned, false);
    assert.equal(fingerprint(e), before);
    assert.deepEqual(e.counters, countersBefore);
    ok(e.execute(placeCmd(ALICE, "buy", at(100), btc(1))));
    assertSound(e, "E30");
  });

  test("E31. a fault after the BOOK commits, before counters advance, poisons the engine", () => {
    const e = engine();
    fund(e, BOB, "BTC", btc(10));
    fund(e, ALICE, "USDT", usdt(1_000));
    ok(e.execute(placeCmd(BOB, "sell", at(100), btc(1))));
    const seqBefore = e.counters.nextTransactionSeq;

    armApplyFault(e, "afterBook");
    const r = e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(r.ok, false);
    if (!r.ok) { assert.equal(r.kind, "poisoned"); assert.equal(r.code, "ENGINE_POISONED"); }
    assert.equal(e.poisoned, true);

    const d = e.diagnosticSnapshot();
    assert.deepEqual([...(d.poison?.completed ?? [])], ["accounts", "store", "book"],
      "every component committed; only the counters did not");
    assert.equal(d.poison?.failedAt, "counters");
    assert.equal(d.counters.nextTransactionSeq, seqBefore, "counters did not advance");
    assert.equal(d.potentiallyInconsistent, true);

    // This is the interesting case: the COMPONENTS are mutually consistent -
    // the transaction applied in full - but the counters now understate what
    // has happened. Re-issuing would reuse an order id. The component
    // invariants cannot see that, but the counter invariant can.
    const failures = d.invariantFailures;
    assert.ok(failures.some((m) => m.startsWith("I7")),
      `expected a counter invariant failure, got ${JSON.stringify(failures)}`);

    // Ordinary reads and writes are blocked; diagnostics are not.
    for (const read of [() => e.counters, () => e.balanceOf(ALICE, "USDT"), () => e.bestAsk()]) {
      assert.throws(read, EnginePoisonedError);
    }
    const blocked = e.execute(placeCmd(ALICE, "buy", at(100), btc(1)));
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.kind, "poisoned");
    assert.doesNotThrow(() => e.checkInvariants());
    assert.doesNotThrow(() => e.diagnosticSnapshot());
  });

  test("E32. a live order can never be committed without a book insertion", () => {
    // prepare() used to skip book staging whenever bookOperations was empty,
    // so a malformed transaction could create an OPEN order with its quantity
    // outstanding that the book had never heard of. Two gates now stop it: the
    // context identity check in prepare, and the book's own two-directional
    // membership check. The second is the one that matters, so it is tested at
    // its own boundary.
    const market = createMarket(MARKET_INPUT);
    const store = new OrderStore(market);
    const book = new OrderBook(market, store);
    const live = {
      orderId: 1, userId: ALICE, side: "buy" as const, price: at(100),
      originalQty: btc(1), openQty: btc(1), executedQty: 0n, cancelledQty: 0n, status: "OPEN" as const,
    };
    const s1 = store.stage([live], []);
    assert.equal(s1.ok, true);
    if (!s1.ok) return;
    const missing = book.stage([], s1.staged);
    assert.equal(missing.ok, false, "a live order with no operation must be refused");
    if (!missing.ok) assert.equal(missing.code, "MISSING_BOOK_OPERATION");

    // A genuinely empty book change is still correct: an order created already
    // FILLED requires no operation, and the no-op commits cleanly.
    const s2 = store.stage([{ ...live, orderId: 2, openQty: 0n, executedQty: btc(1), status: "FILLED" as const }], []);
    assert.equal(s2.ok, true);
    if (!s2.ok) return;
    const noop = book.stage([], s2.staged);
    assert.equal(noop.ok, true, "nothing needs to rest, so nothing is missing");
    if (!noop.ok) return;
    store.commit(s2.staged);
    book.commit(noop.staged);
    assert.equal(book.size, 0);
    assert.deepEqual(book.checkInvariants({ crossComponent: true }), []);
  });
});
