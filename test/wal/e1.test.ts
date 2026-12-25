import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { armWalFault, disarmWalFault } from "../../src/wal/faults.js";
import { scanLog } from "../../src/wal/scanner.js";
import { ReferenceExchange, type RefMarket } from "../reference/ReferenceExchange.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const REF_MARKET: RefMarket = {
  base: "BTC", quote: "USDT", baseDecimals: 8, tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n, maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n, maxCreditAmount: 10n ** 18n,
};
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const J = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const dir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `e1-${n}-`));

type Req = { command: unknown; idempotencyKey?: string };
const place = (u: number, s: string, p: bigint, q: bigint, k?: string): Req => ({
  command: { kind: "place", userId: u, side: s, price: p.toString(), quantity: q.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});
const credit = (u: number, a: string, amt: bigint, k?: string): Req => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});
const cancel = (u: number, id: number, k?: string): Req => ({
  command: { kind: "cancel", userId: u, orderId: id },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});

interface Opened { x: DurableExchange; d: string }
function openGroup(name: string, options: Record<string, unknown> = {}): Opened {
  const d = dir(name);
  return {
    d,
    x: DurableExchange.open(d, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 32, maxBatchAgeMs: 50, queueCapacity: 4096, ...options,
    }),
  };
}
async function closeAndRemove(o: Opened): Promise<void> {
  await o.x.shutdown();
  fs.rmSync(o.d, { recursive: true, force: true });
}

function snapshot(x: DurableExchange): string {
  return J({
    counters: x.counters(),
    accounts: x.knownAccounts().map((u) => [u, x.balanceOf(u, "BTC"), x.balanceOf(u, "USDT")]),
    orders: x.allOrders(), bid: x.bestBid(), ask: x.bestAsk(),
  });
}

// ═══ Dependent decisions inside one batch ═══════════════════════

