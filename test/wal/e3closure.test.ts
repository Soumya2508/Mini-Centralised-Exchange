import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange, WalRecoveryError } from "../../src/wal/DurableExchange.js";
import { armWalFault, disarmWalFault } from "../../src/wal/faults.js";
import { scanLog } from "../../src/wal/scanner.js";
import { LOG_FILENAME, WalWriter } from "../../src/wal/writer.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const J = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const dir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `e3-${n}-`));

type Req = { command: unknown; idempotencyKey?: string };
const place = (u: number, s: string, p: bigint, q: bigint, k?: string): Req => ({
  command: { kind: "place", userId: u, side: s, price: p.toString(), quantity: q.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});
const credit = (u: number, a: string, amt: bigint, k?: string): Req => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});

function rewriteFrame(d: string, index: number, mutate: (body: Record<string, unknown>) => void): void {
  const scan = scanLog(d);
  if (scan.kind !== "clean") throw new Error(`expected a clean log, got ${scan.kind}`);
  const frame = scan.frames[index];
  if (frame === undefined) throw new Error(`no frame ${index}`);
  const body = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
  mutate(body);
  const file = path.join(d, LOG_FILENAME);
  fs.writeFileSync(file, fs.readFileSync(file).subarray(0, frame.offset));
  const w = WalWriter.open(d, frame.offset);
  w.appendDurable(Buffer.from(JSON.stringify(body), "utf8"));
  w.close();
}

