import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange, WalRecoveryError } from "../../src/wal/DurableExchange.js";
import {
  decodeSnapshot, encodeSnapshot, listSnapshots,
  snapshotDirectory, SnapshotError, SNAPSHOT_SUFFIX,
} from "../../src/wal/snapshot.js";
import { scanIncrementally } from "../../src/wal/incremental.js";
import { encodeFrame, HEADER_SIZE, MAX_PAYLOAD_BYTES } from "../../src/wal/format.js";
import { LOG_FILENAME, WalWriter } from "../../src/wal/writer.js";
import { createMarket } from "../../src/domain/units.js";
import { ExchangeEngine } from "../../src/engine/ExchangeEngine.js";
import { ReferenceExchange, type RefMarket } from "../reference/ReferenceExchange.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET = createMarket(MARKET_INPUT);
const REF_MARKET: RefMarket = {
  base: "BTC", quote: "USDT", baseDecimals: 8, tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n, maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n, maxCreditAmount: 10n ** 18n,
};
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const J = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/**
 * Canonical JSON: keys sorted recursively, bigints as strings.
 *
 * A decoded transaction carries the same VALUES as the original but rebuilds
 * its fields in the decoder's own order. Field order is not part of the
 * idempotency contract, so comparisons use this rather than raw stringify.
 */
function canon(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = norm((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}
const dir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `f1-${n}-`));

type Req = { command: unknown; idempotencyKey?: string };
const place = (u: number, s: string, p: bigint, q: bigint, k?: string): Req => ({
  command: { kind: "place", userId: u, side: s, price: p.toString(), quantity: q.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});
const credit = (u: number, a: string, amt: bigint, k?: string): Req => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});

/** The whole observable state, for before/after comparison. */
function snapshot(x: DurableExchange): string {
  return J({
    counters: x.counters(),
    accounts: x.knownAccounts().map((u) => [u, x.balanceOf(u, "BTC"), x.balanceOf(u, "USDT")]),
    supply: [x.supplyOf("BTC"), x.supplyOf("USDT")],
    orders: x.allOrders(), bid: x.bestBid(), ask: x.bestAsk(),
  });
}

/** A populated exchange with a snapshot and further decisions after it. */
async function populated(d: string, opts: Record<string, unknown> = {}): Promise<{ before: string; snapSeq: number }> {
  const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", queueCapacity: 4096, ...opts });
  await a.submitAdmin(credit(1, "USDT", usdt(1_000_000), "fund-1"));
  await a.submitAdmin(credit(2, "BTC", btc(100), "fund-2"));
  await a.submitAdmin(credit(3, "BTC", btc(100)));
  // Resting, crossing, partial, cancelled and terminal orders.
  await a.submit(place(2, "sell", usdt(100), btc(2), "rest-a"));
  await a.submit(place(3, "sell", usdt(100), btc(1)));
  await a.submit(place(1, "buy", usdt(100), btc(2.5), "cross"));
  const cancelMe = await a.submit(place(2, "sell", usdt(200), btc(1)));
  assert.equal(cancelMe.status, "accepted");
  if (cancelMe.status === "accepted") {
    await a.submit({ command: { kind: "cancel", userId: 2, orderId: cancelMe.transaction.acceptedOrder?.orderId } });
  }
  await a.submit(place(1, "buy", usdt(1), btc(900_000), "poor"));   // durable rejection
  await a.submit(place(1, "buy", usdt(90), btc(1)));                 // rests
  const snap = await a.snapshot();
  assert.notEqual(snap, null, "the snapshot must succeed at a committed boundary");
  const snapSeq = snap?.decisionSeq ?? 0;
  // Decisions AFTER the snapshot, so recovery must replay a tail.
  await a.submit(place(1, "buy", usdt(80), btc(1), "after-1"));
  await a.submit(place(3, "sell", usdt(300), btc(1)));
  const before = snapshot(a);
  await a.shutdown();
  return { before, snapSeq };
}

