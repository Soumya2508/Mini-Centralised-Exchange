import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket } from "../../src/domain/units.js";
import { ExchangeEngine } from "../../src/engine/ExchangeEngine.js";
import type { ResolvedTransaction } from "../../src/engine/Planner.js";
import {
  decodeFrame, encodeFrame, checksum, FORMAT_VERSION, HEADER_SIZE,
  MAGIC, MAX_PAYLOAD_BYTES,
} from "../../src/wal/format.js";
import { decodeRecord, encodeRecord, WalDecodeError, type WalRecord } from "../../src/wal/codec.js";
import { WalWriter, WalWriteError, LOG_FILENAME } from "../../src/wal/writer.js";
import { scanLog, logExists } from "../../src/wal/scanner.js";
import { WalLock, WalLockError, LOCK_FILENAME } from "../../src/wal/lock.js";
import { armWalFault } from "../../src/wal/faults.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET = createMarket(MARKET_INPUT);
const J = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** An order-insensitive deep comparison, since key order is not part of the contract. */
function deepEqualIgnoringKeyOrder(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => {
    if (typeof v === "bigint") return `B:${v.toString()}`;
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) o[k] = norm((v as Record<string, unknown>)[k]);
      return o;
    }
    return v;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** Flip bits in a buffer; indexed assignment is not permitted under strict index checks. */
function flip(buffer: Buffer, index: number, mask = 0xff): void {
  buffer.writeUInt8(buffer.readUInt8(index) ^ mask, index);
}