describe("Stage E: dependence within a batch", () => {
  test("E1. placements competing for insufficient funds are decided in order", async () => {
    const o = openGroup("compete");
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(100)));
      // Submitted together, so they land in one batch. Each is planned
      // against the state the previous one left, so exactly one is affordable.
      const results = await Promise.all(
        Array.from({ length: 8 }, () => o.x.submit(place(1, "buy", usdt(100), btc(1)))),
      );
      assert.equal(results.filter((r) => r.status === "accepted").length, 1, "only one is affordable");
      assert.equal(results.filter((r) => r.status === "rejected").length, 7);
      assert.equal(J(o.x.balanceOf(1, "USDT")), J({ available: 0n, locked: usdt(100) }));
      assert.deepEqual(o.x.checkInvariants(), []);
      // All eight are decisions, so all eight are in the log.
      assert.equal(o.x.watermarks().durableSeq, 9, "genesis + credit + eight decisions");
    } finally { await closeAndRemove(o); }
  });

  test("E2. a credit and a placement that spends it share a batch", async () => {
    const o = openGroup("creditthenplace");
    try {
      const [c, p] = await Promise.all([
        o.x.submitAdmin(credit(1, "USDT", usdt(10_000))),
        o.x.submit(place(1, "buy", usdt(100), btc(1))),
      ]);
      assert.equal(c.status, "accepted");
      assert.equal(p.status, "accepted", "the placement sees the credit that preceded it in the same batch");
      assert.deepEqual(o.x.checkInvariants(), []);
    } finally { await closeAndRemove(o); }
  });

  test("E3. several takers consume one maker in sequence", async () => {
    const o = openGroup("sharedmaker");
    try {
      await o.x.submitAdmin(credit(9, "BTC", btc(10)));
      for (const u of [1, 2, 3]) await o.x.submitAdmin(credit(u, "USDT", usdt(10_000)));
      await o.x.submit(place(9, "sell", usdt(100), btc(3)));

      const takers = await Promise.all([1, 2, 3].map((u) => o.x.submit(place(u, "buy", usdt(100), btc(1)))));
      assert.equal(takers.every((r) => r.status === "accepted"), true);
      const fills = takers.map((r) => (r.status === "accepted" ? r.transaction.trades.length : 0));
      assert.deepEqual(fills, [1, 1, 1], "each taker takes a slice of the same maker");
      assert.equal(o.x.orderOf(1)?.status, "FILLED", "the maker is exhausted exactly");
      assert.equal(o.x.orderOf(1)?.executedQty, btc(3));
      assert.deepEqual(o.x.checkInvariants(), []);
    } finally { await closeAndRemove(o); }
  });

  test("E4. a fill and then a cancellation of the same order", async () => {
    const o = openGroup("fillcancel");
    try {
      await o.x.submitAdmin(credit(1, "BTC", btc(10)));
      await o.x.submitAdmin(credit(2, "USDT", usdt(10_000)));
      const resting = await o.x.submit(place(1, "sell", usdt(100), btc(2)));
      assert.equal(resting.status, "accepted");
      const id = resting.status === "accepted" ? resting.transaction.acceptedOrder?.orderId as number : 0;

      const [fill, cancelled] = await Promise.all([
        o.x.submit(place(2, "buy", usdt(100), btc(1))),
        o.x.submit(cancel(1, id)),
      ]);
      assert.equal(fill.status, "accepted");
      assert.equal(cancelled.status, "accepted", "the remainder is still cancellable after a partial fill");
      const order = o.x.orderOf(id);
      assert.equal(order?.status, "CANCELLED");
      assert.equal(order?.executedQty, btc(1));
      assert.equal(order?.cancelledQty, btc(1));
      assert.equal(order?.openQty, 0n);
      assert.deepEqual(o.x.checkInvariants(), []);
    } finally { await closeAndRemove(o); }
  });

  test("E5. funds released by a cancellation are reusable in the same batch", async () => {
    const o = openGroup("reuse");
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(100)));
      const first = await o.x.submit(place(1, "buy", usdt(100), btc(1)));
      assert.equal(first.status, "accepted");
      const id = first.status === "accepted" ? first.transaction.acceptedOrder?.orderId as number : 0;
      assert.equal(o.x.balanceOf(1, "USDT").available, 0n, "everything is reserved");

      const [cancelled, reused] = await Promise.all([
        o.x.submit(cancel(1, id)),
        o.x.submit(place(1, "buy", usdt(100), btc(1))),
      ]);
      assert.equal(cancelled.status, "accepted");
      assert.equal(reused.status, "accepted", "the released reservation funds the next order in the same batch");
      assert.equal(J(o.x.balanceOf(1, "USDT")), J({ available: 0n, locked: usdt(100) }));
      assert.deepEqual(o.x.checkInvariants(), []);
    } finally { await closeAndRemove(o); }
  });

  test("E6. accepted and rejected decisions mix in one batch with correct sequences", async () => {
    const o = openGroup("mixed");
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(500)));
      await o.x.submitAdmin(credit(2, "BTC", btc(1)));
      const submissions = [
        o.x.submit(place(2, "sell", usdt(100), btc(1))),       // accepted, rests
        o.x.submit(place(1, "buy", usdt(100), btc(1))),        // accepted, fills
        o.x.submit(place(1, "buy", usdt(100), btc(100))),      // rejected, unaffordable
        o.x.submit(cancel(1, 9_999)),                          // rejected, no such order
        o.x.submit(place(1, "buy", usdt(100), btc(1))),        // accepted
      ];
      const r = await Promise.all(submissions);
      assert.deepEqual(r.map((x) => x.status), ["accepted", "accepted", "rejected", "rejected", "accepted"]);

      // Decision sequences cover everything; financial identifiers only the accepted.
      const w = o.x.watermarks();
      assert.equal(w.durableSeq, 7, "genesis + two credits + five decisions");
      assert.equal(o.x.counters().nextTransactionSeq, 6, "two credits + three accepted placements");
      assert.equal(o.x.counters().nextOrderId, 4, "three orders");
      assert.deepEqual(o.x.checkInvariants(), []);
    } finally { await closeAndRemove(o); }
  });
});

// ═══ Visibility and idempotency ═════════════════════════════════

