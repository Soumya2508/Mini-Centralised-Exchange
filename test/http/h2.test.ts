/**
 * Stage H2: query endpoints, operational status, startup and shutdown.
 *
 * These run against a real server with a real read model, so the
 * authoritative/projected distinction is exercised rather than described.
 */
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { startApp, type RunningApp } from "../../src/http/app.js";
import { Database } from "../../src/postgres/db.js";
import { migrateReadModel, setReadModelMarket } from "../../src/readmodel/migrate.js";
import { ProjectionWorker } from "../../src/readmodel/worker.js";
import { createMarket } from "../../src/domain/units.js";
import { LOCK_FILENAME } from "../../src/wal/lock.js";
import { postgresAvailable, freshDatabase, type Harness } from "../postgres/support.js";
import { MARKET, MARKET_INPUT } from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping Stage H2: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

interface AppRig {
  readonly app: RunningApp;
  readonly harness: Harness;
  readonly directory: string;
  call(method: string, route: string, options?: {
    body?: unknown; user?: string;
  }): Promise<{ status: number; body: Record<string, unknown> }>;
  project(): Promise<void>;
  close(): Promise<void>;
}

const rigs: AppRig[] = [];

async function appRig(label: string, options: { withDatabase?: boolean } = {}): Promise<AppRig> {
  const harness = await freshDatabase(label, { market: false });
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, createMarket(MARKET_INPUT));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `h2-${label}-`));
  const app = await startApp({
    walDirectory: directory, port: 0,
    database: options.withDatabase === false ? undefined : {
      host: process.env["PGHOST"] ?? "/tmp/pgrun",
      port: Number(process.env["PGPORT"] ?? 5433),
      database: harness.databaseName,
      user: process.env["PGUSER"] ?? "postgres",
    },
    provisionDemoBalances: true, enableAdmin: true, announceBoundaryIntervalMs: 0,
  });

  const call = async (method: string, route: string, opts: {
    body?: unknown; user?: string;
  } = {}): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.user !== undefined) headers["x-demo-user"] = opts.user;
    const response = await fetch(`http://127.0.0.1:${app.port}${route}`, {
      method, headers,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
    return { status: response.status, body };
  };

  const rig: AppRig = {
    app, harness, directory, call,
    async project(): Promise<void> {
      const worker = new ProjectionWorker(harness.db, directory, MARKET, {
        pollMs: 1, stopWhenIdle: true,
      });
      await worker.run();
    },
    async close(): Promise<void> {
      try { await app.shutdown(); } catch { /* already closed */ }
      await harness.drop();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
  rigs.push(rig);
  return rig;
}

describe("Stage H2: queries, status and lifecycle", () => {
  after(async () => { for (const r of rigs) await r.close(); });

  test("H2.1 demo provisioning does not double on restart", pgOpt(), async () => {
    const r = await appRig("provision");
    const first = await r.call("GET", "/api/balances", { user: "alice" });
    const usdt = (first.body["balances"] as Array<Record<string, unknown>>)
      .find((b) => b["asset"] === "USDT");
    assert.equal(usdt?.["available"], "1000000.000000");

    // Restart against the same directory: the fixed idempotency keys mean the
    // credits are returned from the registry, not issued again.
    await r.app.shutdown();
    const again = await startApp({
      walDirectory: r.directory, port: 0,
      database: {
        host: process.env["PGHOST"] ?? "/tmp/pgrun",
        port: Number(process.env["PGPORT"] ?? 5433),
        database: r.harness.databaseName, user: process.env["PGUSER"] ?? "postgres",
      },
      provisionDemoBalances: true, enableAdmin: true, announceBoundaryIntervalMs: 0,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${again.port}/api/balances`, {
        headers: { "x-demo-user": "alice" },
      });
      const body = await response.json() as Record<string, unknown>;
      const after = (body["balances"] as Array<Record<string, unknown>>)
        .find((b) => b["asset"] === "USDT");
      assert.equal(after?.["available"], "1000000.000000",
        "a restart must not credit the demo accounts a second time");
      console.log("#       H2.1 balance unchanged after restart: 1000000.000000");
    } finally {
      await again.shutdown();
    }
  });

  test("H2.2 projected answers carry their sequence and the writer's", pgOpt(), async () => {
    const r = await appRig("asof");
    await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "68250.00", quantity: "0.01000000" },
    });
    const buy = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "68250.00", quantity: "0.01000000" },
    });
    assert.equal(buy.status, 201, "the mutation was acknowledged");

    // Before projecting: the trade happened, but the projection has not seen
    // it. A client must be able to tell that from "it did not happen".
    const before = await r.call("GET", "/api/trades");
    assert.equal(before.status, 200);
    assert.equal(before.body["consistency"], "projected");
    assert.equal((before.body["trades"] as unknown[]).length, 0);
    assert.equal(before.body["caughtUp"], false, "and it says it is not caught up");
    assert.ok(Number(before.body["lagDecisions"]) > 0);
    assert.ok(Number(before.body["writerPublishedDecisionSeq"]) > Number(before.body["asOfDecisionSeq"]));

    await r.project();
    const after = await r.call("GET", "/api/trades");
    assert.equal((after.body["trades"] as unknown[]).length, 1);
    assert.equal(after.body["caughtUp"], true);
    assert.equal(after.body["lagDecisions"], 0);
    console.log(`#       H2.2 before: lag ${String(before.body["lagDecisions"])}, caughtUp false; `
      + `after: lag 0, caughtUp true`);
  });

  test("H2.3 authoritative and projected endpoints label themselves", pgOpt(), async () => {
    const r = await appRig("labels");
    const authoritative = await r.call("GET", "/api/balances", { user: "alice" });
    assert.equal(authoritative.body["consistency"], "authoritative");
    assert.equal(authoritative.body["asOfDecisionSeq"], undefined,
      "an authoritative read has no as-of sequence: it is current by definition");

    for (const route of ["/api/trades", "/api/orderbook", "/api/orders/open", "/api/orders/history"]) {
      const response = await r.call("GET", route, { user: "alice" });
      assert.equal(response.status, 200, route);
      assert.equal(response.body["consistency"], "projected", route);
      assert.equal(typeof response.body["asOfDecisionSeq"], "number", route);
      assert.equal(typeof response.body["caughtUp"], "boolean", route);
    }
    console.log("#       H2.3 4 projected endpoints labelled with as-of data, balances authoritative");
  });

  test("H2.4 the order book reflects resting orders exactly", pgOpt(), async () => {
    const r = await appRig("book");
    await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "69000.00", quantity: "0.02000000" },
    });
    await r.call("POST", "/api/orders", {
      user: "dave", body: { side: "sell", price: "69000.00", quantity: "0.03000000" },
    });
    await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "60000.00", quantity: "0.01000000" },
    });
    await r.project();

    const book = await r.call("GET", "/api/orderbook");
    const asks = book.body["asks"] as Array<Record<string, unknown>>;
    const bids = book.body["bids"] as Array<Record<string, unknown>>;
    assert.equal(asks.length, 1, "one ask level");
    assert.equal(asks[0]?.["price"], "69000.000000");
    assert.equal(asks[0]?.["quantity"], "0.05000000", "aggregated across both sellers");
    assert.equal(asks[0]?.["orders"], 2);
    assert.equal(bids[0]?.["price"], "60000.000000");
    console.log(`#       H2.4 asks ${String(asks[0]?.["quantity"])} across ${String(asks[0]?.["orders"])} orders`);
  });

  test("H2.5 pagination is bounded and complete", pgOpt(), async () => {
    const r = await appRig("paging");
    await r.call("POST", "/api/admin/credit", { body: { userId: 2, asset: "BTC", amount: "100.0" } });
    await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "50000.00", quantity: "1.00000000" },
    });
    for (let i = 0; i < 12; i++) {
      await r.call("POST", "/api/orders", {
        user: "alice", body: { side: "buy", price: "50000.00", quantity: "0.00100000" },
      });
    }
    await r.project();

    const seen: number[] = [];
    let before: number | undefined;
    for (let page = 0; page < 10; page++) {
      const query = `/api/trades?limit=5${before === undefined ? "" : `&before=${String(before)}`}`;
      const response = await r.call("GET", query);
      for (const t of response.body["trades"] as Array<Record<string, unknown>>) {
        seen.push(Number(t["tradeId"]));
      }
      const next = response.body["nextBefore"];
      if (next === null || next === undefined) break;
      before = Number(next);
    }
    assert.equal(seen.length, 12, "every trade is reachable");
    assert.equal(new Set(seen).size, 12, "with no duplicates");

    const bad = await r.call("GET", "/api/trades?limit=abc");
    assert.equal(bad.status, 400, "a malformed limit is refused");
    console.log(`#       H2.5 ${seen.length} trades paged in 5s, malformed limit refused`);
  });

  test("H2.6 operational status is cheap and complete", pgOpt(), async () => {
    const r = await appRig("status");
    await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "68250.00", quantity: "0.01000000" },
    });
    await r.project();

    const status = await r.call("GET", "/api/status");
    assert.equal(status.status, 200);
    const writer = status.body["writer"] as Record<string, unknown>;
    for (const key of ["appendedSeq", "appliedSeq", "durableSeq", "publishedSeq", "queueDepth"]) {
      assert.equal(typeof writer[key], "number", `writer.${key}`);
    }
    const projection = status.body["projection"] as Record<string, unknown>;
    assert.equal(projection["available"], true);
    assert.equal(typeof projection["lagDecisions"], "number");
    // Lag is a difference of sequences, never a row count.
    assert.equal(projection["trades"], undefined, "status must not count historical tables");

    const limitations = status.body["limitations"] as Record<string, unknown>;
    assert.equal(limitations["authenticatedIdentities"], false);
    assert.equal(limitations["realTimeMarketData"], false);
    assert.equal(limitations["perClientRateLimiting"], false);
    console.log(`#       H2.6 status reports lag ${String(projection["lagDecisions"])} with no table counts`);
  });

  test("H2.7 trading continues when the read model is unavailable", pgOpt(), async () => {
    const r = await appRig("dbdown");
    await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "68250.00", quantity: "0.01000000" },
    });

    // Close the read-model pool: projected endpoints must fail, trading must not.
    await (r.app.database as Database).close();

    const projected = await r.call("GET", "/api/trades");
    assert.equal(projected.status, 503);
    assert.equal((projected.body["error"] as Record<string, unknown>)["code"], "PROJECTION_UNAVAILABLE");
    assert.equal((projected.body["error"] as Record<string, unknown>)["retryable"], true);

    const traded = await r.call("POST", "/api/orders", {
      user: "alice", body: { side: "buy", price: "68250.00", quantity: "0.01000000" },
    });
    assert.equal(traded.status, 201, "trading is unaffected by the read model being down");

    const balances = await r.call("GET", "/api/balances", { user: "alice" });
    assert.equal(balances.status, 200, "authoritative reads are unaffected too");

    const status = await r.call("GET", "/api/status");
    assert.equal((status.body["projection"] as Record<string, unknown>)["available"], false,
      "and status reports the projection as unavailable rather than failing");
    console.log("#       H2.7 projected 503, trading 201, status degraded cleanly");
  });

  test("H2.8 without a read model, projected endpoints say so", pgOpt(), async () => {
    const r = await appRig("nodb", { withDatabase: false });
    const response = await r.call("GET", "/api/trades");
    assert.equal(response.status, 503);
    assert.equal((response.body["error"] as Record<string, unknown>)["code"], "NO_READ_MODEL");
    const traded = await r.call("POST", "/api/orders", {
      user: "bob", body: { side: "sell", price: "68250.00", quantity: "0.01000000" },
    });
    assert.equal(traded.status, 201, "while trading works with no database at all");
  });

  test("H2.9 a graceful shutdown drains, publishes and releases", pgOpt(), async () => {
    const r = await appRig("shutdown");
    const inFlight: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i++) {
      inFlight.push(r.call("POST", "/api/orders", {
        user: "alice", body: { side: "buy", price: `${String(50000 + i)}.00`, quantity: "0.00100000" },
      }).catch((error: unknown) => ({ status: 0, error })));
    }
    // Let the requests actually REACH the server before shutting down. A
    // request still in flight on the client has not been admitted, and a
    // connection error for one of those is not evidence about draining.
    await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
    const shutdownPromise = r.app.shutdown();
    const responses = await Promise.all(inFlight);
    await shutdownPromise;

    // Admitted commands were not abandoned: every request the server answered
    // got a real outcome, and none was reported as cancelled.
    const answered = responses.filter((x) => (x as { status: number }).status !== 0);
    const accepted = responses.filter((x) => (x as { status: number }).status === 201);
    assert.ok(answered.length > 0, "the server answered requests that reached it");
    assert.ok(accepted.length > 0, "commands admitted before shutdown completed");
    const refused = responses.filter((x) => (x as { status: number }).status === 503);
    assert.equal(accepted.length + refused.length, answered.length,
      "every answered request was either completed or cleanly refused admission");

    // The WAL lock is released: a new exchange can open the directory.
    const reopened = await startApp({
      walDirectory: r.directory, port: 0, database: undefined,
      provisionDemoBalances: false, enableAdmin: false,
    });
    try {
      assert.deepEqual(reopened.exchange.checkInvariants(), [],
        "and the recovered state is consistent");
      // The final boundary was published, so a projector can reach the end.
      const worker = new ProjectionWorker(r.harness.db, r.directory, MARKET, {
        pollMs: 1, stopWhenIdle: true,
      });
      await worker.run();
      console.log(`#       H2.9 ${accepted.length} admitted commands completed, lock released, `
        + "final boundary published");
    } finally {
      await reopened.shutdown();
    }
  });

  test("H2.10 a stale ownership lock is reported, never removed", pgOpt(), async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "h2-lock-"));
    try {
      const first = await startApp({
        walDirectory: directory, port: 0, database: undefined, provisionDemoBalances: false,
      });
      try {
        // A second app against the same directory must be refused.
        await assert.rejects(
          () => startApp({ walDirectory: directory, port: 0, database: undefined }),
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            assert.match(message, /lock/i, "the failure names the lock");
            assert.match(message, /never removed automatically/,
              "and explains that recovery is deliberate, not automatic");
            return true;
          },
          "two writers must not share one log",
        );
        // The lock file still exists: nothing removed it.
        assert.ok(fs.existsSync(path.join(directory, LOCK_FILENAME)), "the lock was not deleted");
        console.log("#       H2.10 second writer refused, lock file intact");
      } finally {
        await first.shutdown();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
