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
  MAX_SNAPSHOT_BYTES, encodeSnapshot, decodeSnapshot, listSnapshots,
} from "../../src/wal/snapshot.js";
import { MAX_PAYLOAD_BYTES, checksum, encodeFrame } from "../../src/wal/format.js";
import { scanIncrementally } from "../../src/wal/incremental.js";
import { logPath } from "../../src/wal/scanner.js";
import { createMarket } from "../../src/domain/units.js";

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
      decisionSeq: 1, walOffset: 0, walPrefixDigest: 0,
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
      decisionSeq: 1, walOffset: 0, walPrefixDigest: 0,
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