describe("Stage E: visibility and idempotency", () => {
  test("E7. speculative state is never exposed as committed", async () => {
    const o = openGroup("visibility", { maxBatchSize: 64, maxBatchAgeMs: 10_000 });
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(100_000)));
      // A backlog large enough that a batch is still open when we look.
      const pending = Array.from({ length: 40 }, (_u, i) => o.x.submit(place(1, "buy", usdt(50 + i), btc(0.05))));

      // While decisions are applied but unsynchronised, committed reads refuse
      // rather than return state a crash could contradict.
      let refused = 0;
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((r) => setImmediate(r));
        if (o.x.watermarks().speculativeDecisions > 0) {
          assert.throws(() => o.x.balanceOf(1, "USDT"), /committed read is unavailable/);
          assert.throws(() => o.x.allOrders(), /committed read is unavailable/);
          assert.throws(() => o.x.counters(), /committed read is unavailable/);
          refused += 1;
          // Diagnostics and immutable configuration stay available.
          assert.doesNotThrow(() => o.x.watermarks());
          assert.doesNotThrow(() => o.x.batchStats());
          assert.equal(o.x.market.base, "BTC");
        }
      }
      await Promise.all(pending);
      assert.ok(refused > 0, "the speculative window must actually have been observed");
      assert.equal(o.x.watermarks().speculativeDecisions, 0);
      assert.doesNotThrow(() => o.x.balanceOf(1, "USDT"), "and reads work once published");
      assert.ok(o.x.batchStats().readsRefusedWhileSpeculative >= refused * 3);
    } finally { await closeAndRemove(o); }
  });

  test("E8. a retry during an open batch attaches to the pending decision", async () => {
    const o = openGroup("pendingdup", { maxBatchSize: 64, maxBatchAgeMs: 10_000 });
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(100_000)));
      const filler = Array.from({ length: 30 }, (_u, i) => o.x.submit(place(1, "buy", usdt(40 + i), btc(0.05))));
      const first = o.x.submit(place(1, "buy", usdt(100), btc(1), "shared"));
      const retry = o.x.submit(place(1, "buy", usdt(100), btc(1), "shared"));
      const conflicting = o.x.submit(place(1, "buy", usdt(100), btc(2), "shared"));

      const [a, b, c] = await Promise.all([first, retry, conflicting]);
      await Promise.all(filler);
      assert.equal(a.status, "accepted");
      assert.equal(b.status, "accepted");
      assert.equal(b.duplicate, true, "the retry attached rather than executing");
      if (a.status === "accepted" && b.status === "accepted") {
        assert.equal(a.transaction, b.transaction, "the same frozen transaction");
      }
      assert.equal(c.status, "idempotency-conflict", "a different command under the same key conflicts");

      // The duplicate consumed no identifier and appended no record.
      const before = o.x.watermarks().durableSeq;
      const again = await o.x.submit(place(1, "buy", usdt(100), btc(1), "shared"));
      assert.equal(again.duplicate, true);
      assert.equal(o.x.watermarks().durableSeq, before, "a cached duplicate appends nothing");
    } finally { await closeAndRemove(o); }
  });

  test("E9. watermarks advance only at their own boundaries", async () => {
    const o = openGroup("watermarks", { maxBatchSize: 64, maxBatchAgeMs: 10_000 });
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(100_000)));
      const pending = Array.from({ length: 300 }, (_u, i) => o.x.submit(place(1, "buy", usdt(10 + (i % 80)), btc(0.05))));

      let sawSpeculative = false;
      for (let i = 0; i < 20; i++) {
        await new Promise<void>((r) => setImmediate(r));
        const w = o.x.watermarks();
        // The ordering is an invariant at every instant, not just at rest.
        assert.ok(w.publishedSeq <= w.durableSeq, `published ${w.publishedSeq} exceeded durable ${w.durableSeq}`);
        assert.ok(w.publishedSeq <= w.appliedSeq, `published ${w.publishedSeq} exceeded applied ${w.appliedSeq}`);
        assert.ok(w.durableSeq <= w.appendedSeq, `durable ${w.durableSeq} exceeded appended ${w.appendedSeq}`);
        assert.ok(w.appliedSeq <= w.appendedSeq, "nothing is applied before it is appended");
        if (w.speculativeDecisions > 0) {
          sawSpeculative = true;
          assert.ok(w.appendedSeq > w.durableSeq, "speculative means appended beyond the barrier");
        }
      }
      await Promise.all(pending);
      assert.ok(sawSpeculative, "the test must actually have observed a speculative window");
      const w = o.x.watermarks();
      assert.equal(w.publishedSeq, w.durableSeq);
      assert.equal(w.durableSeq, w.appendedSeq);
      assert.equal(w.appendedOffset, w.durableOffset);
    } finally { await closeAndRemove(o); }
  });
});

// ═══ Batch policy ═══════════════════════════════════════════════

