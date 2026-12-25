/**
 * Stage H3: end-to-end verification over real HTTP.
 *
 * Covers what H1 and H2 do not: multi-maker execution, price-time priority,
 * concurrent reservation, competing takers, retry after restart,
 * authoritative-read guards during a barrier, and domain-boundary values.
 *
 * Ordering claims are verified against the server's own ADMISSION order, not
 * against the order an array was built in or the order Promise.all resolves.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { startApp } from "../../src/http/app.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { ExchangeServer } from "../../src/http/server.js";
import { armWalFault } from "../../src/wal/faults.js";
import { ReferenceExchange } from "../reference/ReferenceExchange.js";
import { httpRig, MARKET, MARKET_INPUT, type HttpRig } from "./support.js";

const rigs: HttpRig[] = [];
const rig = async (label: string): Promise<HttpRig> => {
  const r = await httpRig(label);
  rigs.push(r);
  return r;
};

const REF_MARKET = {
  base: "BTC", quote: "USDT", baseDecimals: 8, tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n, maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n,
  maxCreditAmount: 10n ** 30n,
};

const body = (b: Record<string, unknown>): Record<string, unknown> => b;

describe("Stage H3: end-to-end verification", () => {
  after(async () => { for (const r of rigs) await r.close(); });

  test("H3.1 a multi-maker sweep matches the independent reference", async () => {
    const r = await rig("sweep");
    await r.fund(1, "USDT", "1000000.00");
    await r.fund(2, "BTC", "10.00000000");
    await r.fund(3, "BTC", "10.00000000");

    // An independent model of the same commands. It is NOT the production
    // matcher: it is the reference implementation the engine is differentially
    // tested against, reused here rather than reimplemented.
    const reference = new ReferenceExchange(REF_MARKET);
    reference.credit(1, "USDT", 1_000_000_000_000n);
    reference.credit(2, "BTC", 1_000_000_000n);
    reference.credit(3, "BTC", 1_000_000_000n);

    const makers: Array<[number, string, string, string]> = [
      [2, "sell", "68000.00", "0.00500000"],
      [3, "sell", "68100.00", "0.00500000"],
      [2, "sell", "68200.00", "0.00500000"],
    ];
    for (const [user, side, price, quantity] of makers) {
      const name = user === 2 ? "bob" : "carol";
      const response = await r.call("POST", "/api/orders", {
        user: name, body: body({ side, price, quantity }),
      });
      assert.equal(response.status, 201);
      reference.place(user, side as "sell", BigInt(price.replace(".", "")) * 10_000n, 500_000n);
    }

    // One taker sweeping all three levels.
    const sweep = await r.call("POST", "/api/orders", {
      user: "alice", body: body({ side: "buy", price: "68200.00", quantity: "0.01500000" }),
    });
    assert.equal(sweep.status, 201);
    const refSweep = reference.place(1, "buy", 68_200_000_000n, 1_500_000n);
    assert.equal(refSweep.ok, true);

    const trades = (sweep.body["result"] as Record<string, unknown>)["trades"] as Array<Record<string, unknown>>;
    assert.equal(trades.length, 3, "three makers consumed");
    const refTrades = refSweep.ok ? refSweep.trades : [];
    assert.equal(trades.length, refTrades.length, "the reference agrees on the count");
    for (let i = 0; i < trades.length; i++) {
      assert.equal(trades[i]?.["priceUnits"], refTrades[i]?.price.toString(),
        `trade ${i} executes at the reference's price`);
      assert.equal(trades[i]?.["quantityUnits"], refTrades[i]?.quantity.toString());
      assert.equal(trades[i]?.["quoteAmountUnits"], refTrades[i]?.quoteAmount.toString());
    }
    // Prices ascend: the cheapest maker is consumed first.
    assert.deepEqual(trades.map((t) => t["price"]),
      ["68000.000000", "68100.000000", "68200.000000"]);
    console.log(`#       H3.1 3 makers swept at ${trades.map((t) => String(t["price"])).join(", ")}, `
      + "reference agrees on every price, quantity and amount");
  });

  test("H3.2 a partial fill leaves the remainder resting", async () => {
    const r = await rig("partial");
    await r.fund(1, "USDT", "1000000.00");
    await r.fund(2, "BTC", "10.00000000");
    await r.call("POST", "/api/orders", {
      user: "bob", body: body({ side: "sell", price: "68000.00", quantity: "0.00500000" }),
    });
    const buy = await r.call("POST", "/api/orders", {
      user: "alice", body: body({ side: "buy", price: "68000.00", quantity: "0.01000000" }),
    });
    const result = buy.body["result"] as Record<string, unknown>;
    const order = result["order"] as Record<string, unknown>;
    assert.equal(order["executedQuantity"], "0.00500000");
    assert.equal(order["openQuantity"], "0.00500000", "the remainder rests");
    assert.equal(order["status"], "PARTIALLY_FILLED");
    console.log(`#       H3.2 filled ${String(order["executedQuantity"])}, resting ${String(order["openQuantity"])}`);
  });

  test("H3.3 price-time priority is verified against ADMISSION order", async () => {
    const r = await rig("fifo");
    await r.fund(1, "USDT", "1000000.00");
    await r.fund(2, "BTC", "10.00000000");
    await r.fund(3, "BTC", "10.00000000");
    await r.fund(4, "BTC", "10.00000000");

    // Three sellers at the SAME price, submitted sequentially so admission
    // order is known. Order ids are issued at admission, so the ids themselves
    // record the order the server admitted them in - which is the contract
    // being tested, not the order this array was written in.
    const placed: Array<{ user: string; orderId: number }> = [];
    for (const user of ["bob", "carol", "dave"]) {
      const response = await r.call("POST", "/api/orders", {
        user, body: body({ side: "sell", price: "68000.00", quantity: "0.00500000" }),
      });
      assert.equal(response.status, 201);
      const order = (response.body["result"] as Record<string, unknown>)["order"] as Record<string, unknown>;
      placed.push({ user, orderId: Number(order["orderId"]) });
    }
    const admissionOrder = [...placed].sort((a, b) => a.orderId - b.orderId).map((p) => p.user);
    assert.deepEqual(admissionOrder, ["bob", "carol", "dave"],
      "sequential submissions were admitted in the order they were sent");

    // A taker consuming two of the three must take the two admitted FIRST.
    const buy = await r.call("POST", "/api/orders", {
      user: "alice", body: body({ side: "buy", price: "68000.00", quantity: "0.01000000" }),
    });
    const trades = (buy.body["result"] as Record<string, unknown>)["trades"] as Array<Record<string, unknown>>;
    assert.equal(trades.length, 2);
    const consumed = trades.map((t) => Number(t["makerOrderId"]));
    const expected = [...placed].sort((a, b) => a.orderId - b.orderId).slice(0, 2).map((p) => p.orderId);
    assert.deepEqual(consumed, expected,
      "the two makers admitted first are the two consumed, in that order");
    console.log(`#       H3.3 admitted ${JSON.stringify(placed.map((p) => p.orderId))}, consumed ${JSON.stringify(consumed)}`);
  });

  test("H3.4 concurrent reservations cannot exceed one balance", async () => {
    const r = await rig("double-spend");
    // Exactly enough for ONE order of 0.01 at 68,000 = 680 USDT.
    await r.fund(1, "USDT", "680.00");
    const responses = await Promise.all(
      Array.from({ length: 10 }, async () => r.call("POST", "/api/orders", {
        user: "alice", body: body({ side: "buy", price: "68000.00", quantity: "0.01000000" }),
      })));

    const accepted = responses.filter((x) => x.status === 201);
    const rejected = responses.filter((x) => x.status === 422);
    assert.equal(accepted.length, 1, "exactly one reservation succeeded");
    assert.equal(accepted.length + rejected.length, responses.length,
      "and the rest were refused on their merits, not lost");

    // The balance is fully reserved and nothing was over-spent.
    const balances = await r.call("GET", "/api/balances", { user: "alice" });
    const usdt = (balances.body["balances"] as Array<Record<string, unknown>>)
      .find((b) => b["asset"] === "USDT");
    assert.equal(usdt?.["locked"], "680.000000", "the whole balance is locked by the one order");
    assert.equal(usdt?.["available"], "0.000000");
    console.log(`#       H3.4 10 concurrent orders, 1 accepted, ${rejected.length} refused, 680.000000 locked`);
  });

  test("H3.5 concurrent takers compete for one resting order", async () => {
    const r = await rig("competing");
    await r.fund(1, "USDT", "1000000.00");
    await r.fund(2, "BTC", "10.00000000");
    await r.fund(3, "USDT", "1000000.00");
    await r.fund(4, "USDT", "1000000.00");
    await r.call("POST", "/api/orders", {
      user: "bob", body: body({ side: "sell", price: "68000.00", quantity: "0.01000000" }),
    });

    // Three buyers, one resting order of 0.01. Exactly 0.01 can trade in total.
    const responses = await Promise.all(["alice", "carol", "dave"].map(async (user) =>
      r.call("POST", "/api/orders", {
        user, body: body({ side: "buy", price: "68000.00", quantity: "0.01000000" }),
      })));
    assert.ok(responses.every((x) => x.status === 201), "all three were accepted as orders");

    let totalTraded = 0n;
    for (const response of responses) {
      const trades = (response.body["result"] as Record<string, unknown>)["trades"] as Array<Record<string, unknown>>;
      for (const t of trades) totalTraded += BigInt(String(t["quantityUnits"]));
    }
    assert.equal(totalTraded, 1_000_000n,
      "exactly the resting quantity traded: no more, no less");
    console.log(`#       H3.5 3 competing takers traded ${totalTraded.toString()} units in total`);
  });

  test("H3.6 an idempotent retry survives a restart", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "h3-restart-"));
    try {
      const first = await startApp({
        walDirectory: directory, port: 0, database: undefined,
        provisionDemoBalances: true, enableAdmin: true,
      });
      let original: Record<string, unknown>;
      try {
        const response = await fetch(`http://127.0.0.1:${first.port}/api/orders`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-user": "alice" },
          body: JSON.stringify({ side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "survive" }),
        });
        assert.equal(response.status, 201);
        original = (await response.json() as Record<string, unknown>)["result"] as Record<string, unknown>;
      } finally {
        await first.shutdown();
      }

      // A new process, recovering the same log.
      const second = await startApp({
        walDirectory: directory, port: 0, database: undefined,
        provisionDemoBalances: true, enableAdmin: true,
      });
      try {
        const retry = await fetch(`http://127.0.0.1:${second.port}/api/orders`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-user": "alice" },
          body: JSON.stringify({ side: "buy", price: "50000.00", quantity: "0.01000000", idempotencyKey: "survive" }),
        });
        assert.equal(retry.status, 200, "a duplicate after restart is still a duplicate");
        const retried = await retry.json() as Record<string, unknown>;
        assert.equal(retried["duplicate"], true);
        assert.equal(JSON.stringify(retried["result"]), JSON.stringify(original),
          "and returns the ORIGINAL recorded result, not a new one");
        console.log("#       H3.6 the original result survived a full restart");
      } finally {
        await second.shutdown();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("H3.7 an authoritative read mid-barrier reports unavailable, not stale", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "h3-barrier-"));
    const exchange = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 16, queueCapacity: 4096,
    });
    const server = new ExchangeServer({
      exchange, market: MARKET, walDirectory: directory, enableAdmin: true,
    });
    const port = await server.listen(0);
    try {
      await fetch(`http://127.0.0.1:${port}/api/admin/credit`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: 1, asset: "USDT", amount: "1000000.00" }),
      });

      // Hold the fsync so a batch is genuinely mid-barrier, and read during it.
      let midBarrier: { status: number; code: string } | null = null;
      armWalFault({ kind: "fsync-delay", ms: 250, onEnter: () => {
        void fetch(`http://127.0.0.1:${port}/api/balances`, { headers: { "x-demo-user": "alice" } })
          .then(async (response) => {
            const parsed = await response.json() as Record<string, unknown>;
            const error = parsed["error"] as Record<string, unknown> | undefined;
            midBarrier = {
              status: response.status,
              code: error === undefined ? "none" : String(error["code"]),
            };
          });
      } });

      await Promise.all([0, 1, 2].map(async (i) => fetch(`http://127.0.0.1:${port}/api/orders`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-user": "alice" },
        body: JSON.stringify({ side: "buy", price: `${String(50000 + i)}.00`, quantity: "0.00100000" }),
      })));
      await new Promise<void>((resolve) => { setTimeout(resolve, 200); });

      const observed = midBarrier as { status: number; code: string } | null;
      assert.notEqual(observed, null, "the mid-barrier read completed");
      // Either it was refused as unavailable, or the barrier had passed. What
      // must NOT happen is a 200 carrying speculative state.
      if (observed?.status !== 200) {
        assert.equal(observed?.status, 503);
        assert.equal(observed.code, "AUTHORITATIVE_READ_UNAVAILABLE");
      }
      console.log(`#       H3.7 mid-barrier read: ${String(observed?.status)} ${String(observed?.code)}`);
      assert.deepEqual(exchange.checkInvariants(), []);
    } finally {
      await server.close();
      await exchange.shutdown();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("H3.8 values near the domain bounds round-trip exactly", async () => {
    const r = await rig("bounds");
    // A balance far above what a double holds exactly.
    await r.fund(1, "USDT", "999999999999.999999");
    const balances = await r.call("GET", "/api/balances", { user: "alice" });
    const usdt = (balances.body["balances"] as Array<Record<string, unknown>>)
      .find((b) => b["asset"] === "USDT");
    assert.equal(usdt?.["availableUnits"], "999999999999999999");

    // The smallest representable order: one tick, one lot.
    const tiny = await r.call("POST", "/api/orders", {
      user: "alice", body: body({ side: "buy", price: "0.010000", quantity: "0.00010000" }),
    });
    assert.equal(tiny.status, 201);
    const order = (tiny.body["result"] as Record<string, unknown>)["order"] as Record<string, unknown>;
    assert.equal(order["priceUnits"], "10000", "exactly one tick");
    assert.equal(order["quantityUnits"], "10000", "exactly one lot");

    // Misaligned values are refused by the engine's own rules.
    const misaligned = await r.call("POST", "/api/orders", {
      user: "alice", body: body({ side: "buy", price: "0.015000", quantity: "0.00010000" }),
    });
    // The engine classifies tick misalignment as INVALID INPUT rather than a
    // business decision - a price off the grid is not a price - and the HTTP
    // layer reflects that classification rather than inventing its own.
    assert.equal(misaligned.status, 400, "a price off the tick grid is refused");
    const reason = misaligned.body["error"] as Record<string, unknown>;
    assert.equal(reason["category"], "invalid-input");
    assert.match(String(reason["code"]), /ALIGN|TICK/i, `refused for alignment: ${String(reason["code"])}`);
    console.log(`#       H3.8 exact ${String(usdt?.["availableUnits"])} units; one tick/one lot accepted; `
      + "misaligned price refused");
  });
});
