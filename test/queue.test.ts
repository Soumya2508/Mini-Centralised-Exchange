import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { ExchangeEngine } from "../src/engine/ExchangeEngine.js";
import { armApplyFault } from "../src/engine/faults.js";
import { CommandBus, type SubmissionOutcome, type ExecutionLogEntry } from "../src/queue/CommandBus.js";
import { RingQueue } from "../src/queue/RingQueue.js";
import { canonicalIdentity, scopeKey, MAX_IDEMPOTENCY_KEY_LENGTH } from "../src/queue/identity.js";
import { ReferenceExchange, type RefMarket } from "./reference/ReferenceExchange.js";
import { usdt, btc, type Command } from "./workloads.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const REF_MARKET: RefMarket = {
  base: "BTC", quote: "USDT", baseDecimals: 8, tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n, maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n, maxCreditAmount: 10n ** 18n,
};
const at = (n: number): bigint => usdt(n);
const j = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

function bus(options?: ConstructorParameters<typeof CommandBus>[1]): { bus: CommandBus; engine: ExchangeEngine } {
  // The test factory, because several of these arm engine faults before any
  // command runs and the production constructor hands out no engine.
  const engine = new ExchangeEngine(MARKET_INPUT);
  return { bus: CommandBus.unsafeWithEngineForTests(engine, options), engine };
}

const place = (userId: number, side: string, price: bigint, quantity: bigint): Record<string, unknown> =>
  ({ kind: "place", userId, side, price: price.toString(), quantity: quantity.toString() });
const credit = (userId: number, asset: string, amount: bigint): Record<string, unknown> =>
  ({ kind: "credit", userId, asset, amount: amount.toString() });
const cancel = (userId: number, orderId: number): Record<string, unknown> =>
  ({ kind: "cancel", userId, orderId });

async function fund(b: CommandBus, userId: number, asset: string, amount: bigint): Promise<void> {
  const r = await b.submitAdmin({ command: credit(userId, asset, amount) });
  assert.equal(r.status, "accepted", `funding failed: ${j(r)}`);
}

function assertSound(b: CommandBus, where: string): void {
  assert.deepEqual(b.checkInvariants(), [], `${where}: invariants`);
  const bid = b.bestBid(), ask = b.bestAsk();
  if (bid !== null && ask !== null) assert.ok(bid < ask, `${where}: crossed book`);
}

// ═══ The queue structure ════════════════════════════════════════

describe("Stage C: the ring queue", () => {
  test("Q0. FIFO order, bounded capacity, and no linear removal", () => {
    const q = new RingQueue<number>(3);
    assert.equal(q.capacity, 3);
    assert.equal(q.push(1), true);
    assert.equal(q.push(2), true);
    assert.equal(q.push(3), true);
    assert.equal(q.push(4), false, "a full queue refuses rather than growing");
    assert.equal(q.isFull, true);
    assert.equal(q.shift(), 1);
    assert.equal(q.shift(), 2);
    assert.equal(q.push(5), true, "the freed slots are reused by wrapping");
    assert.deepEqual([q.shift(), q.shift(), q.shift()], [3, 5, undefined]);
    assert.equal(q.isEmpty, true);
    assert.throws(() => new RingQueue<number>(0), RangeError);

    // Wrapping many times must not drift.
    const w = new RingQueue<number>(4);
    const seen: number[] = [];
    for (let i = 0; i < 100; i++) {
      w.push(i);
      if (i % 2 === 1) seen.push(w.shift() as number);
    }
    assert.deepEqual(seen.slice(0, 5), [0, 1, 2, 3, 4], "order survives wrapping");
  });
});

// ═══ Identity and namespacing ═══════════════════════════════════

describe("Stage C: canonical identity and namespace", () => {
  test("Q1. identity ignores JSON shape, and the namespace separates users and domains", () => {
    const a = canonicalIdentity({ kind: "place", userId: 1, side: "buy", price: 100n, quantity: 5n });
    const b = canonicalIdentity({ kind: "place", userId: 1, side: "buy", price: 100n, quantity: 5n });
    assert.equal(a, b);
    assert.notEqual(a, canonicalIdentity({ kind: "place", userId: 1, side: "buy", price: 100n, quantity: 6n }));
    assert.notEqual(a, canonicalIdentity({ kind: "place", userId: 2, side: "buy", price: 100n, quantity: 5n }));

    // The same text key under different scopes never collides.
    assert.notEqual(scopeKey("trading", 1, "k"), scopeKey("trading", 2, "k"));
    assert.notEqual(scopeKey("trading", 1, "k"), scopeKey("admin", 1, "k"));
    // The separator is outside the legal key alphabet, so no legal key can
    // forge another scope.
    assert.throws(() => scopeKey("trading", 1, "a\u0000b"));
    assert.throws(() => scopeKey("trading", 1, ""));
    assert.throws(() => scopeKey("trading", 1, "x".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1)));
    assert.throws(() => scopeKey("trading", 0, "k"));
  });
});

