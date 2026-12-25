/**
 * Review 19 regressions.
 *
 * Each of these FAILED before the corresponding correction. They are kept
 * because every one of them was a defect that inspection alone had passed
 * over: the durability mapping in particular read as correct, and only an
 * actual failed fsync over real HTTP showed the branch was unreachable.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";

import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { ExchangeServer } from "../../src/http/server.js";
import { startApp } from "../../src/http/app.js";
import { armWalFault } from "../../src/wal/faults.js";
import { LOCK_FILENAME } from "../../src/wal/lock.js";
import { categoriseOutcome, categoriseSubmission } from "../../src/http/errors.js";
import { assertBoundaryAgreesWithCursor, assertBoundaryFitsLog } from "../../src/readmodel/reader.js";
import { MARKET, MARKET_INPUT } from "./support.js";

const cleanups: Array<() => Promise<void>> = [];

interface Call { status: number; body: Record<string, unknown> }

async function post(
  port: number, route: string, body: unknown, user?: string,
): Promise<Call> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(user === undefined ? {} : { "x-demo-user": user }),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON */ }
  return { status: response.status, body: parsed };
}

describe("Review 19 regressions", () => {
  after(async () => { for (const c of cleanups) await c(); });

  // ── 1.1 uncertain durability ──

  test("1.1 an uncertain outcome is categorised apart from a dead writer", () => {
    assert.equal(categoriseSubmission({
      status: "poisoned", code: "DURABILITY_UNKNOWN", message: "", duplicate: false,
    }), "durability-unknown");
    assert.equal(categoriseSubmission({
      status: "poisoned", code: "ENGINE_POISONED", message: "", duplicate: false,
    }), "poisoned");
    assert.equal(categoriseSubmission({
      status: "poisoned", code: "ENGINE_THREW", message: "", duplicate: false,
    }), "poisoned");
    // The string helper must agree, so the two cannot drift apart.
    assert.equal(categoriseOutcome("poisoned", "DURABILITY_UNKNOWN"), "durability-unknown");
    assert.equal(categoriseOutcome("poisoned", "ENGINE_POISONED"), "poisoned");
    // DURABILITY_UNKNOWN never arrives under "rejected", which is exactly why
    // testing for it there was unreachable.
    assert.equal(categoriseOutcome("rejected", "INSUFFICIENT_FUNDS"), "business-rejection");
  });

  test("1.1 over HTTP, a keyed mutation whose fsync fails reports durability-unknown", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-k-"));
    const exchange = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 8, queueCapacity: 1024,
    });
    const server = new ExchangeServer({
      exchange, market: MARKET, walDirectory: directory, enableAdmin: true,
    });
    const port = await server.listen(0);
    cleanups.push(async () => {
      await server.close();
      try { await exchange.shutdown(); } catch { /* poisoned */ }
      fs.rmSync(directory, { recursive: true, force: true });
    });
    await post(port, "/api/admin/credit", { userId: 1, asset: "USDT", amount: "1000000.00" });

    armWalFault({ kind: "fsync-error" });
    const result = await post(port, "/api/orders", {
      side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "r19-keyed",
    }, "alice");
    const error = result.body["error"] as Record<string, unknown>;

    assert.equal(error["code"], "DURABILITY_UNKNOWN");
    assert.equal(error["category"], "durability-unknown",
      "an admitted decision of unknown durability is not a dead writer");
    assert.equal(error["retryable"], true);
    assert.equal(error["retryWithSameIdempotencyKey"], true,
      "this request supplied a key, so a keyed retry is safe");
    assert.match(String(error["recovery"]), /SAME idempotency key/);
  });

  test("1.1 an UNKEYED uncertain mutation is not told to retry", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-u-"));
    const exchange = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 8, queueCapacity: 1024,
    });
    const server = new ExchangeServer({
      exchange, market: MARKET, walDirectory: directory, enableAdmin: true,
    });
    const port = await server.listen(0);
    cleanups.push(async () => {
      await server.close();
      try { await exchange.shutdown(); } catch { /* poisoned */ }
      fs.rmSync(directory, { recursive: true, force: true });
    });
    await post(port, "/api/admin/credit", { userId: 1, asset: "USDT", amount: "1000000.00" });

    armWalFault({ kind: "fsync-error" });
    // No idempotencyKey.
    const result = await post(port, "/api/orders", {
      side: "buy", price: "50000.00", quantity: "0.01000000",
    }, "alice");
    const error = result.body["error"] as Record<string, unknown>;

    assert.equal(error["category"], "durability-unknown");
    assert.equal(error["retryWithSameIdempotencyKey"], false,
      "without a key there is no safe retry: resubmitting may execute it twice");
    assert.match(String(error["recovery"]), /Read back/);
    assert.doesNotMatch(String(error["recovery"]), /Retry the identical request/);
  });

  test("1.1 a request refused against an ALREADY poisoned writer stays poisoned", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-p-"));
    const exchange = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 8, queueCapacity: 1024,
    });
    const server = new ExchangeServer({
      exchange, market: MARKET, walDirectory: directory, enableAdmin: true,
    });
    const port = await server.listen(0);
    cleanups.push(async () => {
      await server.close();
      try { await exchange.shutdown(); } catch { /* poisoned */ }
      fs.rmSync(directory, { recursive: true, force: true });
    });
    await post(port, "/api/admin/credit", { userId: 1, asset: "USDT", amount: "1000000.00" });

    armWalFault({ kind: "fsync-error" });
    const first = await post(port, "/api/orders", {
      side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "r19-first",
    }, "alice");
    assert.equal(
      (first.body["error"] as Record<string, unknown>)["category"], "durability-unknown",
      "the admitted command's own outcome is uncertain");

    // A LATER request never reached the log at all: the writer was already
    // dead when it arrived. Nothing about it is uncertain.
    const second = await post(port, "/api/orders", {
      side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "r19-second",
    }, "alice");
    const error = second.body["error"] as Record<string, unknown>;
    // Either code is correct here and which one appears depends on how far the
    // writer's fail-stop had progressed when this arrived. What matters is
    // that NEITHER is uncertain: both mean the writer is dead and this
    // request never reached the log.
    assert.ok(
      error["code"] === "ENGINE_POISONED" || error["code"] === "ENGINE_THREW",
      `expected a poisoned-writer code, got ${String(error["code"])}`);
    assert.equal(error["category"], "poisoned",
      "a request refused by a dead writer did not happen, and is not uncertain");
    assert.equal(error["retryable"], false);
    assert.equal(error["retryWithSameIdempotencyKey"], undefined,
      "retry guidance belongs only to uncertain outcomes");
  });

  // ── 1.4 acknowledgement watermark ──

  test("1.4 a mutation acknowledgement carries a conservative refresh watermark", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-ack-"));
    const app = await startApp({
      walDirectory: directory, port: 0, database: undefined,
      provisionDemoBalances: true, enableAdmin: true,
    });
    cleanups.push(async () => {
      try { await app.shutdown(); } catch { /* already closed */ }
      fs.rmSync(directory, { recursive: true, force: true });
    });

    // A rejection first, so the two counters are forced apart.
    const refused = await post(app.port, "/api/orders",
      { side: "buy", price: "500000.00", quantity: "100.00000000" }, "carol");
    assert.equal(refused.status, 422, "unfundable, but still a decision in the log");

    const placed = await post(app.port, "/api/orders",
      { side: "buy", price: "50000.00", quantity: "0.01000000" }, "alice");
    const ack = placed.body["acknowledgement"] as Record<string, unknown>;
    const result = placed.body["result"] as Record<string, unknown>;

    assert.equal(typeof ack["refreshAfterDecisionSeq"], "number");
    assert.equal(ack["refreshTargetIs"], "writer-published-watermark-at-acknowledgement");
    // The point of the field: it is NOT transactionSeq. Rejections advance the
    // decision sequence without allocating a transaction identifier.
    assert.notEqual(ack["refreshAfterDecisionSeq"], result["transactionSeq"],
      "the financial counter and the decision watermark are different counters");
    assert.ok(
      Number(ack["refreshAfterDecisionSeq"]) > Number(result["transactionSeq"]),
      "the watermark is at or beyond this command's own decision");
  });

  // ── 1.5 lifecycle ──

  test("1.5 a startup failure releases WAL ownership", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-leak-"));
    const blocker = net.createServer();
    await new Promise<void>((resolve) => { blocker.listen(0, "127.0.0.1", resolve); });
    const address = blocker.address();
    const port = address !== null && typeof address !== "string" ? address.port : 0;
    try {
      await assert.rejects(() => startApp({
        walDirectory: directory, port, database: undefined,
        provisionDemoBalances: false, enableAdmin: false,
      }), "an occupied port must fail startup");

      assert.equal(fs.existsSync(path.join(directory, LOCK_FILENAME)), false,
        "ownership must not be retained by a process that never started");

      // The real consequence: a corrected retry must now succeed.
      const app = await startApp({
        walDirectory: directory, port: 0, database: undefined, provisionDemoBalances: false,
      });
      assert.ok(app.port > 0, "the corrected retry opened the same directory");
      await app.shutdown();
    } finally {
      await new Promise<void>((resolve) => { blocker.close(() => { resolve(); }); });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("1.5 concurrent shutdown callers all await one completion", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-sd-"));
    const app = await startApp({
      walDirectory: directory, port: 0, database: undefined, provisionDemoBalances: false,
    });
    try {
      const results = await Promise.allSettled([
        app.shutdown(), app.shutdown(), app.shutdown(),
      ]);
      for (const r of results) {
        assert.equal(r.status, "fulfilled", "no caller sees a second teardown's error");
      }
      assert.equal(fs.existsSync(path.join(directory, LOCK_FILENAME)), false,
        "and the lock is released exactly once");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  // ── 1.3 boundary coherence in both dimensions ──

  test("1.3 a boundary must be coherent in both dimensions", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r19-b-"));
    const app = await startApp({
      walDirectory: directory, port: 0, database: undefined,
      provisionDemoBalances: true, enableAdmin: true,
    });
    try {
      await post(app.port, "/api/orders",
        { side: "buy", price: "50000.00", quantity: "0.01000000" }, "alice");
      const real = app.exchange.publishedBoundary();

      // Decisions claimed at offset zero, where the log is empty.
      assert.throws(() => { assertBoundaryFitsLog(directory, { decisionSeq: 5, walOffset: 0 }); },
        /decisions at offset 0/);
      // The converse is LEGITIMATE and must be accepted: a log holding only
      // its genesis record has bytes but no decisions. Asserting the stronger
      // "each is zero only if the other is" rejected every freshly opened
      // exchange, which the G1 suite caught at once.
      assertBoundaryFitsLog(directory, { decisionSeq: 0, walOffset: real.walOffset });

      // More decisions than the bytes could physically hold.
      assert.throws(
        () => { assertBoundaryFitsLog(directory, { decisionSeq: 1_000_000, walOffset: real.walOffset }); },
        /dimensions disagree/);

      // A real boundary passes.
      assertBoundaryFitsLog(directory, real);

      // The same offset announced with a different sequence: each passes the
      // bounds alone, and one of them must be wrong.
      assertBoundaryAgreesWithCursor(real, null);
      assert.throws(() => {
        assertBoundaryAgreesWithCursor(
          { decisionSeq: real.decisionSeq + 3, walOffset: real.walOffset },
          { decisionSeq: real.decisionSeq, walOffset: real.walOffset });
      }, /cannot be two different decisions/);
    } finally {
      await app.shutdown();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