describe("Stage E: batch policy", () => {
  test("E10. each trigger fires, and achieved sizes are reported not assumed", async () => {
    // Size trigger: a long backlog with a generous age allowance.
    const bySize = openGroup("bysize", { maxBatchSize: 8, maxBatchAgeMs: 10_000, queueCapacity: 4096 });
    try {
      await bySize.x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      await Promise.all(Array.from({ length: 200 }, (_u, i) => bySize.x.submit(place(1, "buy", usdt(10 + (i % 80)), btc(0.05)))));
      const s = bySize.x.batchStats();
      assert.ok(s.flushesBySizeTrigger > 0, "the size cap must be reached under a backlog");
      assert.ok(Object.keys(s.sizeHistogram).includes("8"), `achieved sizes ${J(s.sizeHistogram)} should include the cap`);
      for (const size of Object.keys(s.sizeHistogram)) {
        assert.ok(Number(size) <= 8, "no batch may exceed the configured maximum");
      }
    } finally { await closeAndRemove(bySize); }

    // Queue-empty trigger: a lone command is not held waiting for a batch.
    const lone = openGroup("lone", { maxBatchSize: 32, maxBatchAgeMs: 10_000 });
    try {
      const started = Date.now();
      await lone.x.submitAdmin(credit(1, "USDT", usdt(10_000)));
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1_000, `a lone command waited ${elapsed} ms; it must not be delayed to fill a batch`);
      const s = lone.x.batchStats();
      assert.ok(s.flushesByQueueEmpty > 0);
      assert.deepEqual(Object.keys(s.sizeHistogram), ["1"], "low load means batches of one");
    } finally { await closeAndRemove(lone); }

    // Age trigger: a tiny allowance with a backlog.
    const byAge = openGroup("byage", { maxBatchSize: 1_000, maxBatchAgeMs: 0.2, queueCapacity: 4096 });
    try {
      await byAge.x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      await Promise.all(Array.from({ length: 200 }, (_u, i) => byAge.x.submit(place(1, "buy", usdt(10 + (i % 80)), btc(0.05)))));
      const s = byAge.x.batchStats();
      assert.ok(s.flushesByAge > 0, "a short age allowance must bound the batch");
      assert.ok(s.flushesBySizeTrigger === 0, "and the size cap of 1000 is never reached");
    } finally { await closeAndRemove(byAge); }
  });

  test("E11. admission stays bounded while a synchronisation is in flight", async () => {
    const o = openGroup("backpressure", { queueCapacity: 32, maxBatchSize: 8, maxBatchAgeMs: 10_000 });
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      const results = await Promise.all(
        Array.from({ length: 400 }, (_u, i) => o.x.submit(place(1, "buy", usdt(10 + (i % 80)), btc(0.05)))),
      );
      const full = results.filter((r) => r.status === "queue-full").length;
      const accepted = results.filter((r) => r.status === "accepted").length;
      assert.ok(full > 0, "backpressure must still apply during group commit");
      assert.equal(full + accepted, 400);
      assert.equal(o.x.allOrders().length, accepted, "every accepted order exists and no refused one does");
      assert.deepEqual(o.x.checkInvariants(), []);
    } finally { await closeAndRemove(o); }
  });
});

// ═══ Failure handling ═══════════════════════════════════════════