// ═══ Ordering and concurrency ═══════════════════════════════════

describe("Stage C: ordering and single-writer execution", () => {
  test("Q2. FIFO execution across many overlapping submissions", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(1_000_000));
    // All submitted in one tick, so admission order is submission order.
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => b.submit({ command: place(1, "buy", at(50 + i), btc(0.05)) })),
    );
    const seqs = results.map((r) => (r.status === "accepted" ? r.transaction.transactionSeq : -1));
    assert.deepEqual(seqs, seqs.slice().sort((x, y) => x - y), "sequences must follow submission order");
    const ids = results.map((r) => (r.status === "accepted" ? r.transaction.acceptedOrder?.orderId : -1));
    assert.deepEqual(ids, Array.from({ length: 50 }, (_, i) => i + 1), "order ids are allocated in FIFO order");
    assertSound(b, "Q2");
  });

  test("Q3. simultaneous commands competing for the same balance", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(100));
    const results = await Promise.all(
      Array.from({ length: 8 }, () => b.submit({ command: place(1, "buy", at(100), btc(1)) })),
    );
    assert.equal(results.filter((r) => r.status === "accepted").length, 1, "only one is affordable");
    for (const r of results) {
      if (r.status !== "accepted") { assert.equal(r.status, "rejected"); assert.equal(r.code, "INSUFFICIENT_BALANCE"); }
    }
    assert.equal(b.balanceOf(1, "USDT").locked, usdt(100));
    assertSound(b, "Q3");
  });

  test("Q4. concurrent crossing orders against an empty book", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    await fund(b, 2, "BTC", btc(10));
    const [buy, sell] = await Promise.all([
      b.submit({ command: place(1, "buy", at(110), btc(1)) }),
      b.submit({ command: place(2, "sell", at(100), btc(1)) }),
    ]);
    assert.equal(buy.status, "accepted");
    assert.equal(sell.status, "accepted");
    // FIFO: the buy went first and rested; the sell then crossed it.
    if (buy.status === "accepted") assert.equal(buy.transaction.trades.length, 0);
    if (sell.status === "accepted") {
      assert.equal(sell.transaction.trades.length, 1);
      assert.equal(sell.transaction.trades[0]?.price, at(110), "the resting buy is the maker, at its own price");
    }
    assertSound(b, "Q4");
  });

  test("Q5. concurrent fill versus cancellation", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "BTC", btc(1));
    await fund(b, 2, "USDT", usdt(10_000));
    const resting = await b.submit({ command: place(1, "sell", at(100), btc(1)) });
    assert.equal(resting.status, "accepted");
    const id = resting.status === "accepted" ? resting.transaction.acceptedOrder?.orderId as number : 0;

    const [fill, cancellation] = await Promise.all([
      b.submit({ command: place(2, "buy", at(100), btc(1)) }),
      b.submit({ command: cancel(1, id) }),
    ]);
    // FIFO decides: the fill was submitted first, so the cancel finds nothing.
    assert.equal(fill.status, "accepted");
    assert.equal(cancellation.status, "rejected");
    if (cancellation.status === "rejected") assert.equal(cancellation.code, "ORDER_NOT_CANCELLABLE");
    assert.equal(b.orderOf(id)?.status, "FILLED");
    assertSound(b, "Q5");
  });

  test("Q6. concurrent administrative credits", async () => {
    const { bus: b } = bus();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => b.submitAdmin({ command: credit(1 + (i % 5), "USDT", usdt(10)) })),
    );
    assert.equal(results.filter((r) => r.status === "accepted").length, 20);
    assert.equal(b.supplyOf("USDT"), usdt(200));
    for (let u = 1; u <= 5; u++) assert.equal(b.balanceOf(u, "USDT").available, usdt(40));
    assertSound(b, "Q6");
  });
});

// ═══ Idempotency ════════════════════════════════════════════════