function tmpdir(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wal-${name}-`));
}

/** Real transactions from the engine, one of each shape. */
function sampleTransactions(): Record<string, ResolvedTransaction> {
  const e = new ExchangeEngine(MARKET_INPUT);
  const out: Record<string, ResolvedTransaction> = {};
  const must = (r: ReturnType<ExchangeEngine["execute"]>): ResolvedTransaction => {
    assert.equal(r.ok, true, `setup command failed: ${J(r)}`);
    return (r as { ok: true; transaction: ResolvedTransaction }).transaction;
  };
  out["credit"] = must(e.executeAdmin({ kind: "credit", userId: 1, asset: "USDT", amount: "100000000000" }));
  must(e.executeAdmin({ kind: "credit", userId: 2, asset: "BTC", amount: "100000000000" }));
  must(e.executeAdmin({ kind: "credit", userId: 3, asset: "BTC", amount: "100000000000" }));
  out["resting"] = must(e.execute({ kind: "place", userId: 2, side: "sell", price: "100000000", quantity: "50000000" }));
  out["singleMaker"] = must(e.execute({ kind: "place", userId: 1, side: "buy", price: "100000000", quantity: "50000000" }));
  // A sweep across several makers at several prices.
  for (let i = 0; i < 8; i++) {
    must(e.execute({ kind: "place", userId: 3, side: "sell", price: String((100 + i) * 1_000_000), quantity: "10000000" }));
  }
  out["sweep"] = must(e.execute({ kind: "place", userId: 1, side: "buy", price: "110000000", quantity: "80000000" }));
  const resting = must(e.execute({ kind: "place", userId: 2, side: "sell", price: "150000000", quantity: "10000000" }));
  out["cancel"] = must(e.execute({ kind: "cancel", userId: 2, orderId: resting.acceptedOrder?.orderId as number }));
  return out;
}

const SAMPLES = sampleTransactions();

function acceptedRecord(transaction: ResolvedTransaction, decisionSeq = 1): WalRecord {
  return {
    type: "accepted", decisionSeq, domain: "trading", identity: "place|1|buy|100000000|50000000",
    idempotencyKey: "key-1", userId: transaction.userId, transaction,
  };
}

// ═══ Framing ════════════════════════════════════════════════════

describe("D1: frame encoding", () => {
  test("F1. a frame round-trips and the layout is exactly as specified", () => {
    const payload = Buffer.from("hello wal", "utf8");
    const frame = encodeFrame(payload);
    assert.equal(frame.length, 20 + payload.length);
    assert.ok(frame.subarray(0, 4).equals(MAGIC));
    assert.equal(frame.readUInt16BE(4), FORMAT_VERSION);
    assert.equal(frame.readUInt16BE(6), 0, "flags reserved");
    assert.equal(frame.readUInt32BE(8), payload.length);
    assert.equal(frame.readUInt32BE(12), checksum(frame.subarray(0, 12)));
    assert.ok(frame.subarray(16, 16 + payload.length).equals(payload));
    assert.equal(frame.readUInt32BE(16 + payload.length), checksum(payload));

    const result = decodeFrame(frame, 0);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.ok(result.payload.equals(payload));
      assert.equal(result.totalBytes, frame.length);
    }
  });

  test("F2. CRC-32 matches the standard check vector", () => {
    // Guards against a future change to a different polynomial silently making
    // every existing log unreadable.
    assert.equal(checksum(Buffer.from("123456789", "ascii")), 3_421_780_262);
    assert.equal(checksum(Buffer.alloc(0)), 0);
  });

  test("F3. an empty or oversized payload is refused at encode time", () => {
    assert.throws(() => encodeFrame(Buffer.alloc(0)), RangeError);
    assert.throws(() => encodeFrame(Buffer.alloc(MAX_PAYLOAD_BYTES + 1)), RangeError);
    // The maximum itself is accepted.
    const max = encodeFrame(Buffer.alloc(MAX_PAYLOAD_BYTES, 0x41));
    assert.equal(max.length, MAX_PAYLOAD_BYTES + 20);
    assert.equal(decodeFrame(max, 0).ok, true);
  });

  test("F4. a partial header, payload or checksum is INCOMPLETE, not corrupt", () => {
    const frame = encodeFrame(Buffer.from("abcdefghij", "utf8"));
    for (const cut of [0, 1, 8, 15, HEADER_SIZE, HEADER_SIZE + 5, frame.length - 1]) {
      const r = decodeFrame(frame.subarray(0, cut), 0);
      assert.equal(r.ok, false, `a ${cut}-byte prefix must not decode`);
      if (!r.ok) {
        assert.equal(r.failure.kind, "incomplete",
          `a ${cut}-byte prefix is an interrupted write, not corruption`);
      }
    }
    // The complete frame decodes.
    assert.equal(decodeFrame(frame, 0).ok, true);
  });

  test("F5. a corrupted header is distinguished from a torn tail", () => {
    const base = encodeFrame(Buffer.from("payload-here", "utf8"));

    // Magic is checked BEFORE the header checksum: without the magic these
    // bytes are not a frame at all, and reporting a checksum mismatch would
    // misdescribe what is wrong.
    const magic = Buffer.from(base);
    magic.writeUInt8(0x00, 0);
    assert.equal((decodeFrame(magic, 0) as { failure: { kind: string } }).failure.kind, "bad-magic");

    // A corrupted LENGTH is the case the header checksum exists for: without
    // it, an inflated length is indistinguishable from an unfinished write.
    const inflated = Buffer.from(base);
    inflated.writeUInt32BE(4_000_000_000, 8);
    const r = decodeFrame(inflated, 0);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.failure.kind, "bad-header-checksum", "detected before the length is used");

    // A length the writer could never have produced, with a VALID header crc.
    const impossible = Buffer.from(base);
    impossible.writeUInt32BE(MAX_PAYLOAD_BYTES + 1, 8);
    impossible.writeUInt32BE(checksum(impossible.subarray(0, 12)), 12);
    assert.equal((decodeFrame(impossible, 0) as { failure: { kind: string } }).failure.kind, "invalid-length");

    // An unsupported version must never be read under this build's rules.
    const future = Buffer.from(base);
    future.writeUInt16BE(FORMAT_VERSION + 1, 4);
    future.writeUInt32BE(checksum(future.subarray(0, 12)), 12);
    assert.equal((decodeFrame(future, 0) as { failure: { kind: string } }).failure.kind, "unsupported-version");

    // Reserved flags mean semantics this build does not implement.
    const flagged = Buffer.from(base);
    flagged.writeUInt16BE(1, 6);
    flagged.writeUInt32BE(checksum(flagged.subarray(0, 12)), 12);
    assert.equal((decodeFrame(flagged, 0) as { failure: { kind: string } }).failure.kind, "reserved-flags-set");
  });

  test("F6. a COMPLETE frame with a wrong payload checksum is corruption", () => {
    const frame = encodeFrame(Buffer.from("the quick brown fox", "utf8"));
    const tampered = Buffer.from(frame);
    flip(tampered, HEADER_SIZE + 4);                    // flip a payload byte
    const r = decodeFrame(tampered, 0);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.failure.kind, "bad-payload-checksum");

    // Flipping a bit in the payload CRC itself is equally corruption.
    const crcFlip = Buffer.from(frame);
    flip(crcFlip, frame.length - 1, 0x01);
    assert.equal((decodeFrame(crcFlip, 0) as { failure: { kind: string } }).failure.kind, "bad-payload-checksum");
  });
});

// ═══ Codec ══════════════════════════════════════════════════════

describe("D1: codec", () => {
  test("C1. every transaction shape round-trips exactly", () => {
    for (const [name, transaction] of Object.entries(SAMPLES)) {
      const decoded = decodeRecord(MARKET, encodeRecord(acceptedRecord(transaction)));
      assert.equal(decoded.type, "accepted");
      if (decoded.type !== "accepted") continue;
      assert.ok(deepEqualIgnoringKeyOrder(decoded.transaction, transaction), `${name} did not round-trip`);
      assert.ok(Object.isFrozen(decoded.transaction));
    }
    // Including the largest financial values the market permits.
    const big = SAMPLES["sweep"] as ResolvedTransaction;
    assert.ok(big.trades.length >= 2, "the sweep sample must actually sweep");
  });

  test("C2. financial values survive as exact integers, not doubles", () => {
    // 10^30 is far above 2^53: as a JSON number it would round.
    const payload = encodeRecord({
      type: "genesis", decisionSeq: 0, market: MARKET,
      counters: { nextTransactionSeq: 1, nextOrderId: 1, nextTradeId: 1 },
    });
    const text = payload.toString("utf8");
    assert.match(text, /"tickSize":"10000"/, "bigints are encoded as strings");
    assert.doesNotMatch(text, /"tickSize":10000[,}]/, "never as JSON numbers");

    const decoded = decodeRecord(null, payload, createMarket);
    assert.equal(decoded.type, "genesis");
    if (decoded.type === "genesis") {
      assert.equal(decoded.market.tickSize, 10_000n);
      assert.equal(decoded.market.baseScale, MARKET.baseScale);
      assert.equal(decoded.market.maxNotional, MARKET.maxNotional);
    }
  });

  test("C3. an unsupported payload schema is rejected outright", () => {
    const payload = encodeRecord(acceptedRecord(SAMPLES["credit"] as ResolvedTransaction));
    const body = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
    for (const schema of [0, 2, 99, "1", null, undefined]) {
      const mutated = { ...body, schema };
      assert.throws(
        () => decodeRecord(MARKET, Buffer.from(JSON.stringify(mutated), "utf8")),
        (e: unknown) => e instanceof WalDecodeError && /unsupported payload schema/.test(e.message),
        `schema ${String(schema)} must be refused`,
      );
    }
  });

  test("C4. invalid resolved-transaction representations are rejected, field by field", () => {
    const original = SAMPLES["singleMaker"] as ResolvedTransaction;
    const body = JSON.parse(encodeRecord(acceptedRecord(original)).toString("utf8")) as Record<string, unknown>;
    const tx = (): Record<string, unknown> => JSON.parse(JSON.stringify(body["transaction"])) as Record<string, unknown>;
    const attempt = (mutate: (t: Record<string, unknown>) => void, why: string): void => {
      const t = tx();
      mutate(t);
      assert.throws(
        () => decodeRecord(MARKET, Buffer.from(JSON.stringify({ ...body, transaction: t }), "utf8")),
        WalDecodeError, why,
      );
    };

    attempt((t) => { t["transactionSeq"] = 0; }, "a transaction sequence must be positive");
    attempt((t) => { t["expectedPredecessorSeq"] = 99; }, "the predecessor must be seq - 1");
    attempt((t) => { t["kind"] = "transfer"; }, "an unknown transaction kind");
    attempt((t) => { t["acceptedOrder"] = null; }, "a place must carry its order");
    attempt((t) => { delete t["trades"]; }, "a missing key");
    attempt((t) => { t["unexpected"] = 1; }, "an unexpected key");
    attempt((t) => { t["executedQty"] = "-50000000"; }, "a negative quantity");
    attempt((t) => { t["executedQty"] = 50_000_000; }, "a JSON number where a canonical string is required");
    attempt((t) => { t["executedQty"] = "050000000"; }, "a non-canonical integer string");
    attempt((t) => { t["executedQty"] = "1e8"; }, "an exponent");
    attempt((t) => { t["overReservationRefund"] = "-1"; }, "a negative refund");
    attempt((t) => {
      const o = t["acceptedOrder"] as Record<string, unknown>;
      o["price"] = "100000001";                           // not tick-aligned
    }, "a misaligned price");
    attempt((t) => {
      const o = t["acceptedOrder"] as Record<string, unknown>;
      o["openQty"] = "1";                                 // not lot-aligned
    }, "a misaligned quantity");
    attempt((t) => {
      const o = t["acceptedOrder"] as Record<string, unknown>;
      o["status"] = "OPEN";                               // contradicts its fills
    }, "a status that contradicts the quantities");
    attempt((t) => {
      const o = t["acceptedOrder"] as Record<string, unknown>;
      o["originalQty"] = "60000000";                      // identity broken
    }, "a broken quantity identity");
    attempt((t) => {
      const trades = t["trades"] as Record<string, unknown>[];
      (trades[0] as Record<string, unknown>)["quoteAmount"] = "1";
    }, "a settlement amount that does not equal settle(price, quantity)");
    attempt((t) => {
      const trades = t["trades"] as Record<string, unknown>[];
      (trades[0] as Record<string, unknown>)["takerOrderId"] = 999;
    }, "a trade whose taker is not the accepted order");
    attempt((t) => {
      const c = t["countersAfter"] as Record<string, unknown>;
      c["nextTransactionSeq"] = 999;
    }, "counters that do not follow the transaction");
    attempt((t) => {
      const b = t["balanceUpdates"] as Record<string, unknown>[];
      (b[0] as Record<string, unknown>)["asset"] = "DOGE";
    }, "an asset outside this market");
    attempt((t) => {
      const b = t["balanceUpdates"] as Record<string, unknown>[];
      b.push({ ...(b[0] as Record<string, unknown>) });
    }, "two updates for the same user and asset");

    // The unmutated record still decodes, so the harness is not vacuous.
    assert.doesNotThrow(() => decodeRecord(MARKET, Buffer.from(JSON.stringify(body), "utf8")));
  });

  test("C5. a decoded payload is never trusted as an object", () => {
    // Accessors must not run, and a prototype-bearing payload is refused.
    const hostile = '{"schema":1,"semver":"1.0.0","decisionSeq":1,"type":"rejected","domain":"trading",'
      + '"identity":"x","idempotencyKey":null,"userId":1,"rejection":{"code":"X","message":"m"},"__proto__":{"polluted":true}}';
    // JSON.parse makes "__proto__" an ordinary own property, so the exact-key
    // check sees it as an unexpected key and refuses the record. Failing
    // closed is the right answer: a payload carrying keys this build does not
    // recognise is not one it should interpret.
    assert.throws(() => decodeRecord(MARKET, Buffer.from(hostile, "utf8")), WalDecodeError);
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined, "no prototype pollution");

    // The same record without the hostile key decodes, and carries a clean prototype.
    const clean = '{"schema":1,"semver":"1.0.0","decisionSeq":1,"type":"rejected","domain":"trading",'
      + '"identity":"x","idempotencyKey":null,"userId":1,"rejection":{"code":"X","message":"m"}}';
    const decoded = decodeRecord(MARKET, Buffer.from(clean, "utf8"));
    assert.equal(decoded.type, "rejected");
    assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
    // Not valid JSON at all.
    assert.throws(() => decodeRecord(MARKET, Buffer.from("{not json", "utf8")), WalDecodeError);
    // A non-object payload.
    assert.throws(() => decodeRecord(MARKET, Buffer.from("[1,2,3]", "utf8")), WalDecodeError);
    assert.throws(() => decodeRecord(MARKET, Buffer.from("\"a string\"", "utf8")), WalDecodeError);
  });

  test("C6. a rejected decision carries no financial effect", () => {
    const record: WalRecord = {
      type: "rejected", decisionSeq: 2, domain: "trading", identity: "place|1|buy|1|1",
      idempotencyKey: "poor", userId: 1,
      rejection: { code: "INSUFFICIENT_BALANCE", message: "not enough USDT" },
    };
    const decoded = decodeRecord(MARKET, encodeRecord(record));
    assert.equal(decoded.type, "rejected");
    if (decoded.type === "rejected") {
      assert.equal(decoded.rejection.code, "INSUFFICIENT_BALANCE");
      assert.equal(decoded.idempotencyKey, "poor");
      assert.equal(decoded.decisionSeq, 2);
      assert.equal("transaction" in decoded, false, "a rejection has no transaction");
    }
    // A lower-case or over-long code is not a code.
    const bad = JSON.parse(encodeRecord(record).toString("utf8")) as Record<string, unknown>;
    (bad["rejection"] as Record<string, unknown>)["code"] = "not a code";
    assert.throws(() => decodeRecord(MARKET, Buffer.from(JSON.stringify(bad), "utf8")), WalDecodeError);
  });

  test("C7. an idempotency key outside the permitted alphabet is rejected", () => {
    const base = JSON.parse(encodeRecord(acceptedRecord(SAMPLES["credit"] as ResolvedTransaction)).toString("utf8")) as Record<string, unknown>;
    for (const key of ["with space", "with\u0000null", "x".repeat(129), 42, {}]) {
      assert.throws(
        () => decodeRecord(MARKET, Buffer.from(JSON.stringify({ ...base, idempotencyKey: key }), "utf8")),
        WalDecodeError, `key ${J(key)} must be refused`,
      );
    }
    // null means "no key", which is legal.
    assert.doesNotThrow(() => decodeRecord(MARKET, Buffer.from(JSON.stringify({ ...base, idempotencyKey: null }), "utf8")));
  });
});

// ═══ Writer, scanner, ownership ═════════════════════════════════

describe("D1: writer and scanner", () => {
  test("W1. append then sync, and the scan is clean", () => {
    const dir = tmpdir("clean");
    const w = WalWriter.create(dir);
    const payloads = [Buffer.from("one"), Buffer.from("two"), Buffer.from("three")];
    const offsets = payloads.map((p) => w.appendDurable(p));
    // 20 bytes of overhead per frame: 3 + 20, 3 + 20, 5 + 20.
    assert.deepEqual(offsets, [0, 23, 46]);
    assert.equal(w.offset, 71);
    w.close();

    const scan = scanLog(dir);
    assert.equal(scan.kind, "clean");
    if (scan.kind === "clean") {
      assert.deepEqual(scan.frames.map((f) => f.payload.toString()), ["one", "two", "three"]);
      assert.deepEqual(scan.frames.map((f) => f.offset), [0, 23, 46]);
      assert.equal(scan.appendOffset, 71);
    }
  });

  test("W2. a short write still produces a complete frame", () => {
    const dir = tmpdir("short");
    const w = WalWriter.create(dir);
    w.appendDurable(Buffer.from("first"));
    // The next write transfers 7 bytes and reports it; the loop must finish.
    armWalFault(w, { kind: "short-write", bytes: 7 });
    w.appendDurable(Buffer.from("a longer second payload"));
    w.close();

    const scan = scanLog(dir);
    assert.equal(scan.kind, "clean", "a short write is not a failure, it is a partial transfer");
    if (scan.kind === "clean") {
      assert.deepEqual(scan.frames.map((f) => f.payload.toString()), ["first", "a longer second payload"]);
    }
  });

  test("W3. a write that fails mid-frame stops the writer for good", () => {
    const dir = tmpdir("writefail");
    const w = WalWriter.create(dir);
    w.appendDurable(Buffer.from("durable record"));
    const goodOffset = w.offset;

    armWalFault(w, { kind: "write-error", bytes: 9 });
    assert.throws(() => w.append(Buffer.from("this frame will be torn")), WalWriteError);
    assert.notEqual(w.failed, null);
    assert.equal(w.failed?.phase, "append");

    // No further append is attempted past an uncertain tail.
    assert.throws(() => w.append(Buffer.from("later")), /stopped after an earlier append failure/);
    assert.throws(() => w.sync(), /stopped after an earlier append failure/);
    w.close();

    // The log now ends in a partial frame, which is a torn tail.
    const scan = scanLog(dir);
    assert.equal(scan.kind, "torn-tail");
    if (scan.kind === "torn-tail") {
      assert.equal(scan.appendOffset, goodOffset, "the append point is where the last VALID frame ended");
      assert.equal(scan.frames.length, 1);
      assert.equal(scan.discardableBytes, 9);
    }
  });

  test("W4. a write making no progress fails instead of spinning", () => {
    const dir = tmpdir("zero");
    const w = WalWriter.create(dir);
    armWalFault(w, { kind: "write-zero" });
    assert.throws(() => w.append(Buffer.from("payload")), /accepted 0 bytes/);
    assert.equal(w.failed?.phase, "append");
    w.close();
  });

  test("W5. a failed fsync stops the writer and claims nothing about what survived", () => {
    const dir = tmpdir("fsyncfail");
    const w = WalWriter.create(dir);
    w.appendDurable(Buffer.from("durable"));
    w.append(Buffer.from("appended but not yet durable"));
    armWalFault(w, { kind: "fsync-error" });
    assert.throws(() => w.sync(), (e: unknown) =>
      e instanceof WalWriteError && e.phase === "sync" && /unknown and a retry cannot establish it/.test(e.message));
    // Not retried: a failed fsync may have discarded the dirty pages, so a
    // second call could report success over data that is gone.
    assert.throws(() => w.sync(), /stopped after an earlier sync failure/);
    assert.throws(() => w.append(Buffer.from("more")), /stopped after an earlier sync failure/);
    w.close();
  });

  test("W6. appending resumes correctly after a permitted tail repair", () => {
    const dir = tmpdir("repair");
    const w = WalWriter.create(dir);
    w.appendDurable(Buffer.from("record one"));
    w.appendDurable(Buffer.from("record two"));
    const good = w.offset;
    // A torn tail: raw bytes appended outside the writer, as a crash would leave.
    w.close();
    fs.appendFileSync(path.join(dir, LOG_FILENAME), Buffer.from([0x4d, 0x43, 0x58]));

    const before = scanLog(dir);
    assert.equal(before.kind, "torn-tail");
    if (before.kind !== "torn-tail") return;
    assert.equal(before.appendOffset, good);

    // Reopening at the repair point truncates the partial frame durably.
    const w2 = WalWriter.open(dir, before.appendOffset);
    assert.equal(w2.offset, good);
    assert.equal(fs.statSync(path.join(dir, LOG_FILENAME)).size, good, "the torn bytes are gone before anything is written over them");
    w2.appendDurable(Buffer.from("record three"));
    w2.close();

    const after = scanLog(dir);
    assert.equal(after.kind, "clean");
    if (after.kind === "clean") {
      assert.deepEqual(after.frames.map((f) => f.payload.toString()), ["record one", "record two", "record three"]);
    }
  });

  test("W7. interior corruption is never silently discarded", () => {
    const dir = tmpdir("interior");
    const w = WalWriter.create(dir);
    const first = w.appendDurable(Buffer.from("first record"));
    const second = w.appendDurable(Buffer.from("second record"));
    w.appendDurable(Buffer.from("third record"));
    w.close();
    assert.equal(first, 0);

    // Flip a byte inside the SECOND frame's payload: the frame is complete.
    const file = path.join(dir, LOG_FILENAME);
    const bytes = fs.readFileSync(file);
    flip(bytes, second + HEADER_SIZE + 2);
    fs.writeFileSync(file, bytes);

    const scan = scanLog(dir);
    assert.equal(scan.kind, "corrupt", "a complete frame that is wrong is not a torn tail");
    if (scan.kind === "corrupt") {
      assert.equal(scan.offset, second);
      assert.equal(scan.failure.kind, "bad-payload-checksum");
      assert.equal(scan.framesBefore.length, 1, "records before the damage are reported, not lost");
      assert.match(scan.reason, /COMPLETE/);
      assert.match(scan.reason, /not discarded/);
    }
  });

  test("W8. an empty log scans clean with nothing in it", () => {
    const dir = tmpdir("empty");
    assert.equal(logExists(dir), false);
    const w = WalWriter.create(dir);
    w.close();
    assert.equal(logExists(dir), true);
    const scan = scanLog(dir);
    assert.equal(scan.kind, "clean");
    if (scan.kind === "clean") {
      assert.equal(scan.frames.length, 0);
      assert.equal(scan.appendOffset, 0);
    }
  });

  test("W9. create refuses to overwrite an existing log", () => {
    const dir = tmpdir("exists");
    WalWriter.create(dir).close();
    assert.throws(() => WalWriter.create(dir), (e: unknown) =>
      (e as NodeJS.ErrnoException).code === "EEXIST");
  });
});

describe("D1: exclusive ownership", () => {
  test("L1. a second acquisition in the same directory is refused", () => {
    const dir = tmpdir("lock");
    const lock = WalLock.acquire(dir);
    assert.ok(fs.existsSync(path.join(dir, LOCK_FILENAME)));
    assert.equal(lock.info.pid, process.pid);

    assert.throws(() => WalLock.acquire(dir), (e: unknown) =>
      e instanceof WalLockError && /already owned/.test(e.message));

    // The refusal reports the existing owner for an operator to check.
    try { WalLock.acquire(dir); } catch (e) {
      const info = (e as WalLockError).existing as { pid: number };
      assert.equal(info.pid, process.pid);
    }

    // And says plainly that it will not resolve this itself.
    try { WalLock.acquire(dir); } catch (e) {
      assert.match((e as Error).message, /NOT resolved automatically/);
      assert.match((e as Error).message, /by hand/);
    }

    lock.release();
    assert.equal(fs.existsSync(path.join(dir, LOCK_FILENAME)), false);
    // Released, so it can be acquired again.
    const again = WalLock.acquire(dir);
    again.release();
  });

  test("L2. release is idempotent and survives a missing lockfile", () => {
    const dir = tmpdir("lockrelease");
    const lock = WalLock.acquire(dir);
    lock.release();
    assert.equal(lock.released, true);
    assert.doesNotThrow(() => lock.release());
    // Someone removed it by hand.
    const other = WalLock.acquire(dir);
    fs.unlinkSync(path.join(dir, LOCK_FILENAME));
    assert.doesNotThrow(() => other.release());
  });

  test("L3. a stale lockfile is NOT removed automatically", () => {
    const dir = tmpdir("stale");
    // A lock from a pid that certainly is not running.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, LOCK_FILENAME), JSON.stringify({
      pid: 2_147_483_646, hostname: "some-dead-host",
      acquiredAt: "2000-01-01T00:00:00.000Z", processStartedAt: "2000-01-01T00:00:00.000Z",
    }));
    assert.throws(() => WalLock.acquire(dir), WalLockError,
      "a pid is not proof of liveness: it may be recycled or in another namespace");
    assert.ok(fs.existsSync(path.join(dir, LOCK_FILENAME)), "the lockfile is left for a human");
  });

  test("L4. an unreadable lockfile still fails closed", () => {
    const dir = tmpdir("garbagelock");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, LOCK_FILENAME), "\u0000not json at all");
    assert.throws(() => WalLock.acquire(dir), (e: unknown) =>
      e instanceof WalLockError && typeof e.existing === "string");
  });
});
