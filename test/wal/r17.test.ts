/**
 * Review 17 corrections, as permanent regressions.
 *
 * Each test here asserted the DEFECTIVE behaviour first (see the commit that
 * introduced it) and now asserts the corrected behaviour.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange } from "../../src/wal/DurableExchange.js";
import {
  MAX_SNAPSHOT_BYTES, encodeSnapshot, decodeSnapshot, listSnapshots, walPrefixDigest,
} from "../../src/wal/snapshot.js";
import { MAX_PAYLOAD_BYTES, checksum, encodeFrame } from "../../src/wal/format.js";
import { scanIncrementally } from "../../src/wal/incremental.js";
import { logPath } from "../../src/wal/scanner.js";
import { createMarket } from "../../src/domain/units.js";
import { armWalFault } from "../../src/wal/faults.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const dir = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `r17-${n}-`));

describe("Review 17: idempotency across a checkpoint", () => {
  test("R17.1 an accepted keyed decision returns its original outcome after a restart", async () => {
    const d = dir("idem");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000) } });
      const original = await a.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(50_000), quantity: btc(0.5) },
        idempotencyKey: "order-1",
      });
      assert.equal(original.status, "accepted");
      const seq = original.status === "accepted" ? original.transaction.transactionSeq : -1;
      const orderId = original.status === "accepted" ? original.transaction.acceptedOrder?.orderId : -1;
      await a.snapshot();
      await a.shutdown();

      const b = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.notEqual(b.recovery.snapshotUsed, null, "the checkpoint is in use");
      const retry = await b.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(50_000), quantity: btc(0.5) },
        idempotencyKey: "order-1",
      });
      assert.equal(retry.status, "accepted", "an accepted key must not become a rejection");
      assert.equal(retry.duplicate, true);
      assert.equal(retry.status === "accepted" ? retry.transaction.transactionSeq : -1, seq,
        "and carries the original transaction sequence");
      assert.equal(retry.status === "accepted" ? retry.transaction.acceptedOrder?.orderId : -1, orderId,
        "and the original order identifier");
      assert.deepEqual(b.checkInvariants(), []);
      await b.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.2 a conflicting command under a restored key is refused", async () => {
    const d = dir("conflict");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000) } });
      await a.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(50_000), quantity: btc(0.5) },
        idempotencyKey: "order-1",
      });
      await a.snapshot();
      await a.shutdown();

      const b = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      const conflicting = await b.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(60_000), quantity: btc(0.5) },
        idempotencyKey: "order-1",
      });
      // Reported as its own outcome rather than a business rejection, per the
      // Stage C outcome taxonomy - a conflict is not a decision about the
      // command, it is a refusal to interpret it.
      assert.equal(conflicting.status, "idempotency-conflict",
        "a different payload under a restored key is refused as a conflict");
      console.log(`#       R17.2 conflicting payload under a restored key: ${conflicting.status}`);
      await b.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.3 a checkpointed accepted decision with no transaction is refused", async () => {
    const d = dir("hollow");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000) } });
      await a.snapshot();
      await a.shutdown();

      // Hollow out the accepted decision, keeping the file otherwise valid.
      const file = listSnapshots(d)[0] as { path: string };
      const contents = decodeSnapshot(fs.readFileSync(file.path)) as unknown as Record<string, unknown>;
      const body = JSON.parse(fs.readFileSync(file.path).subarray(16, -4).toString("utf8")) as Record<string, unknown>;
      const decisions = body["decisions"] as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(decisions));
      void contents;
      if (decisions.length > 0) {
        delete decisions[0]?.["transaction"];
        fs.writeFileSync(file.path, encodeFrame(Buffer.from(JSON.stringify(body), "utf8"), MAX_SNAPSHOT_BYTES));
        const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
        assert.equal(x.recovery.snapshotUsed, null, "the hollow checkpoint is refused");
        assert.ok(x.recovery.snapshotsRejected.length > 0);
        console.log(`#       R17.3 refused: ${(x.recovery.snapshotsRejected[0] ?? "").slice(0, 90)}`);
        await x.shutdown();
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Review 17: genesis counters", () => {
  test("R17.4 persisted initial counters survive a full replay", async () => {
    const d = dir("genesis");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, {
        durability: "group-commit",
        initialCounters: { nextTransactionSeq: 500, nextOrderId: 700, nextTradeId: 900 },
      });
      const expected = a.counters();
      const refused = await a.submit({
        command: { kind: "place", userId: 42, side: "buy", price: usdt(100), quantity: btc(1) },
      });
      assert.equal(refused.status, "rejected", "a rejection records no countersAfter to recover from");
      await a.shutdown();

      const b = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(b.recovery.snapshotUsed, null, "this is the full replay path");
      assert.deepEqual(b.counters(), expected, "the genesis record is authoritative for the counters");

      await b.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000) } });
      const placed = await b.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.01) },
      });
      assert.equal(placed.status, "accepted");
      assert.equal(placed.status === "accepted" ? placed.transaction.acceptedOrder?.orderId : -1, 700,
        "the next order continues the reserved range rather than reusing id 1");
      await b.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.5 counter continuity holds across repeated restarts", async () => {
    const d = dir("continuity");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, {
        durability: "group-commit",
        initialCounters: { nextTransactionSeq: 10, nextOrderId: 20, nextTradeId: 30 },
      });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000) } });
      await a.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(1) } });
      const after = a.counters();
      await a.shutdown();

      let previous = after;
      for (let i = 0; i < 3; i++) {
        const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
        assert.deepEqual(x.counters(), previous, `counters are stable across restart ${i + 1}`);
        const placed = await x.submit({
          command: { kind: "place", userId: 1, side: "buy", price: usdt(50), quantity: btc(1) },
        });
        assert.equal(placed.status, "accepted");
        previous = x.counters();
        await x.shutdown();
      }
      console.log(`#       R17.5 counters after three restarts: ${JSON.stringify(previous)}`);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Review 17: snapshot size limits", () => {
  test("R17.6 a snapshot above the WAL record limit encodes and restores", () => {
    const orders = [];
    const target = MAX_PAYLOAD_BYTES + 1024 * 1024;
    for (let i = 0; orders.length * 150 < target; i++) {
      orders.push({
        orderId: i + 1, userId: 1, side: "buy" as const,
        price: 1_000_000n * BigInt(1 + (i % 1000)),
        originalQty: 10_000n, executedQty: 0n, openQty: 10_000n, cancelledQty: 0n,
        status: "OPEN" as const,
      });
    }
    const contents = {
      schema: 1, market: createMarket(MARKET_INPUT),
      decisionSeq: 1, walOffset: 0, walPrefixDigest: "0".repeat(64),
      state: {
        accounts: [{ userId: 1, asset: "USDT", available: 10n ** 20n, locked: 0n }],
        supply: [{ asset: "USDT", supply: 10n ** 20n }],
        orders, counters: { nextTransactionSeq: 2, nextOrderId: orders.length + 1, nextTradeId: 1 },
      },
      decisions: [],
    };
    const frame = encodeSnapshot(contents);
    assert.ok(frame.length > MAX_PAYLOAD_BYTES,
      "the frame genuinely exceeds the WAL record limit");
    const decoded = decodeSnapshot(frame);
    assert.equal(decoded.state.orders.length, orders.length, "and restores every order");
    console.log(`#       R17.6 ${(frame.length / 2 ** 20).toFixed(1)} MiB snapshot with `
      + `${orders.length} orders encoded and decoded (WAL record limit ${MAX_PAYLOAD_BYTES / 2 ** 20} MiB)`);
  });

  test("R17.7 the WAL record limit is unchanged", () => {
    const oversized = Buffer.alloc(MAX_PAYLOAD_BYTES + 1, 0x41);
    assert.throws(() => encodeFrame(oversized), /payload must be 1\.\.8388608/,
      "a WAL record above 8 MiB is still refused");
    assert.doesNotThrow(() => encodeFrame(oversized, MAX_SNAPSHOT_BYTES),
      "the same payload is acceptable under the snapshot limit");
  });

  test("R17.8 a frame beyond the snapshot limit is refused without allocating it", () => {
    // A header claiming more than the snapshot limit, with a valid header CRC,
    // must be refused by length rather than by trying to read the payload.
    const body = Buffer.from("{}", "utf8");
    const frame = encodeFrame(body, MAX_SNAPSHOT_BYTES);
    frame.writeUInt32BE(MAX_SNAPSHOT_BYTES + 1, 8);
    // Recompute the header CRC so the length is what the "writer" wrote,
    // rather than something the checksum would catch first.
    frame.writeUInt32BE(checksum(frame.subarray(0, 12)), 12);
    assert.throws(() => decodeSnapshot(frame), /unusable|invalid-length/);
  });

  test("R17.9 trailing bytes after the frame are refused", () => {
    const contents = {
      schema: 1, market: createMarket(MARKET_INPUT),
      decisionSeq: 1, walOffset: 0, walPrefixDigest: "0".repeat(64),
      state: {
        accounts: [], supply: [], orders: [],
        counters: { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 },
      },
      decisions: [],
    };
    const frame = encodeSnapshot(contents);
    assert.doesNotThrow(() => decodeSnapshot(frame));
    assert.throws(() => decodeSnapshot(Buffer.concat([frame, Buffer.from([0, 0, 0, 0])])),
      /trailing bytes/, "a file that is not exactly one frame is refused");
  });
});

describe("Review 17: strict bounded scanning", () => {
  async function populatedLog(d: string): Promise<number[]> {
    const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
    await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000) } });
    for (let i = 0; i < 6; i++) {
      await a.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(1_000 + i), quantity: btc(0.01) } });
    }
    await a.shutdown();
    const ends: number[] = [];
    scanIncrementally(logPath(d), (r) => { ends.push(r.endOffset); });
    return ends;
  }

  test("R17.10 no record extending past the bound is delivered", async () => {
    const d = dir("strict");
    try {
      const ends = await populatedLog(d);
      for (const boundary of [1, 7, 50]) {
        const authorized = (ends[1] as number) + boundary;
        const delivered: number[] = [];
        const outcome = scanIncrementally(logPath(d), (r) => { delivered.push(r.endOffset); }, { untilOffset: authorized });
        assert.equal(delivered.filter((e) => e > authorized).length, 0,
          `no record past ${authorized} may be delivered`);
        assert.equal(outcome.kind, "corrupt",
          "a bound inside a frame is an explicit failure, not a repairable tail");
      }
      console.log("#       R17.10 bounds inside a frame: refused, nothing delivered past the bound");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.11 an exact frame boundary stops cleanly", async () => {
    const d = dir("exact");
    try {
      const ends = await populatedLog(d);
      for (const end of ends.slice(0, 4)) {
        const delivered: number[] = [];
        const outcome = scanIncrementally(logPath(d), (r) => { delivered.push(r.endOffset); }, { untilOffset: end });
        assert.equal(outcome.kind, "stopped", `stopping exactly at ${end}`);
        assert.equal(delivered.at(-1), end, "the last delivered record ends exactly at the bound");
        assert.equal(delivered.filter((e) => e > end).length, 0);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.12 a durable prefix followed by complete unpublished frames", async () => {
    const d = dir("unpublished");
    try {
      const ends = await populatedLog(d);
      // Authorise only the first three frames; the rest exist and are complete
      // but unpublished, and must not be consumed.
      const authorized = ends[2] as number;
      const delivered: number[] = [];
      const outcome = scanIncrementally(logPath(d), (r) => { delivered.push(r.endOffset); }, { untilOffset: authorized });
      assert.equal(outcome.kind, "stopped");
      assert.equal(delivered.length, 3, "only the authorised frames are consumed");
      assert.equal(delivered.at(-1), authorized);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.13 a durable prefix followed by an incomplete unpublished frame", async () => {
    const d = dir("partial");
    try {
      const ends = await populatedLog(d);
      const authorized = ends[2] as number;
      // Truncate part-way into the next frame: the authorised prefix is still
      // whole, so consumption up to it must succeed.
      fs.truncateSync(logPath(d), authorized + 9);
      const delivered: number[] = [];
      const outcome = scanIncrementally(logPath(d), (r) => { delivered.push(r.endOffset); }, { untilOffset: authorized });
      assert.equal(outcome.kind, "stopped", "an incomplete frame past the bound is irrelevant");
      assert.equal(delivered.length, 3);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.14 invalid ranges are refused", async () => {
    const d = dir("ranges");
    try {
      const ends = await populatedLog(d);
      const size = fs.statSync(logPath(d)).size;
      assert.throws(() => scanIncrementally(logPath(d), () => {}, { untilOffset: size + 1 }),
        /beyond the log/, "a bound past the file is refused");
      assert.throws(() => scanIncrementally(logPath(d), () => {}, { fromOffset: 10, untilOffset: 5 }),
        /at or after/, "an inverted range is refused");
      assert.throws(() => scanIncrementally(logPath(d), () => {}, { fromOffset: -1 }),
        /non-negative/, "a negative offset is refused");
      assert.throws(() => scanIncrementally(logPath(d), () => {}, { untilOffset: 1.5 }),
        /safe integer/, "a fractional bound is refused");
      assert.ok(ends.length > 0);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.15 a starting offset inside a frame is refused", async () => {
    const d = dir("startmid");
    try {
      const ends = await populatedLog(d);
      const inside = (ends[1] as number) + 5;
      const outcome = scanIncrementally(logPath(d), () => {}, { fromOffset: inside, untilOffset: ends[3] as number });
      assert.equal(outcome.kind, "corrupt", "a start that is not a frame boundary is corruption, not a tail");
      console.log(`#       R17.15 start inside a frame: ${outcome.kind}`);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.16 the bound holds at every chunk size", async () => {
    const d = dir("chunks");
    try {
      const ends = await populatedLog(d);
      const authorized = ends[3] as number;
      for (const chunkBytes of [20, 64, 256, 1024, 65_536]) {
        const delivered: number[] = [];
        const outcome = scanIncrementally(logPath(d), (r) => { delivered.push(r.endOffset); },
          { untilOffset: authorized, chunkBytes });
        assert.equal(outcome.kind, "stopped", `chunk ${chunkBytes}`);
        assert.equal(delivered.length, 4, `chunk ${chunkBytes}: exactly the authorised frames`);
        assert.equal(delivered.at(-1), authorized);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.17 the scanner never writes to the log", async () => {
    const d = dir("readonly");
    try {
      const ends = await populatedLog(d);
      const before = fs.readFileSync(logPath(d));
      // Truncate into a frame so a repairing reader would be tempted to fix it.
      fs.truncateSync(logPath(d), (ends[4] as number) + 11);
      const after = fs.readFileSync(logPath(d));
      scanIncrementally(logPath(d), () => {});
      scanIncrementally(logPath(d), () => {}, { untilOffset: ends[2] as number });
      assert.ok(fs.readFileSync(logPath(d)).equals(after), "the scanner left the log byte-identical");
      assert.ok(before.length > after.length);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Review 17: history binding", () => {
  test("R17.18 the digest alone refuses an equal-length foreign history", async () => {
    // Two histories with the SAME framing length at the same decision, so the
    // sequence and frame-boundary checks both pass and only the digest can
    // tell them apart. The prices differ in value but not in digit count, so
    // every record serializes to the same number of bytes.
    const build = async (d: string, priceDigit: string): Promise<number> => {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000) } });
      for (let i = 0; i < 4; i++) {
        await a.submit({
          command: {
            kind: "place", userId: 1, side: "buy",
            price: `${priceDigit}${String(i)}0000000`, quantity: btc(0.01),
          },
        });
      }
      const snap = await a.snapshot();
      assert.notEqual(snap, null);
      await a.shutdown();
      return snap?.decisionSeq ?? 0;
    };

    const left = dir("digest-a");
    const right = dir("digest-b");
    try {
      const seqA = await build(left, "7");
      const seqB = await build(right, "8");
      assert.equal(seqA, seqB, "the two histories reach the same decision sequence");

      const sizeA = fs.statSync(logPath(left)).size;
      const sizeB = fs.statSync(logPath(right)).size;
      assert.equal(sizeA, sizeB, "and the same byte length, so only content differs");
      assert.ok(!fs.readFileSync(logPath(left)).equals(fs.readFileSync(logPath(right))),
        "the bytes genuinely differ");

      const source = listSnapshots(left)[0] as { path: string };
      const target = listSnapshots(right)[0] as { path: string };
      fs.copyFileSync(source.path, target.path);

      const x = DurableExchange.open(right, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(x.recovery.snapshotUsed, null, "the foreign checkpoint is refused");
      assert.ok(x.recovery.snapshotsRejected.some((r) => /different history|digest/.test(r)),
        `expected a digest refusal, got ${JSON.stringify(x.recovery.snapshotsRejected)}`);
      console.log(`#       R17.18 equal-length foreign history (${sizeA} bytes both) refused by digest`);
      assert.deepEqual(x.checkInvariants(), []);
      await x.shutdown();
    } finally {
      fs.rmSync(left, { recursive: true, force: true });
      fs.rmSync(right, { recursive: true, force: true });
    }
  });

  test("R17.19 a checkpoint whose offset and sequence disagree is refused", async () => {
    const d = dir("disagree");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000) } });
      for (let i = 0; i < 4; i++) {
        await a.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(100 + i), quantity: btc(0.01) } });
      }
      await a.snapshot();
      await a.shutdown();

      // Move the offset to a DIFFERENT but still valid frame boundary, and
      // recompute the digest so it matches those bytes. Only the association
      // between the offset and the claimed sequence is now wrong.
      const ends: number[] = [];
      scanIncrementally(logPath(d), (r) => { ends.push(r.endOffset); });
      const file = listSnapshots(d)[0] as { path: string };
      const raw = fs.readFileSync(file.path);
      const body = JSON.parse(raw.subarray(16, raw.length - 4).toString("utf8")) as Record<string, unknown>;
      const earlier = ends[2] as number;
      body["walOffset"] = earlier;
      body["walPrefixDigest"] = walPrefixDigest(d, earlier);
      fs.writeFileSync(file.path, encodeFrame(Buffer.from(JSON.stringify(body), "utf8"), MAX_SNAPSHOT_BYTES));

      const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(x.recovery.snapshotUsed, null, "a valid digest at the wrong point is still refused");
      assert.ok(x.recovery.snapshotsRejected.some((r) => /different points in the log/.test(r)),
        `expected a sequence/offset refusal, got ${JSON.stringify(x.recovery.snapshotsRejected)}`);
      console.log(`#       R17.19 ${(x.recovery.snapshotsRejected[0] ?? "").slice(0, 110)}`);
      assert.deepEqual(x.checkInvariants(), []);
      await x.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Review 17: lifecycle and guards", () => {
  test("R17.20 a snapshot requested during a group-commit barrier does not publish mid-batch", async () => {
    const d = dir("barrier");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, {
        durability: "group-commit", maxBatchSize: 32, queueCapacity: 1024,
      });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000) } });

      // Hold the fsync open so a batch is genuinely mid-barrier, then make a
      // REAL snapshot request during it rather than inspecting a metric.
      let snapshotResult: unknown = "not settled";
      armWalFault({ kind: "fsync-delay", ms: 300, onEnter: () => {
        void a.snapshot().then((r) => { snapshotResult = r; });
      } });

      const inFlight: Promise<unknown>[] = [];
      for (let i = 0; i < 8; i++) {
        inFlight.push(a.submit({
          command: { kind: "place", userId: 1, side: "buy", price: usdt(1_000 + i), quantity: btc(0.01) },
        }));
      }
      const results = await Promise.all(inFlight);
      assert.ok(results.every((r) => (r as { status: string }).status === "accepted"),
        "the batch itself completes normally");

      // Give the in-barrier request time to settle either way.
      await new Promise<void>((r) => setTimeout(r, 200));
      const marks = a.watermarks();
      assert.equal(marks.speculativeDecisions, 0, "no speculative state remains afterwards");

      // Whatever it returned, it must not have published a checkpoint that
      // describes a point the batch had not reached.
      for (const generation of listSnapshots(d)) {
        assert.ok(generation.decisionSeq <= marks.durableSeq,
          `a checkpoint at ${generation.decisionSeq} must not exceed the durable sequence ${marks.durableSeq}`);
      }
      console.log(`#       R17.20 in-barrier request returned ${snapshotResult === null ? "null (declined)" : "a checkpoint"}`
        + `, generations: ${listSnapshots(d).length}, durableSeq ${marks.durableSeq}`);
      assert.deepEqual(a.checkInvariants(), []);
      await a.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.21 a snapshot suspended across shutdown does not publish", async () => {
    const d = dir("afterclose");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", queueCapacity: 1024 });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000) } });
      const before = listSnapshots(d).length;

      // Suspend the request deterministically: hold the fsync open so the
      // exchange is genuinely mid-barrier, request a checkpoint from inside
      // that window, and begin shutting down while it waits. A request that
      // already sits at a committed boundary publishes legitimately - queuing
      // work is not enough, because the consumer has not started yet.
      let settled: unknown = "pending";
      let closing: Promise<void> | null = null;
      armWalFault({ kind: "fsync-delay", ms: 300, onEnter: () => {
        void a.snapshot().then((r) => { settled = r; });
        closing = a.shutdown();
      } });

      const work = Promise.all([0, 1, 2, 3].map((i) => a.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(100 + i), quantity: btc(0.01) },
      })));
      await work;
      await (closing ?? Promise.resolve());
      await new Promise<void>((r) => setTimeout(r, 150));

      assert.equal(settled, null, "a checkpoint suspended across shutdown does not publish");
      assert.equal(listSnapshots(d).length, before, "and no generation appeared");

      // And a request made after shutdown is refused outright.
      assert.equal(await a.snapshot(), null, "a request after shutdown is refused");
      assert.equal(listSnapshots(d).length, before);
      console.log("#       R17.21 suspended and post-shutdown requests both declined, no generation written");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.22 a refused candidate leaves no restored state behind", async () => {
    const d = dir("fallback-clean");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000) } });
      for (let i = 0; i < 3; i++) {
        await a.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(100 + i), quantity: btc(0.01) } });
      }
      await a.snapshot();
      await a.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(200), quantity: btc(0.01) } });
      await a.snapshot();
      const expected = JSON.stringify({
        counters: a.counters(), orders: a.allOrders().length,
        usdt: a.balanceOf(1, "USDT"),
      }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      await a.shutdown();

      // Break EVERY generation after validation but before it can be adopted:
      // the state restores, then the decision list is made unusable.
      const generations = listSnapshots(d);
      assert.ok(generations.length >= 2, "at least two generations are retained");
      for (const g of generations) {
        const raw = fs.readFileSync(g.path);
        const body = JSON.parse(raw.subarray(16, raw.length - 4).toString("utf8")) as Record<string, unknown>;
        body["decisions"] = [{ scoped: "x", identity: "y", status: "accepted" }];   // no transaction
        fs.writeFileSync(g.path, encodeFrame(Buffer.from(JSON.stringify(body), "utf8"), MAX_SNAPSHOT_BYTES));
      }

      const x = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      assert.equal(x.recovery.snapshotUsed, null, "every generation was refused");
      assert.equal(x.recovery.snapshotsRejected.length, generations.length, "and each was recorded");
      const actual = JSON.stringify({
        counters: x.counters(), orders: x.allOrders().length,
        usdt: x.balanceOf(1, "USDT"),
      }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      assert.equal(actual, expected,
        "full replay reaches the identical state, with nothing left over from a refused candidate");
      assert.deepEqual(x.checkInvariants(), []);
      console.log(`#       R17.22 ${generations.length} generations refused, full replay state identical`);
      await x.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.23 two published generations are retained", async () => {
    const d = dir("retain");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit" });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000) } });
      for (let i = 0; i < 5; i++) {
        await a.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(100 + i), quantity: btc(0.01) } });
        await a.snapshot();
      }
      const generations = listSnapshots(d);
      assert.equal(generations.length, 2, "exactly two generations are kept under the default policy");
      assert.ok((generations[0]?.decisionSeq ?? 0) > (generations[1]?.decisionSeq ?? 0), "newest first");
      await a.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });

  test("R17.24 every public authoritative read is guarded alike", async () => {
    const d = dir("guards");
    try {
      const a = DurableExchange.open(d, MARKET_INPUT, { durability: "group-commit", maxBatchSize: 16 });
      await a.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000) } });

      // Mid-barrier, every authoritative read must behave the same way.
      const observed: Record<string, string> = {};
      armWalFault({ kind: "fsync-delay", ms: 200, onEnter: () => {
        const probe = (name: string, read: () => unknown): void => {
          try { read(); observed[name] = "returned"; }
          catch { observed[name] = "refused"; }
        };
        probe("counters", () => a.counters());
        probe("balanceOf", () => a.balanceOf(1, "USDT"));
        probe("allOrders", () => a.allOrders());
        probe("bestBid", () => a.bestBid());
        probe("bestAsk", () => a.bestAsk());
        probe("supplyOf", () => a.supplyOf("USDT"));
        probe("knownAccounts", () => a.knownAccounts());
      } });

      await Promise.all([0, 1, 2].map((i) => a.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(100 + i), quantity: btc(0.01) },
      })));
      await new Promise<void>((r) => setTimeout(r, 100));

      const distinct = new Set(Object.values(observed));
      console.log(`#       R17.24 mid-barrier reads: ${JSON.stringify(observed)}`);
      assert.equal(distinct.size, 1,
        `every authoritative read must behave alike mid-barrier, got ${JSON.stringify(observed)}`);
      await a.shutdown();
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe("Review 17: bus-level read guards", () => {
  test("R17.25 bookSnapshot is guarded on the bus like its neighbours", async () => {
    // bookSnapshot is not exposed on DurableExchange, which is how its missing
    // guard escaped notice: every neighbouring read refused mid-barrier and on
    // a poisoned engine while this one answered.
    const { CommandBus } = await import("../../src/queue/CommandBus.js");
    const source = fs.readFileSync("src/queue/CommandBus.ts", "utf8");
    const reads = [
      "counters", "balanceOf", "supplyOf", "orderOf", "allOrders",
      "knownAccounts", "bestBid", "bestAsk", "bookSnapshot",
    ];
    for (const name of reads) {
      const line = source.split("\n").find((l) => l.includes(`public ${name}(`));
      assert.notEqual(line, undefined, `${name} must exist`);
      assert.ok((line ?? "").includes("#assertReadable()"),
        `${name} must carry the same readability guard as its neighbours`);
    }
    assert.ok(typeof CommandBus === "function");
    console.log(`#       R17.25 ${reads.length} authoritative reads all guarded`);
  });
});