describe("Stage E: batch failure", () => {
  test("E12. a failed synchronisation settles every parked caller as uncertain", async () => {
    const o = openGroup("syncfail", { maxBatchSize: 64, maxBatchAgeMs: 10_000 });
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      armWalFault({ kind: "fsync-error" });
      const results = await Promise.all(
        Array.from({ length: 12 }, (_u, i) => o.x.submit(place(1, "buy", usdt(40 + i), btc(0.05)))),
      );
      disarmWalFault();

      // Every promise is settled - none left hanging - and each says the
      // durability of its decision is UNKNOWN, not that it failed.
      assert.equal(results.length, 12);
      for (const r of results) {
        assert.equal(r.status, "poisoned");
        if (r.status === "poisoned") {
          assert.equal(r.code, "DURABILITY_UNKNOWN");
          assert.match(r.message, /whether its record survived is unknown|never covered by a successful synchronisation/);
          assert.match(r.message, /no rollback is claimed/i);
        }
      }
      assert.equal(o.x.poisoned, true);
      assert.throws(() => o.x.balanceOf(1, "USDT"), /unavailable/);
      // Nothing further is accepted.
      const after = await o.x.submit(place(1, "buy", usdt(50), btc(1)));
      assert.equal(after.status, "poisoned");
    } finally {
      disarmWalFault();
      await o.x.shutdown();
      // Recovery reconstructs whatever prefix survived, and refuses nothing
      // valid: the appended frames are complete, so they replay.
      const again = DurableExchange.open(o.d, MARKET_INPUT, { durability: "group-commit" });
      assert.deepEqual(again.checkInvariants(), []);
      await again.shutdown();
      fs.rmSync(o.d, { recursive: true, force: true });
    }
  });

  test("E13. a failed append partway through a batch stops the exchange", async () => {
    const o = openGroup("appendfail", { maxBatchSize: 64, maxBatchAgeMs: 10_000 });
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      const first = await o.x.submit(place(1, "buy", usdt(100), btc(1)));
      assert.equal(first.status, "accepted");

      armWalFault({ kind: "write-error", bytes: 13 });
      const results = await Promise.all(
        Array.from({ length: 6 }, (_u, i) => o.x.submit(place(1, "buy", usdt(40 + i), btc(0.05)))),
      );
      disarmWalFault();
      assert.equal(results.every((r) => r.status === "poisoned"), true, "every caller is settled");
      assert.equal(o.x.poisoned, true);
      // Shutdown after a fail-stop must not retry the barrier.
      await o.x.shutdown();

      const scan = scanLog(o.d);
      assert.notEqual(scan.kind, "corrupt", "a failed append leaves a repairable tail, not corruption");
      const again = DurableExchange.open(o.d, MARKET_INPUT, { durability: "group-commit" });
      assert.deepEqual(again.checkInvariants(), []);
      assert.ok(again.allOrders().length >= 1, "the decision that succeeded before the failure survives");
      await again.shutdown();
    } finally {
      disarmWalFault();
      fs.rmSync(o.d, { recursive: true, force: true });
    }
  });

  test("E14. shutdown synchronises the final partial batch", async () => {
    const o = openGroup("shutdownflush", { maxBatchSize: 1_000, maxBatchAgeMs: 10_000 });
    await o.x.submitAdmin(credit(1, "USDT", usdt(100_000)));
    const pending = Array.from({ length: 25 }, (_u, i) => o.x.submit(place(1, "buy", usdt(40 + i), btc(0.05))));
    const shutdown = o.x.shutdown();
    const results = await Promise.all(pending);
    await shutdown;

    assert.equal(results.every((r) => r.status === "accepted"), true, "admitted work is finished and acknowledged");
    // The requirement is that the final partial batch is synchronised before
    // the journal closes - not which trigger did it. In practice the drain's
    // own queue-empty check usually gets there first, and the shutdown path is
    // the safety net for the case where it does not.
    const stats = o.x.batchStats();
    assert.ok(stats.flushesByShutdown + stats.flushesByQueueEmpty > 0, "the final batch was synchronised");
    assert.equal(o.x.watermarks().speculativeDecisions, 0, "nothing is left applied-but-unsynchronised");

    const again = DurableExchange.open(o.d, MARKET_INPUT, { durability: "group-commit" });
    assert.equal(again.allOrders().length, 25, "and every acknowledged decision is durable");
    assert.deepEqual(again.checkInvariants(), []);
    await again.shutdown();
    fs.rmSync(o.d, { recursive: true, force: true });
  });
});

// ═══ Recovery and equivalence ═══════════════════════════════════