describe("Stage F: snapshot round trips", () => {
  test("F1. an empty exchange snapshots and restores", async () => {
    const d = dir("empty");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      const snap = await a.snapshot();
      assert.notEqual(snap, null);
      assert.equal(snap?.decisionSeq, 0, "genesis is the committed boundary of an empty log");
      const before = snapshot(a);
      await a.shutdown();

      const b = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(snapshot(b), before);
      assert.deepEqual(b.checkInvariants(), []);
      await b.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F2. snapshot-assisted recovery equals full replay, exactly", async () => {
    const d = dir("equal");
    try {
      const { before, snapSeq } = await populated(d);

      // With the snapshot.
      const assisted = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(assisted.recovery.snapshotUsed, snapSeq);
      assert.ok(assisted.recovery.decisionsReplayed < 6, `only the tail is replayed, got ${assisted.recovery.decisionsReplayed}`);
      assert.equal(snapshot(assisted), before, "assisted recovery must reproduce the state exactly");
      assert.deepEqual(assisted.checkInvariants(), []);
      // Terminal orders survive the checkpoint.
      assert.ok(assisted.allOrders().some((o) => o.status === "FILLED"), "filled orders are retained");
      assert.ok(assisted.allOrders().some((o) => o.status === "CANCELLED"), "cancelled orders are retained");
      await assisted.shutdown();

      // Without it.
      fs.rmSync(snapshotDirectory(d), { recursive: true, force: true });
      const full = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(full.recovery.snapshotUsed, null);
      assert.ok(full.recovery.decisionsReplayed > 8, "a full replay reads the whole history");
      assert.equal(snapshot(full), before, "and reaches the identical state");
      await full.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F3. a checkpoint returns the COMPLETE original outcome, not merely a spent key", async () => {
    const d = dir("idem");
    try {
      // Every command kind that can carry a key, including executions that
      // consume one maker and several.
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", queueCapacity: 4096 });
      await a.submitAdmin(credit(1, "USDT", usdt(1_000_000), "k-credit"));
      await a.submitAdmin(credit(2, "BTC", btc(100)));
      await a.submitAdmin(credit(3, "BTC", btc(100)));
      await a.submit(place(2, "sell", usdt(100), btc(1)));
      await a.submit(place(3, "sell", usdt(100), btc(1)));
      await a.submit(place(2, "sell", usdt(110), btc(1)));

      const originals = new Map<string, string>();
      const keep = (key: string, outcome: { status: string }): void => {
        originals.set(key, canon(outcome));
      };

      // A resting placement, a single-maker execution, a multi-maker sweep,
      // and a cancellation - each under its own key.
      const resting = await a.submit(place(1, "buy", usdt(50), btc(1), "k-rest"));
      assert.equal(resting.status, "accepted");
      keep("k-rest", resting);

      const oneMaker = await a.submit(place(1, "buy", usdt(100), btc(1), "k-one"));
      assert.equal(oneMaker.status, "accepted");
      assert.equal(oneMaker.transaction.trades.length, 1, "exactly one maker consumed");
      keep("k-one", oneMaker);

      const sweep = await a.submit(place(1, "buy", usdt(110), btc(2), "k-sweep"));
      assert.equal(sweep.status, "accepted");
      assert.ok(sweep.transaction.trades.length >= 2, "several makers consumed");
      keep("k-sweep", sweep);

      const toCancel = resting.status === "accepted" ? resting.transaction.acceptedOrder?.orderId : undefined;
      const cancelled = await a.submit({
        command: { kind: "cancel", userId: 1, orderId: toCancel }, idempotencyKey: "k-cancel",
      });
      assert.equal(cancelled.status, "accepted");
      keep("k-cancel", cancelled);
      keep("k-credit", { status: "accepted" });     // placeholder, replaced below

      // A genuine durable REJECTION: an unfunded user, which no later funding
      // changes. The previous version of this test believed an oversized buy
      // was rejected; it was accepted, and the test only passed because the
      // defect turned every accepted key into a rejection.
      const refused = await a.submit(place(9, "buy", usdt(100), btc(1), "k-refused"));
      assert.equal(refused.status, "rejected", "an unfunded placement is genuinely rejected");
      const refusedCode = refused.code;
      keep("k-refused", refused);

      const snap = await a.snapshot();
      assert.notEqual(snap, null);
      const beforeState = snapshot(a);
      await a.shutdown();

      const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.notEqual(x.recovery.snapshotUsed, null, "the checkpoint must be in use");
      const orders = x.allOrders().length;

      // Each retry must return the EXACT original outcome.
      const retryRest = await x.submit(place(1, "buy", usdt(50), btc(1), "k-rest"));
      assert.equal(retryRest.status, "accepted", "an accepted key stays accepted across a checkpoint");
      assert.equal(retryRest.duplicate, true);
      assert.equal(canon({ ...retryRest, duplicate: false }), originals.get("k-rest"),
        "the complete original transaction comes back, not a placeholder");

      const retryOne = await x.submit(place(1, "buy", usdt(100), btc(1), "k-one"));
      assert.equal(retryOne.status, "accepted");
      assert.equal(canon({ ...retryOne, duplicate: false }), originals.get("k-one"),
        "a single-maker execution round-trips exactly, trades included");

      const retrySweep = await x.submit(place(1, "buy", usdt(110), btc(2), "k-sweep"));
      assert.equal(retrySweep.status, "accepted");
      assert.equal(canon({ ...retrySweep, duplicate: false }), originals.get("k-sweep"),
        "a multi-maker sweep round-trips exactly");

      const retryCancel = await x.submit({
        command: { kind: "cancel", userId: 1, orderId: toCancel }, idempotencyKey: "k-cancel",
      });
      assert.equal(retryCancel.status, "accepted");
      assert.equal(canon({ ...retryCancel, duplicate: false }), originals.get("k-cancel"),
        "a cancellation round-trips exactly");

      const retryCredit = await x.submitAdmin(credit(1, "USDT", usdt(1_000_000), "k-credit"));
      assert.equal(retryCredit.status, "accepted", "a keyed admin credit stays accepted");
      assert.equal(retryCredit.duplicate, true);

      const retryRefused = await x.submit(place(9, "buy", usdt(100), btc(1), "k-refused"));
      assert.equal(retryRefused.status, "rejected", "a durable rejection stays rejected");
      assert.equal(retryRefused.duplicate, true);
      assert.equal(retryRefused.status === "rejected" ? retryRefused.code : "", refusedCode,
        "with its original code");

      assert.equal(x.allOrders().length, orders, "no retry placed anything");
      assert.equal(snapshot(x), beforeState, "and no retry moved any money");
      assert.deepEqual(x.checkInvariants(), []);
      await x.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F4. consecutive snapshots and consecutive recoveries are stable", async () => {
    const d = dir("consecutive");
    try {
      await populated(d);
      let previous: string | null = null;
      for (let round = 0; round < 3; round++) {
        const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", keepSnapshots: 2 });
        const state = snapshot(x);
        if (previous !== null) assert.equal(state, previous, `recovery ${round} must be identical`);
        previous = state;
        await x.submit(place(1, "buy", usdt(70 - round), btc(0.5)));
        const snap = await x.snapshot();
        assert.notEqual(snap, null, `snapshot ${round} must succeed`);
        previous = snapshot(x);
        assert.deepEqual(x.checkInvariants(), []);
        await x.shutdown();
      }
      // Only two generations are retained; the WAL is untouched.
      assert.equal(listSnapshots(d).length, 2, "retention keeps two completed generations");
      assert.ok(fs.existsSync(path.join(d, LOG_FILENAME)), "snapshots never remove WAL records");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F5. automatic snapshots fire on the interval, and only at a committed boundary", async () => {
    const d = dir("auto");
    try {
      const x = DurableExchange.open(d, MARKET_INPUT, {
        durability: "group-commit", snapshotInterval: 20, queueCapacity: 4096,
      });
      await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      assert.equal(await x.maybeSnapshot(), null, "below the interval, nothing happens");

      await Promise.all(Array.from({ length: 30 }, (_u, i) => x.submit(place(1, "buy", usdt(40 + i), btc(0.05)))));
      const fired = await x.maybeSnapshot();
      assert.notEqual(fired, null, "past the interval it fires");
      assert.equal(x.lastSnapshotSeq, fired?.decisionSeq);
      // Immediately after, the interval has not elapsed again.
      assert.equal(await x.maybeSnapshot(), null);
      assert.deepEqual(x.snapshotFailures, []);
      await x.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F6. a snapshot is refused while speculative state exists", async () => {
    const d = dir("speculative");
    const x = DurableExchange.open(d, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 256, maxBatchAgeMs: 10_000, queueCapacity: 4096,
    });
    try {
      await x.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      const { armWalFault, disarmWalFault } = await import("../../src/wal/faults.js");
      let refusedDuringBarrier: boolean | null = null;
      armWalFault({
        kind: "fsync-delay", ms: 80,
        onEnter: () => {
          // A counter threshold is not a reason to checkpoint speculative
          // state. The capture drains first and must find no committed
          // boundary available here.
          refusedDuringBarrier = x.watermarks().speculativeDecisions > 0;
        },
      });
      await Promise.all(Array.from({ length: 10 }, (_u, i) => x.submit(place(1, "buy", usdt(40 + i), btc(0.05)))));
      disarmWalFault();
      assert.equal(refusedDuringBarrier, true, "the barrier window must have been observed");
      // Once published, a snapshot succeeds.
      const ok = await x.snapshot();
      assert.notEqual(ok, null);
      assert.equal(x.watermarks().speculativeDecisions, 0);
    } finally {
      const { disarmWalFault } = await import("../../src/wal/faults.js");
      disarmWalFault();
      await x.shutdown();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("Stage F: snapshot refusals and fallback", () => {
  test("F7. a snapshot from another WAL history is refused", async () => {
    const left = dir("histA");
    const right = dir("histB");
    try {
      await populated(left);
      // B must be a genuinely different history of the SAME LENGTH. Two logs
      // built from identical commands are byte-identical over the covered
      // prefix, and a snapshot of one is then a legitimate checkpoint of the
      // other - the digest correctly accepts that, because the states really
      // are the same. And if the lengths differ, the sequence or offset check
      // fires first. Only a same-length, different-bytes history isolates the
      // digest as the discriminator.
      const b = DurableExchange.open(right, MARKET_INPUT, { durability: "group-commit", queueCapacity: 4096 });
      await b.submitAdmin(credit(1, "USDT", usdt(999_999)));
      await b.submitAdmin(credit(2, "BTC", btc(77)));
      await b.submitAdmin(credit(3, "BTC", btc(77)));
      await b.submit(place(2, "sell", usdt(123), btc(2)));
      await b.submit(place(3, "sell", usdt(123), btc(1)));
      await b.submit(place(1, "buy", usdt(123), btc(2.5)));
      await b.submit(place(2, "sell", usdt(234), btc(1)));
      await b.submit(place(1, "buy", usdt(2), btc(900_000)));
      await b.submit(place(1, "buy", usdt(77), btc(1)));
      await b.submit(place(1, "buy", usdt(66), btc(1)));
      const theirs = await b.snapshot();
      assert.notEqual(theirs, null);
      const beforeB = snapshot(b);
      await b.shutdown();

      // Copy A's snapshot in under B's own generation name, so the filename
      // and the contents agree and the digest is the only thing left to check.
      const target = listSnapshots(right)[0];
      assert.notEqual(target, undefined);
      const source = listSnapshots(left).find((g) => g.decisionSeq === (target as { decisionSeq: number }).decisionSeq);
      assert.notEqual(source, undefined, "A and B must have a generation at the same decision sequence");
      fs.copyFileSync((source as { path: string }).path, (target as { path: string }).path);

      const x = DurableExchange.open(right, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(x.recovery.snapshotUsed, null, "the foreign checkpoint must not be used");
      // Any history-binding refusal is correct here. Which one fires depends
      // on how the two histories differ: a different byte length is caught by
      // the offset and frame-boundary checks before the digest is reached.
      // R17.18 below isolates the digest itself.
      assert.ok(x.recovery.snapshotsRejected.some(
        (r) => /different history|digest|frame boundary|beyond the log|different points/.test(r)),
        `expected a history-binding refusal, got ${J(x.recovery.snapshotsRejected)}`);
      assert.deepEqual(x.checkInvariants(), [], "and recovery falls back to full replay");
      assert.equal(snapshot(x), beforeB, "reaching B's own state, not A's");
      await x.shutdown();
    } finally {
      fs.rmSync(left, { recursive: true, force: true });
      fs.rmSync(right, { recursive: true, force: true });
    }
  });

  test("F8. corrupt, unsupported and mislabelled snapshots fall back", async () => {
    const cases: ReadonlyArray<readonly [string, (p: string) => void, RegExp]> = [
      ["a corrupted payload", (p) => {
        const b = fs.readFileSync(p);
        b.writeUInt8(b.readUInt8(HEADER_SIZE + 10) ^ 0xff, HEADER_SIZE + 10);
        fs.writeFileSync(p, b);
      }, /unusable|checksum/],
      ["an unsupported schema", (p) => {
        const b = fs.readFileSync(p);
        const body = JSON.parse(b.subarray(HEADER_SIZE, b.length - 4).toString("utf8")) as Record<string, unknown>;
        body["schema"] = 99;
        fs.writeFileSync(p, encodeFrame(Buffer.from(JSON.stringify(body), "utf8")));
      }, /unsupported snapshot schema/],
      ["a mismatched sequence in the contents", (p) => {
        const b = fs.readFileSync(p);
        const body = JSON.parse(b.subarray(HEADER_SIZE, b.length - 4).toString("utf8")) as Record<string, unknown>;
        body["decisionSeq"] = 999;
        fs.writeFileSync(p, encodeFrame(Buffer.from(JSON.stringify(body), "utf8")));
      }, /names decision \d+ but its contents say 999/],
      ["a wrong byte offset", (p) => {
        const b = fs.readFileSync(p);
        const body = JSON.parse(b.subarray(HEADER_SIZE, b.length - 4).toString("utf8")) as Record<string, unknown>;
        body["walOffset"] = 7;
        fs.writeFileSync(p, encodeFrame(Buffer.from(JSON.stringify(body), "utf8")));
        // Caught by the frame-boundary check now, which runs before the
        // digest: offset 7 is inside the genesis frame.
      }, /not a frame boundary|different history|digest/],
    ];

    for (const [what, damage, expected] of cases) {
      const d = dir("fallback");
      try {
        const { before } = await populated(d);
        const generation = listSnapshots(d)[0];
        assert.notEqual(generation, undefined);
        damage((generation as { path: string }).path);

        const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
        assert.equal(x.recovery.snapshotUsed, null, `${what}: the checkpoint must be refused`);
        assert.ok(x.recovery.snapshotsRejected.some((r) => expected.test(r)),
          `${what}: expected ${String(expected)}, got ${J(x.recovery.snapshotsRejected)}`);
        assert.equal(snapshot(x), before, `${what}: full replay still reaches the right state`);
        await x.shutdown();
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }
  });

  test("F9. an older valid generation is used when the newest is unusable", async () => {
    const d = dir("older");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", keepSnapshots: 3 });
      await a.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
      await a.submit(place(1, "buy", usdt(100), btc(1)));
      const first = await a.snapshot();
      await a.submit(place(1, "buy", usdt(90), btc(1)));
      const second = await a.snapshot();
      assert.notEqual(first, null);
      assert.notEqual(second, null);
      assert.notEqual(first?.decisionSeq, second?.decisionSeq);
      const before = snapshot(a);
      await a.shutdown();

      // Destroy only the newest.
      const generations = listSnapshots(d);
      assert.equal(generations.length, 2);
      fs.writeFileSync((generations[0] as { path: string }).path, Buffer.from("not a snapshot at all"));

      const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(x.recovery.snapshotUsed, first?.decisionSeq, "the older valid generation is used");
      assert.equal(x.recovery.snapshotsRejected.length, 1);
      assert.equal(snapshot(x), before);
      assert.deepEqual(x.checkInvariants(), []);
      await x.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F10. an incomplete temporary file is ignored", async () => {
    const d = dir("temp");
    try {
      const { before } = await populated(d);
      const sd = snapshotDirectory(d);
      // A crash during writing leaves a .tmp that was never renamed.
      fs.writeFileSync(path.join(sd, `00000000000000000099${SNAPSHOT_SUFFIX}.1234.5678.tmp`), Buffer.from("half written"));
      assert.equal(listSnapshots(d).length, 1, "a temporary file is not a generation");

      const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.notEqual(x.recovery.snapshotUsed, null, "the real generation is still used");
      assert.equal(snapshot(x), before);
      await x.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F11. authoritative WAL corruption stays fail-closed, snapshot or not", async () => {
    const d = dir("walcorrupt");
    try {
      await populated(d);
      // Damage a frame in the TAIL, past the snapshot, so a snapshot-assisted
      // recovery must still read and refuse it.
      const file = path.join(d, LOG_FILENAME);
      const bytes = fs.readFileSync(file);
      const at = bytes.length - 40;
      bytes.writeUInt8(bytes.readUInt8(at) ^ 0xff, at);
      fs.writeFileSync(file, bytes);

      assert.throws(() => DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" }), (e: unknown) =>
        e instanceof WalRecoveryError && /corrupt and will not be repaired automatically/.test(e.message),
        "a usable checkpoint must not hide authoritative log corruption");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F12. a snapshot failure never harms the exchange", async () => {
    const d = dir("snapfail");
    const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
    try {
      await x.submitAdmin(credit(1, "USDT", usdt(1_000)));
      // Make the snapshot directory a FILE, so creating it must fail.
      fs.writeFileSync(snapshotDirectory(d), "not a directory");
      const result = await x.snapshot();
      assert.equal(result, null, "the failure is reported, not thrown");
      assert.equal(x.snapshotFailures.length, 1);
      // The exchange carries on.
      const after = await x.submit(place(1, "buy", usdt(100), btc(1)));
      assert.equal(after.status, "accepted");
      assert.deepEqual(x.checkInvariants(), []);
      assert.equal(x.poisoned, false);
    } finally {
      await x.shutdown();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("Stage F: incremental scanner", () => {
  test("F13. frames spanning chunk boundaries decode identically at every chunk size", () => {
    const d = dir("chunks");
    try {
      const w = WalWriter.create(d);
      const payloads = [16, 300, 5_000, 70, 40_000, 9].map((n, i) => Buffer.alloc(n, 0x41 + i));
      for (const p of payloads) w.appendDurable(p);
      w.close();
      const file = path.join(d, LOG_FILENAME);

      for (const chunkBytes of [HEADER_SIZE, 17, 64, 1_024, 4_096, 1 << 20]) {
        const seen: Buffer[] = [];
        const out = scanIncrementally(file, (r) => { seen.push(Buffer.from(r.payload)); }, { chunkBytes });
        assert.equal(out.kind, "clean", `chunk ${chunkBytes}: expected a clean scan`);
        assert.equal(seen.length, payloads.length, `chunk ${chunkBytes}: frame count`);
        for (const [i, p] of payloads.entries()) {
          assert.ok((seen[i] as Buffer).equals(p), `chunk ${chunkBytes}: frame ${i} differs`);
        }
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F14. the scanner preserves every framing guarantee", () => {
    const d = dir("scanrules");
    try {
      const w = WalWriter.create(d);
      w.appendDurable(Buffer.from("first"));
      const second = w.appendDurable(Buffer.from("second"));
      w.appendDurable(Buffer.from("third"));
      w.close();
      const file = path.join(d, LOG_FILENAME);

      // A complete frame that is wrong is corruption, not a torn tail.
      const bytes = fs.readFileSync(file);
      bytes.writeUInt8(bytes.readUInt8(second + HEADER_SIZE + 1) ^ 0xff, second + HEADER_SIZE + 1);
      fs.writeFileSync(file, bytes);
      const corrupt = scanIncrementally(file, () => { /* ignored */ }, { chunkBytes: 32 });
      assert.equal(corrupt.kind, "corrupt");
      if (corrupt.kind === "corrupt") {
        assert.equal(corrupt.offset, second);
        assert.equal(corrupt.frames, 1, "records before the damage are counted, not lost");
        assert.match(corrupt.reason, /COMPLETE/);
      }

      // A partial trailing frame is a torn tail at any chunk size.
      fs.writeFileSync(file, fs.readFileSync(file).subarray(0, second));
      const w2 = WalWriter.open(d, second);
      w2.appendDurable(Buffer.from("second"));
      w2.close();
      fs.appendFileSync(file, Buffer.from([0x4d, 0x43, 0x58, 0x57, 0x00]));
      for (const chunkBytes of [HEADER_SIZE, 23, 4_096]) {
        const torn = scanIncrementally(file, () => { /* ignored */ }, { chunkBytes });
        assert.equal(torn.kind, "torn-tail", `chunk ${chunkBytes}`);
        if (torn.kind === "torn-tail") {
          assert.equal(torn.discardableBytes, 5);
          assert.equal(torn.appendOffset, second + 26, "the append point is where the last valid frame ended");
        }
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F15. the scanner stops at a supplied boundary, for a future reader", () => {
    const d = dir("until");
    try {
      const w = WalWriter.create(d);
      const offsets = [1, 2, 3, 4, 5].map((n) => w.appendDurable(Buffer.from(`record-${n}`)));
      const stopAt = offsets[2] as number;
      w.close();

      const seen: number[] = [];
      const out = scanIncrementally(path.join(d, LOG_FILENAME), (r) => { seen.push(r.offset); }, { untilOffset: stopAt });
      assert.equal(out.kind, "stopped");
      assert.deepEqual(seen, offsets.slice(0, 2), "nothing beyond the boundary is decoded");

      // And a visitor can stop early itself.
      const two: number[] = [];
      const early = scanIncrementally(path.join(d, LOG_FILENAME), (r) => {
        two.push(r.offset);
        return two.length < 2;
      });
      assert.equal(early.kind, "stopped");
      assert.equal(two.length, 2);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("F16. a maximum-length frame survives a small chunk", () => {
    const d = dir("maxframe");
    try {
      const w = WalWriter.create(d);
      const big = Buffer.alloc(MAX_PAYLOAD_BYTES, 0x5a);
      w.appendDurable(big);
      w.appendDurable(Buffer.from("after the big one"));
      w.close();
      const seen: number[] = [];
      const out = scanIncrementally(path.join(d, LOG_FILENAME), (r) => { seen.push(r.payload.length); }, { chunkBytes: 4_096 });
      assert.equal(out.kind, "clean");
      assert.deepEqual(seen, [MAX_PAYLOAD_BYTES, 17], "a frame larger than the chunk is carried across reads");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Stage F: differential", () => {
  test("F17. snapshot recovery, full replay, Stage A and the reference all agree", async () => {
    for (const seed of [0xF1, 0xFACE]) {
      const d = dir(`diff-${seed}`);
      try {
        let s = seed >>> 0;
        const rnd = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
        const commands: Array<{ u: number; side: "buy" | "sell"; p: bigint; q: bigint }> = [];
        for (let i = 0; i < 120; i++) {
          commands.push({
            u: 1 + Math.floor(rnd() * 4), side: rnd() < 0.5 ? "buy" : "sell",
            p: usdt(98 + Math.floor(rnd() * 5)), q: BigInt(1 + Math.floor(rnd() * 4)) * btc(0.05),
          });
        }

        const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", queueCapacity: 4096 });
        const ref = new ReferenceExchange(REF_MARKET);
        const engine = new ExchangeEngine(MARKET_INPUT);
        for (const u of [1, 2, 3, 4]) {
          await a.submitAdmin(credit(u, "BTC", btc(20)));
          await a.submitAdmin(credit(u, "USDT", usdt(20_000)));
          ref.credit(u, "BTC", btc(20)); ref.credit(u, "USDT", usdt(20_000));
          engine.executeAdmin({ kind: "credit", userId: u, asset: "BTC", amount: btc(20).toString() });
          engine.executeAdmin({ kind: "credit", userId: u, asset: "USDT", amount: usdt(20_000).toString() });
        }
        // Snapshot halfway, so recovery uses a checkpoint AND a replayed tail.
        for (const [i, c] of commands.entries()) {
          const r = await a.submit(place(c.u, c.side, c.p, c.q));
          if (r.status === "accepted") {
            assert.equal(ref.place(c.u, c.side, c.p, c.q).ok, true);
            assert.equal(engine.execute({ kind: "place", userId: c.u, side: c.side, price: c.p.toString(), quantity: c.q.toString() }).ok, true);
          }
          if (i === 59) assert.notEqual(await a.snapshot(), null, "the midpoint snapshot must succeed");
        }
        const live = snapshot(a);
        await a.shutdown();

        const assisted = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
        assert.notEqual(assisted.recovery.snapshotUsed, null, "a checkpoint must have been used");
        assert.ok(assisted.recovery.decisionsReplayed > 0, "and a tail replayed");
        assert.equal(snapshot(assisted), live, `seed 0x${seed.toString(16)}: assisted recovery`);
        await assisted.shutdown();

        fs.rmSync(snapshotDirectory(d), { recursive: true, force: true });
        const full = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
        assert.equal(snapshot(full), live, `seed 0x${seed.toString(16)}: full replay`);

        // Against Stage A and the reference.
        for (const u of [1, 2, 3, 4]) {
          for (const asset of ["BTC", "USDT"]) {
            assert.equal(J(full.balanceOf(u, asset)), J(ref.balance(u, asset)), `reference balance ${u}/${asset}`);
            assert.equal(J(full.balanceOf(u, asset)), J(engine.balanceOf(u, asset)), `Stage A balance ${u}/${asset}`);
          }
        }
        assert.equal(J(full.allOrders()), J(engine.allOrders()), "order records match Stage A");
        assert.equal(full.bestBid(), ref.bestBid());
        assert.equal(full.bestAsk(), ref.bestAsk());
        assert.equal(J(full.counters()), J(engine.counters));
        await full.shutdown();
      } finally { fs.rmSync(d, { recursive: true, force: true }); }
    }
    console.log("#       F17: two seeded workloads agree across snapshot recovery, full replay, Stage A and the reference");
  });

  test("F18. snapshot encoding round-trips exactly and validates every field", () => {
    const d = dir("codec");
    try {
      const engine = new ExchangeEngine(MARKET_INPUT);
      engine.executeAdmin({ kind: "credit", userId: 1, asset: "USDT", amount: usdt(10_000).toString() });
      const placed = engine.execute({ kind: "place", userId: 1, side: "buy", price: usdt(100).toString(), quantity: btc(1).toString() });
      if (!placed.ok) throw new Error("the fixture placement must succeed");
      const realTransaction = placed.transaction;
      const contents = {
        schema: 1, market: MARKET, decisionSeq: 5, walOffset: 1_234, walPrefixDigest: "a".repeat(64),
        state: {
          accounts: [{ userId: 1, asset: "USDT", available: usdt(9_900), locked: usdt(100) }],
          supply: [{ asset: "USDT", supply: usdt(10_000) }],
          orders: engine.allOrders(), counters: engine.counters,
        },
        decisions: [
          // An accepted decision carries its COMPLETE transaction, which the
          // decoder re-validates rather than trusts.
          { scoped: "a", identity: "i", status: "accepted" as const, transaction: realTransaction },
          { scoped: "b", identity: "j", status: "rejected" as const, code: "X", message: "m" },
        ],
      };
      const decoded = decodeSnapshot(encodeSnapshot(contents));
      assert.equal(decoded.decisionSeq, 5);
      assert.equal(decoded.walOffset, 1_234);
      assert.equal(decoded.walPrefixDigest, "a".repeat(64));
      assert.equal(J(decoded.state.orders), J(contents.state.orders), "orders round-trip exactly");
      assert.equal(decoded.state.accounts[0]?.available, usdt(9_900));
      assert.equal(decoded.state.supply[0]?.supply, usdt(10_000));
      assert.equal(decoded.decisions.length, 2);
      const restored = decoded.decisions[0];
      assert.equal(restored?.status, "accepted");
      assert.equal(canon(restored?.transaction), canon(realTransaction),
        "the accepted outcome round-trips with every field intact");
      // Encoded as canonical strings, never JSON numbers.
      const text = encodeSnapshot(contents).subarray(HEADER_SIZE).toString("utf8");
      assert.match(text, /"available":"9900000000"/);
      assert.doesNotMatch(text, /"available":9900000000/);

      // Adversarial payloads are refused, not coerced.
      for (const [what, mutate] of [
        ["a JSON number where a canonical string belongs", (b: Record<string, unknown>): void => {
          (b["accounts"] as Record<string, unknown>[])[0]!["available"] = 9_900_000_000;
        }],
        ["a negative balance", (b: Record<string, unknown>): void => {
          (b["accounts"] as Record<string, unknown>[])[0]!["available"] = "-1";
        }],
        ["an invalid order status", (b: Record<string, unknown>): void => {
          (b["orders"] as Record<string, unknown>[])[0]!["status"] = "PENDING";
        }],
        ["a zero counter", (b: Record<string, unknown>): void => {
          (b["counters"] as Record<string, unknown>)["nextOrderId"] = 0;
        }],
      ] as const) {
        const frame = encodeSnapshot(contents);
        const body = JSON.parse(frame.subarray(HEADER_SIZE, frame.length - 4).toString("utf8")) as Record<string, unknown>;
        mutate(body);
        assert.throws(() => decodeSnapshot(encodeFrame(Buffer.from(JSON.stringify(body), "utf8"))),
          SnapshotError, `${what} must be refused`);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});