describe("Stage C: idempotency", () => {
  test("Q7. a duplicate submitted before the original executes attaches to it", async () => {
    // WHICH INTERLEAVINGS ARE OBSERVABLE HERE.
    //
    // The Engine call is synchronous: once #executeOne begins, no other
    // JavaScript runs until it returns. So "a duplicate arriving mid-execution"
    // cannot happen in this architecture and is not simulated - fabricating an
    // await inside the mutation path to stage it would be inventing a hazard
    // the design does not have.
    //
    // What IS observable, and is the real pending-operation case, is a
    // duplicate arriving while the original sits in the QUEUE. Here the queue
    // is kept busy so the duplicate provably attaches rather than executing.
    const { bus: b } = bus({ yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(10_000));

    const filler = Array.from({ length: 20 }, (_, i) => b.submit({ command: place(1, "buy", at(60 + i), btc(0.05)) }));
    const first = b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "k-1" });
    const second = b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "k-1" });

    const [a, c] = await Promise.all([first, second]);
    await Promise.all(filler);
    assert.equal(a.status, "accepted");
    assert.equal(c.status, "accepted");
    if (a.status === "accepted" && c.status === "accepted") {
      assert.equal(j(a.transaction), j(c.transaction), "both see the same transaction");
      assert.equal(c.transaction.acceptedOrder?.orderId, a.transaction.acceptedOrder?.orderId);
    }
    // Exactly one order id was consumed by the pair.
    const matching = b.allOrders().filter((o) => o.price === at(100) && o.originalQty === btc(1));
    assert.equal(matching.length, 1, "a duplicate must not allocate a second order");
    assert.ok(b.stats.duplicatesServed >= 1);
    assertSound(b, "Q7");
  });

  test("Q8. a duplicate after completion returns the original immutable outcome", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    const first = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "done" });
    const again = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "done" });
    assert.equal(first.status, "accepted");
    assert.equal(again.status, "accepted");
    if (first.status !== "accepted" || again.status !== "accepted") return;
    assert.equal(j(first.transaction), j(again.transaction), "identical financial result");
    // The financial result is shared; only the envelope differs. Asserting
    // object identity here would re-assert the defect review 14 found: the
    // `duplicate` flag was false for every submission ever made.
    assert.equal(first.transaction, again.transaction, "the same frozen transaction, not a copy");
    assert.equal(first.duplicate, false);
    assert.equal(again.duplicate, true, "a retry must say so");
    assert.ok(Object.isFrozen(again));
    assert.equal(b.counters().nextOrderId, 2, "no second order id was consumed");
    assert.equal(b.allOrders().length, 1);
  });

  test("Q9. the same key with a different command is a conflict", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "same" });
    const conflict = await b.submit({ command: place(1, "buy", at(100), btc(2)), idempotencyKey: "same" });
    assert.equal(conflict.status, "idempotency-conflict");
    assert.equal(b.allOrders().length, 1, "a conflict executes nothing");
    // A different FIELD is also a conflict, not just a different quantity.
    const conflict2 = await b.submit({ command: place(1, "sell", at(100), btc(1)), idempotencyKey: "same" });
    assert.equal(conflict2.status, "idempotency-conflict");
  });

  test("Q10. the same textual key is independent across users and domains", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    await fund(b, 2, "USDT", usdt(10_000));
    const one = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "shared" });
    const two = await b.submit({ command: place(2, "buy", at(100), btc(1)), idempotencyKey: "shared" });
    assert.equal(one.status, "accepted");
    assert.equal(two.status, "accepted", "another user's identical key is a different operation");
    if (one.status === "accepted" && two.status === "accepted") {
      assert.notEqual(one.transaction.acceptedOrder?.orderId, two.transaction.acceptedOrder?.orderId);
    }
    // And the admin domain is separate again.
    const admin = await b.submitAdmin({ command: credit(1, "USDT", usdt(5)), idempotencyKey: "shared" });
    assert.equal(admin.status, "accepted", "the admin domain has its own namespace");
  });

  test("Q11. an admitted business rejection is cached", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(1));
    const first = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "poor" });
    assert.equal(first.status, "rejected");
    const again = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "poor" });
    assert.equal(again.status, "rejected");
    assert.equal(first.code, again.code);
    assert.equal(first.message, again.message);
    assert.equal(again.duplicate, true);
  });

  test("Q12. funding the account afterwards does not turn a cached rejection into a fill", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(1));
    const refused = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "retry-me" });
    assert.equal(refused.status, "rejected");

    await fund(b, 1, "USDT", usdt(10_000));
    const replay = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "retry-me" });
    assert.equal(replay.status, "rejected", "the decision was cached; the key is spent");
    assert.equal(b.allOrders().length, 0, "nothing was placed");

    // A genuinely new attempt needs a new key, and then it succeeds.
    const fresh = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "retry-me-2" });
    assert.equal(fresh.status, "accepted");
    assert.equal(b.allOrders().length, 1);
  });
});

// ═══ Capacity and backpressure ══════════════════════════════════