describe("Stage E closure: review 16 findings", () => {
  test("R16.1 ordinary reads are refused for the whole uncommitted window", async () => {
    // The guard tested #parked.length, and #flushBatch cleared that array
    // BEFORE awaiting the barrier - so mid-synchronisation it saw an empty
    // array and permitted reads of privately applied state. Reproduced: a
    // balance read returned 490,000,000 locked across five orders while the
    // speculative metric reported zero, because the metric came from the same
    // array. The barrier is paused here so the window is deterministic.
    const d = dir("visibility");
    const x = DurableExchange.open(d, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 64, maxBatchAgeMs: 10_000, queueCapacity: 1024,
    });
    try {
      await x.submitAdmin(credit(1, "USDT", usdt(100_000)));
      const committed = J(x.balanceOf(1, "USDT"));

      const attempts: Array<{ what: string; refused: boolean }> = [];
      armWalFault({
        kind: "fsync-delay", ms: 60,
        onEnter: () => {
          // Every ordinary financial read, from inside the in-flight barrier.
          for (const [what, read] of [
            ["balance", (): unknown => x.balanceOf(1, "USDT")],
            ["orders", (): unknown => x.allOrders()],
            ["book", (): unknown => x.bestBid()],
            ["counters", (): unknown => x.counters()],
            ["supply", (): unknown => x.supplyOf("USDT")],
            ["accounts", (): unknown => x.knownAccounts()],
          ] as const) {
            let refused = false;
            try { read(); } catch { refused = true; }
            attempts.push({ what, refused });
          }
          // Diagnostics stay available, and report the window honestly.
          assert.ok(x.watermarks().speculativeDecisions > 0,
            "the speculative metric must count decisions covered by an in-flight barrier");
          assert.ok(x.watermarks().appendedSeq > x.watermarks().durableSeq,
            "appended must be ahead of durable mid-barrier");
        },
      });
      const results = await Promise.all(
        Array.from({ length: 5 }, (_u, i) => x.submit(place(1, "buy", usdt(100 - i), btc(1)))),
      );
      disarmWalFault();

      assert.equal(attempts.length, 6, "the paused barrier must actually have been entered");
      for (const a of attempts) {
        assert.equal(a.refused, true, `${a.what} must be refused while the barrier is in flight`);
      }
      assert.equal(results.every((r) => r.status === "accepted"), true);
      // Once published, reads work and show the committed effect.
      assert.doesNotThrow(() => x.balanceOf(1, "USDT"));
      assert.notEqual(J(x.balanceOf(1, "USDT")), committed);
      assert.equal(x.watermarks().speculativeDecisions, 0);
    } finally {
      disarmWalFault();
      await x.shutdown();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test("R16.2 all four boundaries are maintained, in both modes and after recovery", async () => {
    for (const mode of ["per-decision", "group-commit"] as const) {
      const d = dir(`marks-${mode}`);
      try {
        const a = DurableExchange.open(d, MARKET_INPUT, { durability: mode });
        // Genesis is decision 0 and already durable: the boundaries are its
        // sequence and the offset after its frame, not zero bytes.
        const g = a.watermarks();
        assert.equal(g.durableSeq, 0);
        assert.ok(g.durableOffset > 0, `${mode}: genesis offset must be represented`);
        assert.equal(g.appendedOffset, g.durableOffset);

        await a.submitAdmin(credit(1, "USDT", usdt(1)));
        // A batch ending in a rejection: publication must not outrun apply.
        const poor = await a.submit(place(1, "buy", usdt(100), btc(1)));
        assert.equal(poor.status, "rejected");

        const w = a.watermarks();
        assert.ok(w.publishedSeq <= w.durableSeq, `${mode}: published exceeded durable`);
        assert.ok(w.publishedSeq <= w.appliedSeq, `${mode}: published ${w.publishedSeq} exceeded applied ${w.appliedSeq}`);
        assert.ok(w.durableSeq <= w.appendedSeq, `${mode}: durable exceeded appended`);
        assert.ok(w.appliedSeq <= w.appendedSeq, `${mode}: applied exceeded appended`);
        // At a healthy idle committed boundary all four agree.
        assert.equal(w.appendedSeq, w.publishedSeq, `${mode}: idle boundaries must agree`);
        assert.equal(w.appliedSeq, w.publishedSeq);
        assert.equal(w.durableSeq, w.publishedSeq);
        assert.equal(w.speculativeDecisions, 0);
        // A rejection advances the decision sequence but no financial counter.
        assert.equal(a.counters().nextOrderId, 1, "a rejection allocates no order id");
        const atShutdown = a.watermarks();
        await a.shutdown();

        // Reopening a non-empty log restores the boundaries, not zeroes.
        const b = DurableExchange.open(d, MARKET_INPUT, { durability: mode });
        const r = b.watermarks();
        assert.equal(r.publishedSeq, atShutdown.publishedSeq, `${mode}: recovered published boundary`);
        assert.equal(r.durableSeq, atShutdown.durableSeq);
        assert.equal(r.appliedSeq, atShutdown.appliedSeq);
        assert.equal(r.appendedSeq, atShutdown.appendedSeq);
        assert.equal(r.durableOffset, atShutdown.durableOffset, `${mode}: recovered offset`);
        await b.shutdown();
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }

    // A rejection-only batch.
    const d2 = dir("rejonly");
    try {
      const x = DurableExchange.open(d2, MARKET_INPUT, { durability: "group-commit", maxBatchAgeMs: 10_000 });
      await x.submitAdmin(credit(1, "USDT", usdt(1)));
      const all = await Promise.all(Array.from({ length: 6 }, () => x.submit(place(1, "buy", usdt(100), btc(1)))));
      assert.equal(all.every((r) => r.status === "rejected"), true);
      const w = x.watermarks();
      assert.equal(w.publishedSeq, w.appliedSeq, "a rejection-only batch keeps applied level with published");
      assert.equal(w.publishedSeq, w.durableSeq);
      assert.equal(x.counters().nextTransactionSeq, 2, "only the credit was a financial transaction");
      await x.shutdown();
    } finally { fs.rmSync(d2, { recursive: true, force: true }); }
  });

  test("R16.3 ownership is held until the final flush completes", async () => {
    const d = dir("ownership");
    const x = DurableExchange.open(d, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 1_000, maxBatchAgeMs: 10_000, queueCapacity: 4096,
    });
    try {
      await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      // Overlapping waves: a second wave is submitted while the first is still
      // being drained, so a released-too-early consumer would let a second
      // drain begin mid-synchronisation.
      const first = Array.from({ length: 40 }, (_u, i) => x.submit(place(1, "buy", usdt(40 + i), btc(0.05))));
      await new Promise<void>((r) => setImmediate(r));
      const second = Array.from({ length: 40 }, (_u, i) => x.submit(place(1, "buy", usdt(90 + i), btc(0.05))));
      const shutdown = x.shutdown();
      const results = await Promise.all([...first, ...second]);
      await shutdown;

      assert.equal(results.every((r) => r.status === "accepted"), true, "every admitted command is acknowledged");
      assert.equal(x.watermarks().speculativeDecisions, 0, "nothing is left mid-flight");
      const w = x.watermarks();
      assert.equal(w.publishedSeq, w.durableSeq, "and everything acknowledged is durable");

      const again = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(again.allOrders().length, 80);
      assert.deepEqual(again.checkInvariants(), []);
      await again.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R16.4 settlement that conserves assets but pays the wrong account is refused", async () => {
    const base = async (): Promise<string> => {
      const d = dir("settle");
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "per-decision" });
      await a.submitAdmin(credit(1, "USDT", usdt(100_000)));
      await a.submitAdmin(credit(2, "BTC", btc(10)));
      await a.submitAdmin(credit(3, "USDT", usdt(100_000)));
      await a.submit(place(2, "sell", usdt(100), btc(1)));
      const fill = await a.submit(place(1, "buy", usdt(120), btc(1)));   // price improvement
      assert.equal(fill.status, "accepted");
      await a.shutdown();
      return d;
    };

    const cases: ReadonlyArray<readonly [string, (b: Record<string, unknown>) => void, RegExp]> = [
      ["the seller's proceeds diverted to an unrelated account", (b) => {
        const t = b["transaction"] as Record<string, unknown>;
        const balances = t["balanceUpdates"] as Record<string, unknown>[];
        // Relabel the seller's credit as user 3's. Every asset still conserves.
        for (const u of balances) {
          if (u["userId"] === 2 && u["asset"] === "USDT") u["userId"] = 3;
        }
      }, /does not affect|changes nothing for user 2/],
      ["a refund larger than the over-reservation", (b) => {
        const t = b["transaction"] as Record<string, unknown>;
        t["overReservationRefund"] = usdt(50).toString();
      }, /recorded refund .* does not equal the over-reservation/],
      ["a buyer credited more base than was traded", (b) => {
        const t = b["transaction"] as Record<string, unknown>;
        const balances = t["balanceUpdates"] as Record<string, unknown>[];
        for (const u of balances) {
          if (u["userId"] === 1 && u["asset"] === "BTC") u["availableAfter"] = btc(2).toString();
        }
      }, /implies|does not match the recorded execution/],
      ["an extra balance update for an untouched account", (b) => {
        const t = b["transaction"] as Record<string, unknown>;
        const balances = t["balanceUpdates"] as Record<string, unknown>[];
        balances.push({ userId: 3, asset: "USDT", availableAfter: usdt(100_000).toString(), lockedAfter: "0" });
      }, /which this execution does not affect/],
    ];

    for (const [what, mutate, expected] of cases) {
      const d = await base();
      try {
        rewriteFrame(d, 5, mutate);
        assert.throws(() => DurableExchange.open(d, MARKET_INPUT, { durability: "per-decision" }), (e: unknown) => {
          assert.match((e as Error).message, expected, `${what}: unexpected reason`);
          return e instanceof WalRecoveryError;
        }, `${what} must be refused`);
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }

    // And the untouched log still recovers, so none of the above is vacuous.
    const clean = await base();
    const ok = DurableExchange.open(clean, MARKET_INPUT, { durability: "per-decision" });
    assert.deepEqual(ok.checkInvariants(), []);
    // Price improvement really happened, so the refund path was exercised.
    assert.equal(ok.balanceOf(1, "USDT").locked, 0n);
    await ok.shutdown();
    fs.rmSync(clean, { recursive: true, force: true });
  });

  test("R16.4b a trade above the taker's limit is refused", async () => {
    const d = dir("limit");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "per-decision" });
      await a.submitAdmin(credit(1, "USDT", usdt(100_000)));
      await a.submitAdmin(credit(2, "BTC", btc(10)));
      await a.submit(place(2, "sell", usdt(100), btc(1)));
      await a.submit(place(1, "buy", usdt(100), btc(1)));
      await a.shutdown();

      // Lower the TAKER's limit below the price it executed at, keeping the
      // identity consistent with the new limit. The maker still rests at 100
      // and the trade is still at 100, so the maker-price rule holds - what
      // breaks is that a buy capped at 90 executed at 100.
      rewriteFrame(d, 4, (b) => {
        const t = b["transaction"] as Record<string, unknown>;
        const o = t["acceptedOrder"] as Record<string, unknown>;
        o["price"] = usdt(90).toString();
        b["identity"] = ["place", 1, "buy", usdt(90).toString(), btc(1).toString()].join("\u0000");
      });
      assert.throws(() => DurableExchange.open(d, MARKET_INPUT, { durability: "per-decision" }), (e: unknown) =>
        e instanceof WalRecoveryError && /above the buy order's limit of/.test(e.message),
        "the limit rule must be the one that fires");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R16.4c a rejection record's namespace is validated", async () => {
    const d = dir("rejns");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "per-decision" });
      await a.submitAdmin(credit(1, "USDT", usdt(1)));
      const poor = await a.submit(place(1, "buy", usdt(100), btc(1), "poor"));
      assert.equal(poor.status, "rejected");
      await a.shutdown();

      rewriteFrame(d, 2, (b) => { b["userId"] = 9; });
      assert.throws(() => DurableExchange.open(d, MARKET_INPUT, { durability: "per-decision" }), (e: unknown) =>
        e instanceof WalRecoveryError && /names user 1 but the record's user is 9/.test(e.message));
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R16.4d a self-trade settles to one account correctly", async () => {
    const d = dir("selftrade");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin(credit(1, "USDT", usdt(100_000)));
      await a.submitAdmin(credit(1, "BTC", btc(10)));
      await a.submit(place(1, "sell", usdt(100), btc(1)));
      const self = await a.submit(place(1, "buy", usdt(100), btc(1)));
      assert.equal(self.status, "accepted", "self-trading is permitted by policy");
      if (self.status === "accepted") {
        assert.equal(self.transaction.trades.length, 1);
        assert.equal(self.transaction.trades[0]?.buyerUserId, 1);
        assert.equal(self.transaction.trades[0]?.sellerUserId, 1);
      }
      const before = J(a.balanceOf(1, "BTC"));
      await a.shutdown();

      // Recovery must accept it: the quote leg nets out and the base leg moves
      // from locked to available for the same account.
      const b = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(J(b.balanceOf(1, "BTC")), before, "a self-trade round-trips through recovery");
      assert.deepEqual(b.checkInvariants(), []);
      await b.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});