describe("Stage E: recovery and equivalence", () => {
  test("E15. consecutive recoveries are stable, and rejections still replay", async () => {
    const d = dir("consecutive");
    try {
      const first = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await first.submitAdmin(credit(1, "USDT", usdt(1)));
      const poor = await first.submit(place(1, "buy", usdt(100), btc(1), "poor"));
      assert.equal(poor.status, "rejected");
      await first.submitAdmin(credit(1, "USDT", usdt(100_000)));
      const before = snapshot(first);
      await first.shutdown();

      for (let round = 0; round < 3; round++) {
        const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
        assert.equal(snapshot(x), before, `recovery ${round} must be identical`);
        assert.deepEqual(x.checkInvariants(), []);
        // The rejection stays rejected under its key, even though the account
        // has since been funded.
        const retry = await x.submit(place(1, "buy", usdt(100), btc(1), "poor"));
        assert.equal(retry.status, "rejected");
        assert.equal(retry.duplicate, true);
        assert.equal(x.allOrders().length, 0);
        await x.shutdown();
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("E16. both durability modes produce identical financial outcomes", async () => {
    // The same seeded workload through per-decision and group-commit, each
    // compared with the independent reference matcher.
    for (const seed of [0xE1, 0x5EED, 0xBEEF]) {
      const commands: Array<{ u: number; side: string; p: bigint; q: bigint }> = [];
      let s = seed >>> 0;
      const rnd = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
      for (let i = 0; i < 150; i++) {
        commands.push({
          u: 1 + Math.floor(rnd() * 4), side: rnd() < 0.5 ? "buy" : "sell",
          p: usdt(98 + Math.floor(rnd() * 5)), q: BigInt(1 + Math.floor(rnd() * 4)) * btc(0.05),
        });
      }

      const run = async (mode: "per-decision" | "group-commit"): Promise<string> => {
        const o = openGroup(`equiv-${mode}-${seed}`, { durability: mode });
        try {
          for (const u of [1, 2, 3, 4]) {
            await o.x.submitAdmin(credit(u, "BTC", btc(20)));
            await o.x.submitAdmin(credit(u, "USDT", usdt(20_000)));
          }
          await Promise.all(commands.map((c) => o.x.submit(place(c.u, c.side, c.p, c.q))));
          assert.deepEqual(o.x.checkInvariants(), []);
          return snapshot(o.x);
        } finally { await closeAndRemove(o); }
      };

      const perDecision = await run("per-decision");
      const grouped = await run("group-commit");
      assert.equal(grouped, perDecision, `seed 0x${seed.toString(16)}: the two modes must agree exactly`);

      // And both agree with the reference.
      const ref = new ReferenceExchange(REF_MARKET);
      for (const u of [1, 2, 3, 4]) { ref.credit(u, "BTC", btc(20)); ref.credit(u, "USDT", usdt(20_000)); }
      for (const c of commands) ref.place(c.u, c.side as "buy" | "sell", c.p, c.q);
      const o = openGroup(`refcheck-${seed}`);
      try {
        for (const u of [1, 2, 3, 4]) {
          await o.x.submitAdmin(credit(u, "BTC", btc(20)));
          await o.x.submitAdmin(credit(u, "USDT", usdt(20_000)));
        }
        await Promise.all(commands.map((c) => o.x.submit(place(c.u, c.side, c.p, c.q))));
        assert.equal(J(o.x.allOrders().map((ord) => [ord.orderId, ord.openQty, ord.executedQty, ord.cancelledQty, ord.status])),
          J(ref.allOrders().map((ord) => [ord.orderId, ord.openQty, ord.executedQty, ord.cancelledQty, ord.status])),
          `seed 0x${seed.toString(16)}: order lifecycle must match the reference`);
        for (const u of [1, 2, 3, 4]) {
          for (const asset of ["BTC", "USDT"]) {
            assert.equal(J(o.x.balanceOf(u, asset)), J(ref.balance(u, asset)), `balance ${u}/${asset}`);
          }
        }
        assert.equal(o.x.bestBid(), ref.bestBid());
        assert.equal(o.x.bestAsk(), ref.bestAsk());
      } finally { await closeAndRemove(o); }
    }
    console.log("#       E16: three seeded workloads agree across both modes and the reference matcher");
  });

  test("E17. a valid prefix of unacknowledged decisions recovers", async () => {
    const o = openGroup("prefix", { maxBatchSize: 1_000, maxBatchAgeMs: 10_000 });
    let expected = 0;
    try {
      await o.x.submitAdmin(credit(1, "USDT", usdt(100_000)));
      // Appended and applied, then the barrier fails: these were never
      // acknowledged, but their frames are complete.
      armWalFault({ kind: "fsync-error" });
      const results = await Promise.all(
        Array.from({ length: 10 }, (_u, i) => o.x.submit(place(1, "buy", usdt(40 + i), btc(0.05)))),
      );
      disarmWalFault();
      assert.equal(results.every((r) => r.status === "poisoned"), true);
      expected = 10;
    } finally { disarmWalFault(); await o.x.shutdown(); }

    const again = DurableExchange.open(o.d, MARKET_INPUT, { durability: "group-commit" });
    assert.deepEqual(again.checkInvariants(), []);
    // Complete frames survived the failed barrier on this filesystem, so they
    // replay. A retry of one of those keys would be a duplicate; a key absent
    // from the surviving log would execute as a new attempt - which is why no
    // promise is made that every unacknowledged key is recovered.
    assert.equal(again.allOrders().length, expected,
      "the surviving valid prefix is reconstructed, no more and no less");
    await again.shutdown();
    fs.rmSync(o.d, { recursive: true, force: true });
  });
});
