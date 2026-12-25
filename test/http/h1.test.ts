/**
 * Stage H1: the HTTP boundary, demo identity, exact validation and trading.
 *
 * Every test here sends real HTTP requests to a real server on a real port.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";

import { httpRig, type AcceptedResult, type HttpRig } from "./support.js";

const rigs: HttpRig[] = [];
const rig = async (label: string): Promise<HttpRig> => {
  const r = await httpRig(label);
  rigs.push(r);
  return r;
};

describe("Stage H1: the HTTP boundary", () => {
  after(async () => { for (const r of rigs) await r.close(); });

  test("H1.1 a resting order and a crossing order execute at the maker's price", async () => {
    const r = await rig("match");
    await r.fund(1, "USDT", "1000000.00");
    await r.fund(2, "BTC", "100.00000000");

    const sell = await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "68250.00", quantity: "0.01000000" },
    });
    assert.equal(sell.status, 201);
    assert.equal(sell.body["outcome"], "accepted");

    // A buyer willing to pay MORE executes at the resting price.
    const buy = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "68300.00", quantity: "0.01000000" },
    });
    assert.equal(buy.status, 201);
    const result = buy.body["result"] as AcceptedResult;
    assert.equal(result.trades?.length, 1);
    const trade = result.trades?.[0] as Record<string, unknown>;
    assert.equal(trade["price"], "68250.000000", "executed at the maker's price, not the taker's");
    assert.equal(trade["quantity"], "0.01000000");
    assert.equal(trade["quoteAmount"], "682.500000");

    // And the refund of the over-reservation is visible in the balance.
    const balances = await r.call("GET", "/api/balances", { user: "alice" });
    const usdt = (balances.body["balances"] as Array<Record<string, unknown>>)
      .find((b) => b["asset"] === "USDT");
    assert.equal(usdt?.["available"], "999317.500000",
      "1,000,000 less 682.50: the price-improvement refund is returned");
    assert.equal(usdt?.["locked"], "0.000000");
    console.log(`#       H1.1 executed at ${String(trade["price"])} for ${String(trade["quoteAmount"])} USDT`);
  });

  test("H1.2 financial values are strings in and strings out", async () => {
    const r = await rig("strings");
    await r.fund(1, "USDT", "1000000.00");

    const placed = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "50000.00", quantity: "0.01000000" },
    });
    assert.equal(placed.status, 201);
    const order = (placed.body["result"] as AcceptedResult).order;
    assert.equal(typeof order?.price, "string", "prices leave as strings");
    assert.equal(typeof order?.quantity, "string");
    assert.equal(order?.price, "50000.000000");
    // Both representations, neither rounded.
    const raw = placed.body["result"] as Record<string, unknown>;
    const o = raw["order"] as Record<string, unknown>;
    assert.equal(o["priceUnits"], "50000000000");
    assert.equal(o["quantityUnits"], "1000000");
    assert.equal(typeof o["orderId"], "number", "identifiers stay numbers");
  });

  test("H1.3 a JSON number is refused for any financial field", async () => {
    const r = await rig("nonumbers");
    await r.fund(1, "USDT", "1000000.00");
    for (const body of [
      { side: "buy", price: 50000, quantity: "0.01" },
      { side: "buy", price: "50000.00", quantity: 0.01 },
    ]) {
      const response = await r.call("POST", "/api/orders", { user: "alice", body });
      assert.equal(response.status, 400);
      const error = response.body["error"] as Record<string, unknown>;
      assert.equal(error["code"], "NUMBER_NOT_ALLOWED",
        "a number has already passed through a double before it arrives");
    }
  });

  test("H1.4 malformed decimals are refused", async () => {
    const r = await rig("malformed");
    await r.fund(1, "USDT", "1000000.00");
    const cases: Array<[string, string]> = [
      ["1e5", "MALFORMED"], ["-1.00", "MALFORMED"], ["1.", "MALFORMED"], [".5", "MALFORMED"],
      ["0x10", "MALFORMED"], [" 1.00", "MALFORMED"], ["1,000.00", "MALFORMED"],
      ["Infinity", "MALFORMED"], ["NaN", "MALFORMED"], ["", "LENGTH"],
      ["1.0000001", "TOO_PRECISE"],
    ];
    for (const [price, expected] of cases) {
      const response = await r.call("POST", "/api/orders", {
        user: "alice", body: { side: "buy", price, quantity: "0.01000000" },
      });
      assert.equal(response.status, 400, `${JSON.stringify(price)} must be refused`);
      const error = response.body["error"] as Record<string, unknown>;
      assert.equal(error["code"], expected, `${JSON.stringify(price)} -> ${expected}`);
    }
    console.log(`#       H1.4 ${cases.length} malformed decimal forms all refused`);
  });

  test("H1.5 values that naive Number conversion rounds wrong survive exactly", async () => {
    const r = await rig("exact");
    // Far above the balance a double can hold exactly: 2^53 units is about
    // 90,071,992 BTC at 8 decimals, and these exceed it.
    await r.fund(1, "USDT", "999999999999.999999");
    const balances = await r.call("GET", "/api/balances", { user: "alice" });
    const usdt = (balances.body["balances"] as Array<Record<string, unknown>>)
      .find((b) => b["asset"] === "USDT");
    assert.equal(usdt?.["available"], "999999999999.999999", "exact to the last unit");
    assert.equal(usdt?.["availableUnits"], "999999999999999999");

    // The unit that a double would lose.
    const naive = BigInt(Math.round(Number("999999999999.999999") * 1e6));
    assert.notEqual(naive.toString(), "999999999999999999",
      "a naive Number conversion of this value is genuinely wrong");
    console.log(`#       H1.5 exact 999999999999999999 vs naive ${naive.toString()}`);
  });

  test("H1.6 identity comes from the header and nowhere else", async () => {
    const r = await rig("identity");
    await r.fund(1, "USDT", "1000000.00");

    const missing = await r.call("POST", "/api/orders", {
      body: { side: "buy", price: "50000.00", quantity: "0.01000000" },
    });
    assert.equal(missing.status, 400);
    assert.equal((missing.body["error"] as Record<string, unknown>)["code"], "MISSING_IDENTITY");

    const unknown = await r.call("POST", "/api/orders", {
      user: "mallory", body: { side: "buy", price: "50000.00", quantity: "0.01000000" },
    });
    assert.equal((unknown.body["error"] as Record<string, unknown>)["code"], "UNKNOWN_IDENTITY");

    // A body that tries to supply its own identity is REFUSED, not ignored:
    // silently dropping it would let a client believe it acted as user 3.
    const spoofed = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "50000.00", quantity: "0.01000000", userId: 3 },
    });
    assert.equal(spoofed.status, 400);
    assert.equal((spoofed.body["error"] as Record<string, unknown>)["code"], "IDENTITY_IN_BODY");

    // The order really was placed as the header's user.
    const placed = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "50000.00", quantity: "0.01000000" },
    });
    const order = (placed.body["result"] as Record<string, unknown>)["order"] as Record<string, unknown>;
    assert.equal(order["userId"], 1);
  });

  test("H1.7 the demo-users endpoint says plainly that identities are unverified", async () => {
    const r = await rig("warning");
    const response = await r.call("GET", "/api/demo-users");
    assert.equal(response.status, 200);
    assert.equal((response.body["users"] as unknown[]).length, 4);
    assert.equal(response.body["identityHeader"], "x-demo-user");
    assert.match(String(response.body["warning"]), /NOT authenticated/,
      "the absence of authentication is stated, not implied");
  });

  test("H1.8 order ownership stays with the engine", async () => {
    const r = await rig("ownership");
    await r.fund(1, "USDT", "1000000.00");
    const placed = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "50000.00", quantity: "0.01000000" },
    });
    const orderId = ((placed.body["result"] as Record<string, unknown>)["order"] as Record<string, unknown>)["orderId"];

    // Bob cannot cancel Alice's order.
    const stolen = await r.call("POST", `/api/orders/${String(orderId)}/cancel`, { user: "bob" });
    assert.equal(stolen.status, 422, "refused on its merits by the engine, not by the HTTP layer");
    assert.equal((stolen.body["error"] as Record<string, unknown>)["category"], "business-rejection");

    const own = await r.call("POST", `/api/orders/${String(orderId)}/cancel`, { user: "alice" });
    assert.equal(own.status, 200);
    console.log(`#       H1.8 foreign cancel ${stolen.status}/${String((stolen.body["error"] as Record<string, unknown>)["code"])}, owner cancel ${own.status}`);
  });

  test("H1.9 an idempotent retry returns the original result", async () => {
    const r = await rig("idempotency");
    await r.fund(1, "USDT", "1000000.00");
    const body = { side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "order-1" };

    const first = await r.call("POST", "/api/orders", { user: "alice", body });
    assert.equal(first.status, 201);
    assert.equal(first.body["duplicate"], false);

    const retry = await r.call("POST", "/api/orders", { user: "alice", body });
    assert.equal(retry.status, 200, "a duplicate is 200, not a second creation");
    assert.equal(retry.body["duplicate"], true);
    assert.equal(JSON.stringify(retry.body["result"]), JSON.stringify(first.body["result"]),
      "the original recorded result is returned unchanged");

    // A different payload under the same key is a conflict, not a new order.
    const conflicting = await r.call("POST", "/api/orders", {
      user: "alice",
      body: { side: "buy", price: "60000.00", quantity: "0.01000000", idempotencyKey: "order-1" },
    });
    assert.equal(conflicting.status, 409);
    assert.equal((conflicting.body["error"] as Record<string, unknown>)["category"], "idempotency-conflict");
    console.log("#       H1.9 retry returned the original result; conflicting payload 409");
  });

  test("H1.10 concurrent duplicates execute once", async () => {
    const r = await rig("concurrent-idem");
    await r.fund(1, "USDT", "1000000.00");
    const body = { side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "once" };
    const responses = await Promise.all(
      Array.from({ length: 12 }, async () => r.call("POST", "/api/orders", { user: "alice", body })));

    const accepted = responses.filter((x) => x.body["outcome"] === "accepted");
    assert.equal(accepted.length, 12, "every caller got the accepted outcome");
    const fresh = responses.filter((x) => x.body["duplicate"] === false);
    assert.equal(fresh.length, 1, "exactly one was not a duplicate");
    const orderIds = new Set(accepted.map((x) =>
      ((x.body["result"] as Record<string, unknown>)["order"] as Record<string, unknown>)["orderId"]));
    assert.equal(orderIds.size, 1, "and they all describe one order");
    console.log(`#       H1.10 12 concurrent duplicates -> 1 order, ${fresh.length} fresh response`);
  });

  test("H1.11 oversized and malformed bodies are refused", async () => {
    const r = await rig("bodies");
    const huge = await r.call("POST", "/api/orders", {
      user: "alice",
      body: JSON.stringify({ side: "buy", price: "1.00", quantity: "0.01", pad: "x".repeat(8_000) }),
    });
    assert.equal(huge.status, 400);
    assert.equal((huge.body["error"] as Record<string, unknown>)["code"], "BODY_TOO_LARGE");

    const broken = await r.call("POST", "/api/orders", { user: "alice", body: "{not json" });
    assert.equal(broken.status, 400);
    assert.equal((broken.body["error"] as Record<string, unknown>)["code"], "MALFORMED_JSON");

    const extra = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "1.00", quantity: "0.01", surprise: 1 },
    });
    assert.equal((extra.body["error"] as Record<string, unknown>)["code"], "UNKNOWN_FIELDS",
      "an unrecognised field is refused rather than ignored");
  });

  test("H1.12 no internal detail reaches the client", async () => {
    const r = await rig("opaque");
    const notFound = await r.call("GET", "/api/nonexistent");
    assert.equal(notFound.status, 400);
    const serialised = JSON.stringify(notFound.body);
    assert.ok(!/ at |\.ts:|\.js:|node_modules/.test(serialised),
      `no stack or path may appear in a response: ${serialised}`);
  });

  test("H1.13 queue saturation is reported as such", async () => {
    const r = await httpRig("saturation", { maxInFlight: 2 });
    rigs.push(r);
    await r.fund(1, "USDT", "100000000.00");
    const responses = await Promise.all(
      Array.from({ length: 40 }, async () =>
        r.call("POST", "/api/orders", {
          user: "alice", body: { side: "buy", price: "50000.00", quantity: "0.00010000" },
        })));
    const saturated = responses.filter((x) => x.status === 503);
    const accepted = responses.filter((x) => x.status === 201);
    assert.ok(saturated.length > 0, "the in-flight bound is enforced");
    assert.ok(accepted.length > 0, "while admitted commands still succeed");
    for (const s of saturated) {
      const error = s.body["error"] as Record<string, unknown>;
      assert.equal(error["category"], "queue-saturated");
      assert.equal(error["retryable"], true, "and is marked retryable, because nothing happened");
    }
    console.log(`#       H1.13 ${accepted.length} accepted, ${saturated.length} refused admission`);
  });
});
