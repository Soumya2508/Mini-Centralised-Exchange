import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";

import { DatabaseFault, BusinessRejection, UnknownCommitOutcome } from "../../src/postgres/db.js";
import { migrate, initialiseMarket, loadMarket } from "../../src/postgres/migrate.js";
import {
  toBigInt, fromBigInt, toIdentifier, fromIdentifier, NumericConversionError, MAX_SAFE,
} from "../../src/postgres/numeric.js";
import { postgresAvailable, freshDatabase, MARKET_INPUT, type Harness } from "./support.js";

// Resolved at MODULE LOAD, with top-level await, not in a before hook.
//
// node:test evaluates every describe callback - and therefore every skip
// condition - during collection, before any hook runs. A flag set in `before`
// is still false at that point, so the whole suite silently skipped while
// reporting success. This is the kind of green that means nothing.
const { available, reason: skipReason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping the B1 suite: ${skipReason}`);

const pg = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${skipReason}` });

// ═══ Numeric conversion (no database needed) ════════════════════

describe("B1: numeric conversion contract", () => {
  test("N1. financial values round-trip exactly, including above 2^53", () => {
    for (const v of [
      0n, 1n, 10n ** 6n, 10n ** 8n,
      BigInt(MAX_SAFE), BigInt(MAX_SAFE) + 1n,
      10n ** 18n, 10n ** 28n, 10n ** 30n,
      10n ** 36n,                                    // worst settlement intermediate
    ]) {
      const s = fromBigInt(v, "v");
      assert.equal(s, v.toString());
      assert.equal(toBigInt(s, "v"), v, `round trip failed for ${v}`);
    }
  });

  test("N2. NaN, fractions and exponents are refused, not rounded", () => {
    for (const bad of ["NaN", "1.7", "0.4", "1e18", "1E18", "+1", " 1", "1 ", "", "0x10", "Infinity", "-0"]) {
      assert.throws(() => toBigInt(bad, "v"), NumericConversionError, `should refuse ${JSON.stringify(bad)}`);
    }
    // A number from the driver means the type parsers were not installed.
    assert.throws(() => toBigInt(1, "v"), /installExactTypeParsers/);
    assert.throws(() => toBigInt(null, "v"), NumericConversionError);
  });

  test("N3. identifiers above MAX_SAFE_INTEGER are refused, never rounded", () => {
    assert.equal(toIdentifier("1", "id"), 1);
    assert.equal(toIdentifier(String(MAX_SAFE), "id"), MAX_SAFE);
    assert.throws(() => toIdentifier(String(BigInt(MAX_SAFE) + 1n), "id"), /MAX_SAFE_INTEGER/);
    assert.throws(() => toIdentifier("0", "id"), /not positive/);
    assert.throws(() => toIdentifier("-5", "id"), /not positive/);
    assert.throws(() => fromIdentifier(1.5, "id"), NumericConversionError);
    assert.throws(() => fromIdentifier(0, "id"), NumericConversionError);
    // The rounding this prevents, demonstrated.
    assert.equal(Number(BigInt(MAX_SAFE) + 2n), MAX_SAFE + 1, "JS rounds silently past MAX_SAFE_INTEGER");
  });

  test("N4. a bigint is never produced from a float path", () => {
    assert.throws(() => fromBigInt(1 as unknown as bigint, "v"), NumericConversionError);
  });
});

// ═══ Schema, market, constraints ════════════════════════════════

