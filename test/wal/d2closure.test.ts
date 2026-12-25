import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket } from "../../src/domain/units.js";
import { ExchangeEngine } from "../../src/engine/ExchangeEngine.js";
import { DurableExchange, WalRecoveryError } from "../../src/wal/DurableExchange.js";
import { Journal, readLog, MAX_REJECTION_MESSAGE } from "../../src/wal/journal.js";
import { LOCK_FILENAME } from "../../src/wal/lock.js";
import { LOG_FILENAME, WalWriter } from "../../src/wal/writer.js";
import { scanLog } from "../../src/wal/scanner.js";
import { armWalFault, disarmWalFault } from "../../src/wal/faults.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET = createMarket(MARKET_INPUT);
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const dir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `d2c-${n}-`));
type Req = { command: unknown; idempotencyKey?: string };
const place = (u: number, s: string, p: bigint, q: bigint, k?: string): Req => ({
  command: { kind: "place", userId: u, side: s, price: p.toString(), quantity: q.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});
const credit = (u: number, a: string, amt: bigint, k?: string): Req => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});

/** Rewrite one frame's payload in place, re-framed with a valid checksum. */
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

describe("Stage D closure: review 15 findings", () => {
  test("R15.1 recovery synchronises the retained log before exposing anything", async () => {
    // A complete frame can survive process death without ever having been
    // fsynced, because the page cache does not die with the process. Reading
    // it proves only that it is READABLE. WalWriter.open previously
    // synchronised only when truncating a torn tail, so a clean log was never
    // synchronised at all - and recovery then served retries of records whose
    // durability had never been established.
    const d = dir("fsync");
    const a = DurableExchange.open(d, MARKET_INPUT);
    await a.submitAdmin(credit(1, "USDT", usdt(10_000), "k1"));
    await a.shutdown();
    assert.equal(scanLog(d).kind, "clean", "the log is clean, so no tail repair will happen");

    // The boundary is real: breaking that fsync must refuse startup.
    armWalFault({ kind: "fsync-error" });
    try {
      assert.throws(() => DurableExchange.open(d, MARKET_INPUT), (e: unknown) =>
        /synchronising the retained write-ahead log failed/.test((e as Error).message),
        "a clean scan must still be synchronised, and a failure must refuse startup");
    } finally {
      disarmWalFault();
    }
    // Ownership is released, so an operator can retry after fixing the cause.
    assert.equal(fs.existsSync(path.join(d, LOCK_FILENAME)), false);

    // With the barrier working, recovery proceeds and the key resolves.
    const b = DurableExchange.open(d, MARKET_INPUT);
    const retry = await b.submitAdmin(credit(1, "USDT", usdt(10_000), "k1"));
    assert.equal(retry.duplicate, true, "only now is it safe to serve this as a completed decision");
    await b.shutdown();
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.2 a record may not advance identifiers the engine did not allocate", async () => {
    const d = dir("counters");
    const a = DurableExchange.open(d, MARKET_INPUT);
    await a.submitAdmin(credit(1, "USDT", usdt(10_000)));
    await a.submitAdmin(credit(2, "BTC", btc(10)));
    await a.shutdown();

    // A credit allocates no order or trade id, so neither counter may move.
    // Reproduced: this passed every row-local rule and every final invariant,
    // and the next order placed received id 500.
    rewriteFrame(d, 2, (body) => {
      const t = body["transaction"] as Record<string, unknown>;
      const c = t["countersAfter"] as Record<string, unknown>;
      c["nextOrderId"] = 500;
      c["nextTradeId"] = 900;
    });
    assert.throws(() => DurableExchange.open(d, MARKET_INPUT), (e: unknown) =>
      e instanceof WalRecoveryError && /allocates no order id/.test(e.message));
    fs.rmSync(d, { recursive: true, force: true });

    // The same rule from the other direction: a placement must take the
    // CURRENT next order id, not some other one.
    const d2 = dir("orderid");
    const b = DurableExchange.open(d2, MARKET_INPUT);
    await b.submitAdmin(credit(1, "USDT", usdt(10_000)));
    await b.submit(place(1, "buy", usdt(100), btc(1)));
    await b.shutdown();
    rewriteFrame(d2, 2, (body) => {
      const t = body["transaction"] as Record<string, unknown>;
      const o = t["acceptedOrder"] as Record<string, unknown>;
      o["orderId"] = 7;
      (t["bookOperations"] as Record<string, unknown>[]).forEach((op) => { op["orderId"] = 7; });
      (t["countersAfter"] as Record<string, unknown>)["nextOrderId"] = 8;
    });
    assert.throws(() => DurableExchange.open(d2, MARKET_INPUT), (e: unknown) =>
      e instanceof WalRecoveryError && /is not the engine's next order id/.test(e.message));
    fs.rmSync(d2, { recursive: true, force: true });
  });

  test("R15.2b trade ids must start at the current counter and be contiguous", async () => {
    const d = dir("tradeids");
    const a = DurableExchange.open(d, MARKET_INPUT);
    await a.submitAdmin(credit(1, "USDT", usdt(100_000)));
    await a.submitAdmin(credit(2, "BTC", btc(10)));
    await a.submit(place(2, "sell", usdt(100), btc(1)));
    const fill = await a.submit(place(1, "buy", usdt(100), btc(1)));
    assert.equal(fill.status, "accepted");
    await a.shutdown();

    rewriteFrame(d, 4, (body) => {
      const t = body["transaction"] as Record<string, unknown>;
      const trades = t["trades"] as Record<string, unknown>[];
      (trades[0] as Record<string, unknown>)["tradeId"] = 42;
      (t["countersAfter"] as Record<string, unknown>)["nextTradeId"] = 43;
    });
    assert.throws(() => DurableExchange.open(d, MARKET_INPUT), (e: unknown) =>
      e instanceof WalRecoveryError && /is not the engine's next trade id/.test(e.message));
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.3 the recorded contract is validated, not assumed", async () => {
    const base = async (): Promise<string> => {
      const d = dir("semantic");
      const a = DurableExchange.open(d, MARKET_INPUT);
      await a.submitAdmin(credit(1, "USDT", usdt(100_000)));
      await a.submitAdmin(credit(2, "BTC", btc(10)));
      await a.submit(place(2, "sell", usdt(100), btc(1)));
      const f = await a.submit(place(1, "buy", usdt(100), btc(1)));
      assert.equal(f.status, "accepted");
      await a.shutdown();
      return d;
    };

    const cases: ReadonlyArray<readonly [string, number, (b: Record<string, unknown>) => void, RegExp]> = [
      ["a placement labelled with the admin domain", 4,
        (b) => { b["domain"] = "admin"; }, /belongs to the trading domain/],
      ["an identity naming a different kind", 4,
        (b) => { b["identity"] = ["credit", 1, "USDT", "5"].join("\u0000"); }, /names a credit command but the transaction is a place/],
      ["an identity naming a different user", 4,
        (b) => { b["identity"] = ["place", 9, "buy", usdt(100).toString(), btc(1).toString()].join("\u0000"); },
        /names user 9 but the transaction's user is 1/],
      ["an identity naming a different price", 4,
        (b) => { b["identity"] = ["place", 1, "buy", usdt(999).toString(), btc(1).toString()].join("\u0000"); },
        /is not the accepted order's/],
      ["a credit carrying an order update", 2,
        (b) => {
          const t = b["transaction"] as Record<string, unknown>;
          t["orderUpdates"] = [{ orderId: 1, executedQty: "0", openQty: "0", cancelledQty: "10000000", status: "CANCELLED" }];
        }, /a credit carries 1 order update/],
      ["a trade executed at the taker's price instead of the maker's", 4,
        (b) => {
          const t = b["transaction"] as Record<string, unknown>;
          const trades = t["trades"] as Record<string, unknown>[];
          (trades[0] as Record<string, unknown>)["price"] = usdt(90).toString();
          (trades[0] as Record<string, unknown>)["quoteAmount"] = usdt(90).toString();
        }, /but its maker .* rests at/],
      ["a maker reduction that does not match its fill", 4,
        (b) => {
          const t = b["transaction"] as Record<string, unknown>;
          const updates = t["orderUpdates"] as Record<string, unknown>[];
          (updates[0] as Record<string, unknown>)["executedQty"] = btc(0.5).toString();
          (updates[0] as Record<string, unknown>)["openQty"] = btc(0.5).toString();
          (updates[0] as Record<string, unknown>)["status"] = "PARTIALLY_FILLED";
        }, /records executed .* but/],
      ["a trade whose buyer is not the buy order's owner", 4,
        (b) => {
          const t = b["transaction"] as Record<string, unknown>;
          const trades = t["trades"] as Record<string, unknown>[];
          (trades[0] as Record<string, unknown>)["buyerUserId"] = 9;
        }, /names buyer 9/],
    ];

    for (const [what, frame, mutate, expected] of cases) {
      const d = await base();
      try {
        rewriteFrame(d, frame, mutate);
        assert.throws(() => DurableExchange.open(d, MARKET_INPUT), (e: unknown) => {
          const message = (e as Error).message;
          assert.match(message, expected, `${what}: unexpected reason`);
          return true;
        }, `${what} must be refused`);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }

    // And the untouched log still recovers, so none of the above is vacuous.
    const clean = await base();
    const x = DurableExchange.open(clean, MARKET_INPUT);
    assert.deepEqual(x.checkInvariants(), []);
    await x.shutdown();
    fs.rmSync(clean, { recursive: true, force: true });
  });

  test("R15.3b a credit's amount, account and supply change must agree", async () => {
    const d = dir("creditsem");
    const a = DurableExchange.open(d, MARKET_INPUT);
    await a.submitAdmin(credit(1, "USDT", usdt(10_000)));
    await a.shutdown();
    rewriteFrame(d, 1, (b) => {
      // The identity says one amount; the balance update says another.
      b["identity"] = ["credit", 1, "USDT", usdt(1).toString()].join("\u0000");
    });
    assert.throws(() => DurableExchange.open(d, MARKET_INPUT), (e: unknown) =>
      e instanceof WalRecoveryError && /moves the balance by/.test(e.message));
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.5a an oversized decision consumes no sequence and writes nothing", async () => {
    const d = dir("oversize");
    const journal = Journal.create(d, MARKET, { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });
    const offsetBefore = journal.appendOffset;
    const seqBefore = journal.nextDecisionSeq;

    // A rejection message far beyond the frame limit. The bound is applied to
    // the message, so this must be ACCEPTED rather than refused - the point
    // being that nothing can produce an oversized frame by message length.
    await journal.recordRejected(
      { domain: "trading", identity: "place\u00001\u0000buy\u00001\u00001", idempotencyKey: null, userId: 1 },
      "INSUFFICIENT_BALANCE", "x".repeat(50_000),
    );
    assert.equal(journal.nextDecisionSeq, seqBefore + 1);
    assert.ok(journal.appendOffset > offsetBefore);
    journal.close();

    const recovered = readLog(d, MARKET);
    const rejection = recovered.records[1];
    assert.equal(rejection?.type, "rejected");
    if (rejection?.type === "rejected") {
      assert.equal(rejection.rejection.message.length, MAX_REJECTION_MESSAGE, "bounded, not truncated arbitrarily");
    }
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.5b a failed append leaves no sequence gap", async () => {
    const d = dir("seqgap");
    const journal = Journal.create(d, MARKET, { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 });
    const engine = new ExchangeEngine(MARKET_INPUT);
    const first = engine.executeAdmin({ kind: "credit", userId: 1, asset: "USDT", amount: usdt(10_000).toString() });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const id = { domain: "admin" as const, identity: ["credit", 1, "USDT", usdt(10_000).toString()].join("\u0000"), idempotencyKey: null, userId: 1 };

    const seqBefore = journal.nextDecisionSeq;
    armWalFault({ kind: "write-error", bytes: 11 });
    await assert.rejects(() => journal.recordAccepted(id, first.transaction));
    // The sequence was NOT consumed: previously it was taken before the
    // append, so a failure left a number with no record carrying it and
    // recovery refused the whole log for a gap no crash had caused.
    assert.equal(journal.nextDecisionSeq, seqBefore, "a failed append must not spend a decision sequence");
    disarmWalFault();
    journal.close();

    // The tail is a partial frame, which is repairable; the log before it is intact.
    const scan = scanLog(d);
    assert.equal(scan.kind, "torn-tail");
    const x = DurableExchange.open(d, MARKET_INPUT);
    assert.equal(x.nextDecisionSeq, seqBefore, "and recovery resumes at the same sequence");
    await x.shutdown();
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.5c a rejection message reads the same before and after a restart", async () => {
    const d = dir("message");
    const a = DurableExchange.open(d, MARKET_INPUT);
    await a.submitAdmin(credit(1, "USDT", usdt(1)));
    const poor = await a.submit(place(1, "buy", usdt(100), btc(1), "poor"));
    assert.equal(poor.status, "rejected");
    const liveMessage = poor.status === "rejected" ? poor.message : "";
    await a.shutdown();

    const b = DurableExchange.open(d, MARKET_INPUT);
    const retry = await b.submit(place(1, "buy", usdt(100), btc(1), "poor"));
    assert.equal(retry.status, "rejected");
    if (retry.status === "rejected") {
      assert.equal(retry.message, liveMessage, "the same key must not return two different answers");
      assert.equal(retry.code, poor.status === "rejected" ? poor.code : "");
    }
    await b.shutdown();
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.5d recovery refuses when the registry cannot hold the log's decisions", async () => {
    const d = dir("capacity");
    const a = DurableExchange.open(d, MARKET_INPUT, { idempotencyCapacity: 16 });
    for (let i = 0; i < 5; i++) await a.submitAdmin(credit(1, "USDT", usdt(10), `key-${i}`));
    await a.shutdown();

    // Dropping a recovered decision would silently re-enable a duplicate
    // execution, so startup refuses rather than seeding a subset.
    assert.throws(() => DurableExchange.open(d, MARKET_INPUT, { idempotencyCapacity: 3 }), (e: unknown) =>
      e instanceof WalRecoveryError && /raise idempotencyCapacity/.test(e.message));
    const b = DurableExchange.open(d, MARKET_INPUT, { idempotencyCapacity: 16 });
    assert.equal(b.recovery.idempotencyKeysRestored, 5);
    await b.shutdown();
    fs.rmSync(d, { recursive: true, force: true });
  });

  test("R15.5e concurrent shutdown callers await one completion", async () => {
    const d = dir("shutdown");
    const x = DurableExchange.open(d, MARKET_INPUT);
    await x.submitAdmin(credit(1, "USDT", usdt(10_000)));
    const pending = Array.from({ length: 20 }, (_u, i) => x.submit(place(1, "buy", usdt(50 + i), btc(0.05))));

    // Three concurrent callers. Previously the flag was set first, so the
    // second and third returned while the first was still draining.
    const [a, b, c] = [x.shutdown(), x.shutdown(), x.shutdown()];
    await Promise.all([a, b, c]);
    assert.equal(x.closed, true, "every caller observes a fully shut exchange");
    const outcomes = await Promise.all(pending);
    assert.equal(outcomes.every((o) => o.status === "accepted"), true, "admitted work finished");

    const y = DurableExchange.open(d, MARKET_INPUT);
    assert.equal(y.allOrders().length, 20, "and all of it is durable");
    await y.shutdown();
    fs.rmSync(d, { recursive: true, force: true });
  });
});