describe("Stage C: capacity", () => {
  test("Q13. queue exhaustion refuses before admission and consumes nothing", async () => {
    const { bus: b } = bus({ queueCapacity: 4, yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(1_000_000));
    const before = b.counters();
    // 40 submissions into a queue of 4, all in one tick.
    const results = await Promise.all(
      Array.from({ length: 40 }, () => b.submit({ command: place(1, "buy", at(90), btc(0.05)) })),
    );
    const full = results.filter((r) => r.status === "queue-full");
    const accepted = results.filter((r) => r.status === "accepted");
    assert.ok(full.length > 0, "some submissions must be refused");
    assert.equal(full.length + accepted.length, 40);
    for (const r of full) assert.equal(r.code, "QUEUE_FULL");
    // Every accepted command consumed exactly one order id; the refused ones none.
    assert.equal(b.counters().nextOrderId, before.nextOrderId + accepted.length);
    assert.equal(b.allOrders().length, accepted.length);
    assertSound(b, "Q13");
  });

  test("Q14. a duplicate lookup still resolves while the queue is full", async () => {
    const { bus: b } = bus({ queueCapacity: 2, yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(1_000_000));
    const original = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "lookup" });
    assert.equal(original.status, "accepted");

    // Fill the queue, then ask for the completed key in the same tick.
    const flood = Array.from({ length: 30 }, () => b.submit({ command: place(1, "buy", at(90), btc(0.05)) }));
    const duplicate = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "lookup" });
    assert.equal(duplicate.status, "accepted", "a lookup admits nothing, so a full queue is irrelevant to it");
    assert.equal(duplicate.status === "accepted" && original.status === "accepted"
      && duplicate.transaction === original.transaction, true, "the same transaction");
    assert.equal(duplicate.duplicate, true);
    const outcomes = await Promise.all(flood);
    assert.ok(outcomes.some((r) => r.status === "queue-full"), "the queue really was full");
  });

  test("Q15. registry exhaustion refuses new keys while existing ones stay resolvable", async () => {
    const { bus: b } = bus({ idempotencyCapacity: 3 });
    await fund(b, 1, "USDT", usdt(1_000_000));
    const kept: SubmissionOutcome[] = [];
    for (const k of ["a", "b", "c"]) {
      kept.push(await b.submit({ command: place(1, "buy", at(100), btc(0.05)), idempotencyKey: k }));
    }
    assert.equal(kept.every((r) => r.status === "accepted"), true);
    assert.equal(b.stats.registrySize, 3);

    const refused = await b.submit({ command: place(1, "buy", at(100), btc(0.05)), idempotencyKey: "d" });
    assert.equal(refused.status, "registry-full");
    assert.equal(b.allOrders().length, 3, "a refused key executes nothing");

    // Every existing key still resolves - nothing was evicted.
    for (let i = 0; i < 3; i++) {
      const again = await b.submit({ command: place(1, "buy", at(100), btc(0.05)), idempotencyKey: ["a", "b", "c"][i] as string });
      const original = kept[i] as SubmissionOutcome;
      assert.equal(again.status, original.status, "an existing key must still return its original outcome");
      if (again.status === "accepted" && original.status === "accepted") {
        assert.equal(again.transaction, original.transaction);
      }
      assert.equal(again.duplicate, true);
    }
    // And a submission WITHOUT a key is unaffected by registry capacity.
    const keyless = await b.submit({ command: place(1, "buy", at(100), btc(0.05)) });
    assert.equal(keyless.status, "accepted");
  });
});

// ═══ Input ownership and immutability ═══════════════════════════

describe("Stage C: input ownership", () => {
  test("Q16. mutating the caller's object after admission changes nothing", async () => {
    const { bus: b } = bus({ queueCapacity: 64, yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(1_000_000));
    // Keep the consumer busy so the mutation lands while the command is queued.
    const filler = Array.from({ length: 20 }, (_, i) => b.submit({ command: place(1, "buy", at(60 + i), btc(0.05)) }));

    const mine: Record<string, unknown> = { kind: "place", userId: 1, side: "buy", price: at(100).toString(), quantity: btc(1).toString() };
    const promise = b.submit({ command: mine });
    // Mutate every field, including the kind.
    mine["quantity"] = btc(500).toString();
    mine["price"] = at(999).toString();
    mine["side"] = "sell";
    mine["userId"] = 99;
    mine["kind"] = "cancel";

    const r = await promise;
    await Promise.all(filler);
    assert.equal(r.status, "accepted");
    if (r.status === "accepted") {
      const o = r.transaction.acceptedOrder;
      assert.equal(o?.price, at(100), "the price validated at admission is the one executed");
      assert.equal(o?.originalQty, btc(1));
      assert.equal(o?.side, "buy");
      assert.equal(o?.userId, 1);
      assert.equal(r.transaction.kind, "place");
    }
    assertSound(b, "Q16");
  });

  test("Q17. returned outcomes are immutable", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    const r = await b.submit({ command: place(1, "buy", at(100), btc(1)) });
    assert.equal(r.status, "accepted");
    if (r.status !== "accepted") return;
    const snapshot = j(r);
    let threw = 0;
    for (const attempt of [
      () => { (r as { status: string }).status = "rejected"; },
      () => { (r as { duplicate: boolean }).duplicate = true; },
      () => { (r.transaction as { transactionSeq: number }).transactionSeq = 99; },
      () => { (r.transaction.acceptedOrder as unknown as { openQty: bigint }).openQty = btc(99); },
      () => { (r.transaction.balanceUpdates as unknown as { push: (x: unknown) => void }).push({}); },
    ]) { try { attempt(); } catch { threw++; } }
    assert.equal(j(r), snapshot, "nothing may change by assignment");
    assert.ok(threw >= 3);
  });
});