describe("B1: schema and market", () => {
  let h: Harness;
  after(async () => { if (h !== undefined) await h.drop(); });

  test("S1. migration runs from a clean database and is idempotent", pg(), async () => {
    h = await freshDatabase("migrate", { migrate: false, market: false });
    await migrate(h.db);
    await migrate(h.db);          // twice: IF NOT EXISTS everywhere
    const tables = await h.db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
    assert.deepEqual(tables.rows.map((r) => r.table_name),
      ["account", "asset_supply", "balance", "counters", "market", "order_", "trade", "transaction_log"]);
    const indexes = await h.db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'order_%' ORDER BY indexname`);
    assert.deepEqual(indexes.rows.map((r) => r.indexname),
      ["order__pkey", "order_live_by_user", "order_resting_ask", "order_resting_bid"]);
  });

  test("S2. market initialisation validates through createMarket and is idempotent", pg(), async () => {
    const m = await initialiseMarket(h.db, MARKET_INPUT);
    assert.equal(m.base, "BTC");
    assert.equal(m.maxNotional, 10n ** 28n);
    await initialiseMarket(h.db, MARKET_INPUT);        // verify, do not overwrite
    const loaded = await loadMarket(h.db);
    assert.equal(loaded.tickSize, 10_000n);
    assert.equal(loaded.lotSize, 10_000n);
    assert.equal(loaded.maxNotional, m.maxNotional);
    const supply = await h.db.query<{ asset: string; credited: string }>("SELECT asset, credited FROM asset_supply ORDER BY asset");
    assert.deepEqual(supply.rows, [{ asset: "BTC", credited: "0" }, { asset: "USDT", credited: "0" }]);
  });

  test("S3. re-initialising with a different market is refused, not silently repointed", pg(), async () => {
    await assert.rejects(
      () => initialiseMarket(h.db, { ...MARKET_INPUT, quote: "EUR" }),
      (e: Error) => e instanceof DatabaseFault && /different market/.test(e.message),
    );
    // And the original survives.
    assert.equal((await loadMarket(h.db)).quote, "USDT");
  });

  test("S4. an invalid market configuration is refused by createMarket, before any SQL", pg(), async () => {
    // tickSize * lotSize must divide 10^baseDecimals exactly.
    await assert.rejects(() => initialiseMarket(h.db, { ...MARKET_INPUT, tickSize: 3n }));
    await assert.rejects(() => initialiseMarket(h.db, { ...MARKET_INPUT, base: "BTC", quote: "BTC" }));
    await assert.rejects(() => initialiseMarket(h.db, null));
  });
});

// ═══ Financial constraints ══════════════════════════════════════

describe("B1: financial constraints are a real second boundary", () => {
  let h: Harness;
  before(async () => { if (available) h = await freshDatabase("constraints"); });
  after(async () => { if (h !== undefined) await h.drop(); });

  const seedAccount = async (): Promise<void> => {
    await h.db.query("INSERT INTO account (user_id) VALUES (1) ON CONFLICT DO NOTHING");
    await h.db.query("INSERT INTO transaction_log (transaction_seq, kind, user_id) VALUES (1, 'place', 1) ON CONFLICT DO NOTHING");
  };

  test("C1. NaN is rejected — and a positive check alone would NOT have done it", pg(), async () => {
    // The warning, demonstrated against the live server.
    const probe = await h.db.query<{ gt: boolean; le: boolean }>(
      `SELECT ('NaN'::numeric > 0) AS gt, ('NaN'::numeric <= 1e30) AS le`);
    assert.equal(probe.rows[0]?.gt, true, "NaN > 0 is TRUE in PostgreSQL");
    assert.equal(probe.rows[0]?.le, false, "the upper bound is what excludes NaN");

    await seedAccount();
    await assert.rejects(
      () => h.db.query(
        `INSERT INTO order_ (order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status, created_seq)
         VALUES (1, 1, 'buy', 'NaN', 100000, 100000, 0, 0, 'OPEN', 1)`),
      (e: Error) => e instanceof DatabaseFault && /price_check|violates check/.test(e.message),
    );
  });

  test("C2. fractional input is ROUNDED by NUMERIC(38,0), which the database cannot catch", pg(), async () => {
    const r = await h.db.query<{ a: string; b: string }>(`SELECT (1.7::numeric(38,0))::text AS a, (0.4::numeric(38,0))::text AS b`);
    assert.equal(r.rows[0]?.a, "2", "1.7 becomes 2 silently");
    assert.equal(r.rows[0]?.b, "0", "0.4 becomes 0 silently");
    // Which is exactly why the application boundary validates canonical
    // integer strings; the conversion helpers refuse "1.7" outright.
    assert.throws(() => toBigInt("1.7", "price"), NumericConversionError);
  });

  test("C3. the quantity identity and status agreement are enforced", pg(), async () => {
    await seedAccount();
    const insert = (cols: string): Promise<unknown> => h.db.query(
      `INSERT INTO order_ (order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status, created_seq) VALUES ${cols}`);
    // original != executed + cancelled + open
    await assert.rejects(() => insert(`(10, 1, 'buy', 1000000, 100000, 50000, 0, 0, 'OPEN', 1)`), /quantity_identity|status_agrees/);
    // OPEN with an execution
    await assert.rejects(() => insert(`(11, 1, 'buy', 1000000, 100000, 50000, 50000, 0, 'OPEN', 1)`), /status_agrees/);
    // FILLED with quantity still open
    await assert.rejects(() => insert(`(12, 1, 'buy', 1000000, 100000, 50000, 50000, 0, 'FILLED', 1)`), /status_agrees/);
    // CANCELLED with nothing cancelled
    await assert.rejects(() => insert(`(13, 1, 'buy', 1000000, 100000, 0, 100000, 0, 'CANCELLED', 1)`), /status_agrees/);
    // A valid PARTIALLY_FILLED row is accepted.
    await insert(`(14, 1, 'buy', 1000000, 100000, 50000, 50000, 0, 'PARTIALLY_FILLED', 1)`);
    assert.equal((await h.db.query("SELECT 1 FROM order_ WHERE order_id = 14")).rowCount, 1);
  });

  test("C4. balances cannot go negative or exceed the combined limit", pg(), async () => {
    await seedAccount();
    await assert.rejects(() => h.db.query(
      `INSERT INTO balance (user_id, asset, available, locked) VALUES (1, 'USDT', -1, 0)`), /available_check|violates check/);
    await assert.rejects(() => h.db.query(
      `INSERT INTO balance (user_id, asset, available, locked) VALUES (1, 'USDT', 0, -1)`), /locked_check|violates check/);
    await assert.rejects(() => h.db.query(
      `INSERT INTO balance (user_id, asset, available, locked) VALUES (1, 'USDT', 1e30, 1)`), /combined_limit|violates check/);
    // An unknown asset has no supply row to reference.
    await assert.rejects(() => h.db.query(
      `INSERT INTO balance (user_id, asset, available, locked) VALUES (1, 'DOGE', 1, 0)`), /foreign key|asset_fkey/);
    // An unknown account likewise.
    await assert.rejects(() => h.db.query(
      `INSERT INTO balance (user_id, asset, available, locked) VALUES (99, 'USDT', 1, 0)`), /foreign key|user_id_fkey/);
  });

  test("C5. identifiers outside the safe range are rejected by the database too", pg(), async () => {
    await assert.rejects(() => h.db.query(`INSERT INTO account (user_id) VALUES (0)`), /user_id_check|violates check/);
    await assert.rejects(() => h.db.query(`INSERT INTO account (user_id) VALUES (9007199254740992)`), /user_id_check|violates check/);
    await h.db.query(`INSERT INTO account (user_id) VALUES (9007199254740991) ON CONFLICT DO NOTHING`);
    assert.equal((await h.db.query("SELECT 1 FROM account WHERE user_id = 9007199254740991")).rowCount, 1);
  });

  test("C6. cross-row guarantees are NOT claimed as CHECK constraints", pg(), async () => {
    // Deliberately inconsistent: a balance with nothing locked beside a live
    // sell order that should have reserved base. No CHECK can see this,
    // because it spans two tables - which is why the diagnostic scan exists.
    await seedAccount();
    await h.db.query(`INSERT INTO balance (user_id, asset, available, locked) VALUES (1, 'BTC', 100000000, 0) ON CONFLICT (user_id, asset) DO UPDATE SET available = 100000000, locked = 0`);
    await h.db.query(
      `INSERT INTO order_ (order_id, user_id, side, price, original_qty, open_qty, executed_qty, cancelled_qty, status, created_seq)
       VALUES (20, 1, 'sell', 1000000, 100000, 100000, 0, 0, 'OPEN', 1)`);
    const locked = await h.db.query<{ locked: string }>(`SELECT locked FROM balance WHERE user_id = 1 AND asset = 'BTC'`);
    assert.equal(locked.rows[0]?.locked, "0",
      "the database happily holds a live sell with no reservation; only transaction logic and the invariant scan prevent it");
  });
});

// ═══ Counters and transaction handling ══════════════════════════

describe("B1: transactional counters and connection handling", () => {
  let h: Harness;
  before(async () => { if (available) h = await freshDatabase("counters"); });
  after(async () => { if (h !== undefined) await h.drop(); });

  const counters = async (): Promise<{ seq: number; order: number; trade: number }> => {
    const r = await h.db.query<{ a: string; b: string; c: string }>(
      "SELECT next_transaction_seq AS a, next_order_id AS b, next_trade_id AS c FROM counters WHERE only_row");
    const row = r.rows[0] as NonNullable<(typeof r.rows)[0]>;
    return { seq: toIdentifier(row.a, "seq"), order: toIdentifier(row.b, "order"), trade: toIdentifier(row.c, "trade") };
  };

  test("T1. allocation inside a committed transaction advances the counters", pg(), async () => {
    assert.deepEqual(await counters(), { seq: 1, order: 1, trade: 1 });
    const allocated = await h.db.transaction(async (client) => {
      const r = await client.query<{ s: string; o: string; t: string }>(
        `UPDATE counters SET next_transaction_seq = next_transaction_seq + 1,
                             next_order_id = next_order_id + 1,
                             next_trade_id = next_trade_id + 2
         WHERE only_row
         RETURNING next_transaction_seq - 1 AS s, next_order_id - 1 AS o, next_trade_id - 2 AS t`);
      const row = r.rows[0] as NonNullable<(typeof r.rows)[0]>;
      return { s: toIdentifier(row.s, "s"), o: toIdentifier(row.o, "o"), t: toIdentifier(row.t, "t") };
    });
    assert.deepEqual(allocated, { s: 1, o: 1, t: 1 });
    assert.deepEqual(await counters(), { seq: 2, order: 2, trade: 3 });
  });

  test("T2. a rolled-back transaction consumes no identifier", pg(), async () => {
    const before = await counters();
    await assert.rejects(() => h.db.transaction(async (client) => {
      await client.query(`UPDATE counters SET next_order_id = next_order_id + 1 WHERE only_row`);
      throw new BusinessRejection("INSUFFICIENT_BALANCE", "not enough");
    }), BusinessRejection);
    assert.deepEqual(await counters(), before, "the allocation must have unwound");

    // The contrast that makes this design necessary: a SEQUENCE would not.
    await h.db.query(`CREATE SEQUENCE IF NOT EXISTS gap_demo`);
    const first = (await h.db.query<{ n: string }>(`SELECT nextval('gap_demo') AS n`)).rows[0]?.n;
    await assert.rejects(() => h.db.transaction(async (client) => {
      await client.query(`SELECT nextval('gap_demo')`);
      throw new BusinessRejection("X", "rolled back");
    }), BusinessRejection);
    const third = (await h.db.query<{ n: string }>(`SELECT nextval('gap_demo') AS n`)).rows[0]?.n;
    assert.equal(first, "1");
    assert.equal(third, "3", "a sequence keeps the value a rolled-back transaction drew");
  });

  test("T3. counter exhaustion is rejected by the constraint, not overflowed", pg(), async () => {
    await h.db.query(`UPDATE counters SET next_order_id = 9007199254740991 WHERE only_row`);
    await assert.rejects(
      () => h.db.query(`UPDATE counters SET next_order_id = next_order_id + 1 WHERE only_row`),
      (e: Error) => e instanceof DatabaseFault && /next_order_id_check|violates check/.test(e.message),
    );
    assert.equal((await counters()).order, MAX_SAFE);
    await h.db.query(`UPDATE counters SET next_order_id = 2 WHERE only_row`);
  });

  test("T4. a business rejection and a database fault are different outcomes", pg(), async () => {
    await assert.rejects(() => h.db.transaction(async () => {
      throw new BusinessRejection("UNKNOWN_ORDER", "no such order");
    }), (e: Error) => e instanceof BusinessRejection && !(e instanceof DatabaseFault));

    // A constraint violation is an implementation bug, never a rejection.
    await assert.rejects(() => h.db.transaction(async (client) => {
      await client.query(`INSERT INTO account (user_id) VALUES (0)`);
    }), (e: Error) => e instanceof DatabaseFault && e.sqlState === "23514");
  });

  test("T5. connections are released on every path, including failures", pg(), async () => {
    const before = h.db.totalCount;
    for (let i = 0; i < 25; i++) {
      if (i % 3 === 0) {
        await assert.rejects(() => h.db.transaction(async () => { throw new BusinessRejection("X", "reject"); }));
      } else if (i % 3 === 1) {
        await assert.rejects(() => h.db.transaction(async (c) => { await c.query("SELECT 1/0"); }));
      } else {
        await h.db.transaction(async (c) => { await c.query("SELECT 1"); });
      }
    }
    assert.equal(h.db.waitingCount, 0, "nothing should be queued for a connection");
    assert.ok(h.db.totalCount <= Math.max(before, 1) + 2,
      `pool grew from ${before} to ${h.db.totalCount}; connections are leaking`);
    // The pool is still usable.
    await h.db.transaction(async (c) => { await c.query("SELECT 1"); });
  });

  test("T6. an interrupted COMMIT yields an unknown outcome, never a silent retry", pg(), async () => {
    // Simulated by killing the backend mid-transaction, just before COMMIT.
    await assert.rejects(() => h.db.transaction(async (client) => {
      const pid = (await client.query<{ pid: string }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      await h.db.query(`SELECT pg_terminate_backend($1)`, [pid]);
      // The next statement in the body still succeeds or fails harmlessly;
      // the COMMIT is what breaks, which is the case being tested.
      try { await client.query("SELECT 1"); } catch { /* expected */ }
    }), (e: Error) => e instanceof UnknownCommitOutcome || e instanceof DatabaseFault);
    // The pool recovers.
    await h.db.transaction(async (c) => { await c.query("SELECT 1"); });
  });

  test("T7. reinitialising an existing database loses nothing", pg(), async () => {
    await h.db.query("INSERT INTO account (user_id) VALUES (7) ON CONFLICT DO NOTHING");
    await h.db.query("UPDATE asset_supply SET credited = 500 WHERE asset = 'USDT'");
    await migrate(h.db);
    await initialiseMarket(h.db, MARKET_INPUT);
    assert.equal((await h.db.query("SELECT 1 FROM account WHERE user_id = 7")).rowCount, 1);
    const s = await h.db.query<{ credited: string }>("SELECT credited FROM asset_supply WHERE asset = 'USDT'");
    assert.equal(s.rows[0]?.credited, "500", "existing data must survive re-migration");
  });
});