// ═══ Lifecycle ══════════════════════════════════════════════════

describe("Stage C: lifecycle", () => {
  test("Q18. shutdown finishes pending commands", async () => {
    const { bus: b } = bus({ yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(1_000_000));
    const pending = Array.from({ length: 30 }, (_, i) => b.submit({ command: place(1, "buy", at(60 + i), btc(0.05)) }));
    const shutdown = b.shutdown();
    const outcomes = await Promise.all(pending);
    await shutdown;
    assert.equal(outcomes.every((r) => r.status === "accepted"), true,
      "a caller holding a promise for an admitted command gets its real outcome");
    assert.equal(b.stats.queueDepth, 0);
    assert.equal(b.allOrders().length, 30);
    assertSound(b, "Q18");
  });

  test("Q19. new submissions are refused once shutdown begins", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    const done = b.shutdown();
    const r = await b.submit({ command: place(1, "buy", at(100), btc(1)) });
    assert.equal(r.status, "shutting-down");
    assert.equal(r.code, "BUS_SHUTTING_DOWN");
    await done;
    assert.equal(b.allOrders().length, 0);
    // A completed key still resolves after shutdown: it admits nothing.
    const { bus: b2 } = bus();
    await fund(b2, 1, "USDT", usdt(10_000));
    const first = await b2.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "after" });
    await b2.shutdown();
    const again = await b2.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "after" });
    assert.equal(again.status === "accepted" && first.status === "accepted"
      && again.transaction === first.transaction, true);
    assert.equal(again.duplicate, true);
  });

  test("Q20. an internal failure leaves no authoritative mutation", async () => {
    const { bus: b, engine } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    const before = engine.diagnosticSnapshot();
    armApplyFault(engine, "planning");
    const r = await b.submit({ command: place(1, "buy", at(100), btc(1)) });
    assert.equal(r.status, "internal");
    assert.equal(b.poisoned, false);
    const after = engine.diagnosticSnapshot();
    assert.equal(after.accountsFingerprint, before.accountsFingerprint);
    assert.equal(after.storeFingerprint, before.storeFingerprint);
    assert.equal(j(after.counters), j(before.counters));
    // Still usable.
    const good = await b.submit({ command: place(1, "buy", at(100), btc(1)) });
    assert.equal(good.status, "accepted");
  });

  test("Q21-23. poisoning settles every waiting promise and stops all mutation", async () => {
    const { bus: b, engine } = bus({ yieldEvery: 1 });
    await fund(b, 1, "BTC", btc(10));
    await fund(b, 2, "USDT", usdt(100_000));
    await b.submit({ command: place(1, "sell", at(100), btc(1)) });
    const countersBefore = j(b.counters());

    // The poisoning command plus a backlog behind it, all in one tick.
    armApplyFault(engine, "afterAccounts");
    const all = [
      b.submit({ command: place(2, "buy", at(100), btc(1)) }),
      ...Array.from({ length: 10 }, () => b.submit({ command: place(2, "buy", at(95), btc(0.05)) })),
    ];
    const outcomes = await Promise.all(all);

    // 22. Every promise settled, none left hanging.
    assert.equal(outcomes.length, 11);
    assert.equal(outcomes[0]?.status, "poisoned", "the command that poisoned the engine reports it");
    for (const r of outcomes.slice(1)) {
      assert.equal(r.status, "poisoned", "everything queued behind it is refused deterministically");
    }
    // 23. No further financial mutation.
    assert.equal(b.poisoned, true);
    const d = engine.diagnosticSnapshot();
    assert.equal(j(d.counters), countersBefore, "counters never advanced");
    const later = await b.submit({ command: place(2, "buy", at(100), btc(1)) });
    assert.equal(later.status, "poisoned");
    // Diagnostics remain available and declare themselves unreliable.
    assert.equal(d.potentiallyInconsistent, true);
    assert.ok(d.invariantFailures.length > 0, "a half-applied transaction fails invariants");
  });

  test("Q24. the event loop stays responsive under a large backlog", async () => {
    const { bus: b } = bus({ queueCapacity: 4096, yieldEvery: 16 });
    await fund(b, 1, "USDT", usdt(100_000_000));

    let timerFired = 0;
    const ticker = setInterval(() => { timerFired++; }, 2);
    const backlog = Array.from({ length: 2_000 }, (_, i) => b.submit({ command: place(1, "buy", at(10 + (i % 80)), btc(0.05)) }));
    const results = await Promise.all(backlog);
    clearInterval(ticker);

    assert.equal(results.filter((r) => r.status === "accepted").length, 2_000);
    assert.ok(timerFired > 0, `a timer must fire during the drain; it fired ${timerFired} times`);
    assert.ok(b.stats.highWaterQueueDepth > 100, `the queue really did back up (${b.stats.highWaterQueueDepth})`);
    console.log(`#       Q24: 2,000 commands drained, timer fired ${timerFired}x, queue high-water ${b.stats.highWaterQueueDepth}`);
    assertSound(b, "Q24");
  });
});

// ═══ Differential, in actual execution order ════════════════════

describe("Stage C: differential in execution order", () => {
  test("Q25. a mixed concurrent workload matches the reference replayed in execution order", async () => {
    const SEED = 0xC0DE;
    const { bus: b } = bus({ queueCapacity: 2048, yieldEvery: 8 });
    const ref = new ReferenceExchange(REF_MARKET);
    const users = [1, 2, 3, 4];

    for (const u of users) {
      for (const [asset, amount] of [["BTC", btc(50)], ["USDT", usdt(20_000)]] as const) {
        await b.submitAdmin({ command: credit(u, asset, amount) });
        ref.credit(u, asset, amount);
      }
    }

    let seed = SEED >>> 0;
    const rnd = (): number => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 0x1_0000_0000; };
    const commands: Command[] = [];
    for (let i = 0; i < 300; i++) {
      if (rnd() < 0.2 && i > 20) {
        commands.push({ kind: "cancel", userId: users[Math.floor(rnd() * users.length)] as number, orderId: 1 + Math.floor(rnd() * 40) });
      } else {
        commands.push({
          kind: "place", userId: users[Math.floor(rnd() * users.length)] as number,
          side: rnd() < 0.5 ? "buy" : "sell", price: at(98 + Math.floor(rnd() * 5)),
          quantity: BigInt(1 + Math.floor(rnd() * 6)) * btc(0.05),
        });
      }
    }

    // Submitted all at once; the bus decides the order.
    const outcomes = await Promise.all(commands.map((c) => b.submit({
      command: c.kind === "place"
        ? place(c.userId, c.side, c.price, c.quantity)
        : cancel(c.userId, c.kind === "cancel" ? c.orderId : 0),
    })));

    // Replay against the reference in the order the bus actually executed -
    // which is FIFO here, but taken from transactionSeq rather than assumed.
    const executed = outcomes
      .map((o, i) => ({ o, c: commands[i] as Command }))
      .filter((x): x is { o: Extract<SubmissionOutcome, { status: "accepted" }>; c: Command } => x.o.status === "accepted")
      .sort((x, y) => x.o.transaction.transactionSeq - y.o.transaction.transactionSeq);

    for (const { c } of executed) {
      const r = c.kind === "place" ? ref.place(c.userId, c.side, c.price, c.quantity)
        : c.kind === "cancel" ? ref.cancel(c.userId, c.orderId)
        : ref.credit(c.userId, c.asset, c.amount);
      assert.equal(r.ok, true, `the reference refused a command the bus accepted: ${j(c)}`);
    }

    // Full state must agree.
    assert.deepEqual([...b.knownAccounts()], ref.knownAccounts());
    for (const u of users) {
      for (const asset of ["BTC", "USDT"]) {
        assert.equal(j(b.balanceOf(u, asset)), j(ref.balance(u, asset)), `balance ${u}/${asset}`);
      }
      }
    assert.equal(j(b.allOrders().map((o) => [o.orderId, o.openQty, o.executedQty, o.cancelledQty, o.status])),
      j(ref.allOrders().map((o) => [o.orderId, o.openQty, o.executedQty, o.cancelledQty, o.status])), "order lifecycle");
    assert.equal(b.bestBid(), ref.bestBid());
    assert.equal(b.bestAsk(), ref.bestAsk());
    assert.equal(j(b.counters()), j({ nextTransactionSeq: ref.nextSeq, nextOrderId: ref.nextOrderId, nextTradeId: ref.nextTradeId }));
    assertSound(b, "Q25");

    const accepted = outcomes.filter((r) => r.status === "accepted").length;
    const rejected = outcomes.filter((r) => r.status === "rejected").length;
    const fills = executed.reduce((a, x) => a + x.o.transaction.trades.length, 0);
    assert.ok(fills > 50, `expected meaningful fills, got ${fills}`);
    console.log(`#       Q25: seed 0x${SEED.toString(16)}, ${commands.length} submitted, ${accepted} accepted, ${rejected} rejected, ${fills} fills, execution order = submission order (FIFO)`);
  });
});

// ═══ Review 14 closure regressions ══════════════════════════════════

describe("Stage C closure: review 14 findings", () => {
  test("R14.1 a throwing observer cannot strand a promise, a key, or the consumer", async () => {
    // Before: the observer ran between the engine call and settlement. A throw
    // left the promise unsettled and its registry entry in flight while the
    // authoritative state change stood, killed the consumer permanently, and
    // escaped as an unhandled rejection.
    let armed = false;
    let observed = 0;
    const engine = new ExchangeEngine(MARKET_INPUT);
    const b = CommandBus.unsafeWithEngineForTests(engine, {
      observer: () => { observed++; if (armed) throw new Error("telemetry exporter down"); },
    });
    await fund(b, 1, "USDT", usdt(10_000));
    armed = true;

    const results = await Promise.all([
      b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "obs" }),
      b.submit({ command: place(1, "buy", at(99), btc(1)) }),
      b.submit({ command: place(1, "buy", at(1), btc(900_000)) }),      // rejected
    ]);
    assert.deepEqual(results.map((r) => r.status), ["accepted", "accepted", "rejected"],
      "every submission settles with its real outcome");
    assert.ok(b.stats.observerFailures >= 3, "observer failures are counted, not hidden");
    assert.equal(b.poisoned, false, "telemetry failure is not an exchange failure");

    // The consumer is still alive and the key still resolves.
    const later = await b.submit({ command: place(1, "buy", at(98), btc(1)) });
    assert.equal(later.status, "accepted");
    const retry = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "obs" });
    assert.equal(retry.status, "accepted");
    assert.equal(retry.duplicate, true);
    assertSound(b, "R14.1");
  });

  test("R14.2 an engine cannot be reached or shared through the ordinary API", () => {
    const b = new CommandBus(MARKET_INPUT);
    // Nothing enumerable or on the prototype hands back an engine.
    const names = [...Object.getOwnPropertyNames(b), ...Object.getOwnPropertyNames(Object.getPrototypeOf(b))];
    for (const n of names) {
      let v: unknown;
      try { v = (b as unknown as Record<string, unknown>)[n]; } catch { continue; }
      assert.ok(!(v instanceof ExchangeEngine), `${n} exposes the engine`);
    }
    // An engine is not a market, so the old call shape is now a type and a
    // runtime error rather than a silent bypass.
    assert.throws(() => new CommandBus(new ExchangeEngine(MARKET_INPUT) as unknown as object));

    // One engine, one writer - even through the test facility.
    const engine = new ExchangeEngine(MARKET_INPUT);
    CommandBus.unsafeWithEngineForTests(engine);
    assert.throws(() => CommandBus.unsafeWithEngineForTests(engine), /only one writer/);
  });

  test("R14.3 an escaped engine exception fail-stops the bus", async () => {
    const engine = new ExchangeEngine(MARKET_INPUT);
    const b = CommandBus.unsafeWithEngineForTests(engine, { yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(10_000));
    const healthy = engine.execute.bind(engine);
    let armed = true;
    // An exception from inside the mutation path, not a returned tier-2 fault.
    (engine as unknown as { execute: (raw: unknown) => unknown }).execute = (raw: unknown) => {
      if (armed) { armed = false; throw new Error("unexpected engine fault mid-mutation"); }
      return healthy(raw);
    };

    const outcomes = await Promise.all([
      b.submit({ command: place(1, "buy", at(100), btc(1)) }),
      ...Array.from({ length: 5 }, () => b.submit({ command: place(1, "buy", at(95), btc(0.05)) })),
    ]);
    for (const r of outcomes) {
      assert.equal(r.status, "poisoned", "nothing is left hanging and nothing else executes");
      if (r.status === "poisoned") assert.equal(r.code, "ENGINE_THREW");
    }
    assert.equal(b.poisoned, true);
    assert.equal(b.stats.failStopped, true);
    assert.equal(b.failStop?.code, "ENGINE_THREW");

    // Ordinary authoritative reads are blocked; diagnostics are not.
    for (const read of [
      () => b.balanceOf(1, "USDT"), () => b.counters(), () => b.allOrders(),
      () => b.bestBid(), () => b.supplyOf("USDT"), () => b.knownAccounts(),
    ]) assert.throws(read, /authoritative reads are unavailable/);
    assert.doesNotThrow(() => b.diagnosticSnapshot());
    assert.doesNotThrow(() => b.checkInvariants());

    // No rollback is claimed anywhere in what the caller is told.
    const after = await b.submit({ command: place(1, "buy", at(90), btc(1)) });
    assert.equal(after.status, "poisoned");
    assert.match(after.message, /No rollback is claimed|consistency of its state is unknown/);
    assert.doesNotMatch(after.message, /rolled back|was rolled back/);
  });

  test("R14.4 duplicate metadata is accurate while the financial result is shared", async () => {
    const { bus: b } = bus({ yieldEvery: 1 });
    await fund(b, 1, "USDT", usdt(100_000));

    // Completed retry.
    const first = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "done" });
    const retry = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: "done" });
    assert.equal(first.status, "accepted");
    assert.equal(retry.status, "accepted");
    assert.equal(first.duplicate, false);
    assert.equal(retry.duplicate, true);
    if (first.status === "accepted" && retry.status === "accepted") {
      assert.equal(first.transaction, retry.transaction, "the SAME frozen transaction, not a copy");
    }
    assert.ok(Object.isFrozen(first) && Object.isFrozen(retry));
    assert.notEqual(first, retry, "distinct envelopes");

    // Pending retry, attached while the original is queued behind a backlog.
    const filler = Array.from({ length: 20 }, (_u, i) => b.submit({ command: place(1, "buy", at(60 + i), btc(0.05)) }));
    const a = b.submit({ command: place(1, "buy", at(97), btc(1)), idempotencyKey: "pend" });
    const c = b.submit({ command: place(1, "buy", at(97), btc(1)), idempotencyKey: "pend" });
    const [ra, rc] = await Promise.all([a, c]);
    await Promise.all(filler);
    assert.equal(ra.duplicate, false);
    assert.equal(rc.duplicate, true);
    if (ra.status === "accepted" && rc.status === "accepted") {
      assert.equal(ra.transaction, rc.transaction);
    }
    // A pre-admission refusal is not a retry of anything.
    const refused = await b.submit({ command: { kind: "place", userId: 1, side: "sideways", price: "1", quantity: "1" } });
    assert.equal(refused.status, "invalid");
    assert.equal(refused.duplicate, false);
    assertSound(b, "R14.4");
  });

  test("R14.5 accessor properties on the submission envelope are rejected unrun", async () => {
    const { bus: b } = bus();
    await fund(b, 1, "USDT", usdt(10_000));
    let commandReads = 0;
    let keyReads = 0;
    const r = await b.submit({
      get command() { commandReads++; return place(1, "buy", at(100), btc(1)); },
      get idempotencyKey() { keyReads++; return "accessor"; },
    } as unknown as { command: unknown });
    assert.equal(r.status, "invalid");
    if (r.status === "invalid") assert.equal(r.code, "MALFORMED_REQUEST");
    assert.equal(commandReads + keyReads, 0, "no getter may run");
    assert.equal(b.allOrders().length, 0);

    // The key was read twice before, so a getter could have had one value
    // validated and another registered. A non-string key is refused outright.
    const nonString = await b.submit({ command: place(1, "buy", at(100), btc(1)), idempotencyKey: 42 as unknown as string });
    assert.equal(nonString.status, "invalid");
    if (nonString.status === "invalid") assert.equal(nonString.code, "INVALID_IDEMPOTENCY_KEY");

    // A prototype-bearing envelope is refused; a plain one still works.
    class Envelope { public command = place(1, "buy", at(100), btc(1)); }
    assert.equal((await b.submit(new Envelope())).status, "invalid");
    assert.equal((await b.submit({ command: place(1, "buy", at(100), btc(1)) })).status, "accepted");
  });

  test("R14.6 diagnostics are bounded, opt-in and immutable", async () => {
    const off = await (async () => { const { bus: x } = bus(); await fund(x, 1, "USDT", usdt(10_000)); return x; })();
    await off.submit({ command: place(1, "buy", at(100), btc(1)) });
    assert.deepEqual(off.executionOrder(), [], "no execution log unless asked for");
    assert.equal(off.stats.executionLogSize, 0);

    const { bus: b } = bus({ executionLogCapacity: 16, queueCapacity: 2048 });
    await fund(b, 1, "USDT", usdt(10_000_000));
    await Promise.all(Array.from({ length: 200 }, (_u, i) => b.submit({ command: place(1, "buy", at(10 + (i % 80)), btc(0.05)) })));
    const log = b.executionOrder();
    assert.equal(log.length, 16, "bounded: the oldest entries are evicted, not accumulated");
    assert.equal(b.stats.executionLogSize, 16);
    assert.ok(Object.isFrozen(log), "the array is frozen");
    assert.ok(log.every((e) => Object.isFrozen(e)), "and so is every entry");
    // Mutating what diagnostics returned must not be possible.
    assert.throws(() => { (log as unknown as ExecutionLogEntry[]).push({ kind: "x", status: "accepted" }); });

    // A duplicate storm must not grow storage per retry.
    const before = process.memoryUsage().heapUsed;
    const busy = Array.from({ length: 30 }, (_u, i) => b.submit({ command: place(1, "buy", at(60 + i), btc(0.05)) }));
    const dups = await Promise.all([
      b.submit({ command: place(1, "buy", at(93), btc(1)), idempotencyKey: "storm" }),
      ...Array.from({ length: 2_000 }, () => b.submit({ command: place(1, "buy", at(93), btc(1)), idempotencyKey: "storm" })),
    ]);
    await Promise.all(busy);
    assert.equal(dups.length, 2_001);
    assert.equal(dups.filter((d) => d.duplicate).length, 2_000);
    assert.equal(b.stats.registrySize <= 2_000, true, "one entry per key, not per retry");
    console.log(`#       R14.6: 2,000 retries of one key, registry ${b.stats.registrySize} entries, heap delta ${((process.memoryUsage().heapUsed - before) / 1048576).toFixed(1)} MiB`);
    assertSound(b, "R14.6");
  });
});
