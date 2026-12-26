/**
 * A PostgreSQL outage that first appears as a DNS failure.
 *
 * Stopping the database container removes its name from Docker's embedded DNS,
 * so a reconnecting projector does not see ECONNREFUSED: it sees getaddrinfo
 * fail with EAI_AGAIN, "temporary failure in name resolution". That code was
 * missing from the worker's list of connection failures, so the worker
 * fail-stopped on its first reconnect instead of using its own bounded retry.
 *
 * The failure is raised by the resolver, underneath the real socket, driver
 * and pool, so it reaches the worker in the shape production delivers it.
 */
import { describe, test, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket, type Market } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { migrateReadModel, setReadModelMarket } from "../../src/readmodel/migrate.js";
import { ProjectionWorker, type WorkerOptions } from "../../src/readmodel/worker.js";
import { ProjectionError, readCursor } from "../../src/readmodel/cursor.js";
import { maintenanceLockHolders } from "../../src/readmodel/maintenance.js";
import { Database } from "../../src/postgres/db.js";
import {
  postgresAvailable, freshDatabase, baseConfig, MARKET_INPUT, type Harness,
} from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) console.log(`#   PostgreSQL unavailable, skipping the DNS outage suite: ${reason}`);
const pgOpt = (): { skip?: string } => (available ? {} : { skip: `PostgreSQL unavailable: ${reason}` });

const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const place = (u: number, s: string, p: string, q: string): { command: unknown } => ({
  command: { kind: "place", userId: u, side: s, price: p, quantity: q },
});
const credit = (u: number, a: string, amt: string): { command: unknown } => ({
  command: { kind: "credit", userId: u, asset: a, amount: amt },
});

/** Reserved by RFC 2606, so it can never resolve by accident. */
const UNRESOLVABLE = "postgres.invalid";

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  }
}

interface Rig {
  readonly harness: Harness;
  /** The projector's own pool; the harness's stays healthy for assertions. */
  readonly own: Database;
  readonly directory: string;
  readonly exchange: DurableExchange;
  /** End the projector's sessions and make the server's name unresolvable. */
  beginOutage(): Promise<void>;
  endOutage(): void;
}

const cleanups: (() => Promise<void> | void)[] = [];

async function projectedDatabase(label: string): Promise<Harness> {
  const harness = await freshDatabase(label, { market: false });
  cleanups.push(() => harness.drop());
  await migrateReadModel(harness.db);
  await setReadModelMarket(harness.db, MARKET);
  return harness;
}

async function rig(label: string): Promise<Rig> {
  const harness = await projectedDatabase(label);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  cleanups.push(() => { fs.rmSync(directory, { recursive: true, force: true }); });
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", queueCapacity: 8192,
  });
  cleanups.push(() => exchange.shutdown());
  exchange.announceBoundaryTo(0);
  await exchange.submitAdmin(credit(1, "USDT", usdt(1_000_000)));
  await exchange.submitAdmin(credit(2, "BTC", btc(1_000)));
  await exchange.submit(place(2, "sell", usdt(100), btc(500)));

  const own = new Database({ ...baseConfig(), database: harness.databaseName, max: 2 });
  cleanups.push(() => own.close());
  // The pool builds every new connection from these options.
  const options = own.pool.options as { host?: string | undefined; application_name?: string };
  options.application_name = "projector-under-test";
  const host = options.host;

  return {
    harness, own, directory, exchange,
    async beginOutage(): Promise<void> {
      const real = dns.lookup as unknown as (...args: unknown[]) => void;
      mock.method(dns, "lookup", (...args: unknown[]): void => {
        if (args[0] !== UNRESOLVABLE) { real(...args); return; }
        const callback = args[args.length - 1] as (error: Error) => void;
        process.nextTick(callback, Object.assign(
          new Error(`getaddrinfo EAI_AGAIN ${UNRESOLVABLE}`),
          { errno: -3001, code: "EAI_AGAIN", syscall: "getaddrinfo", hostname: UNRESOLVABLE },
        ));
      });
      options.host = UNRESOLVABLE;
      // Stopping a server ends its sessions, and the lease goes with them.
      const ended = await harness.db.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'projector-under-test'`);
      assert.ok((ended.rowCount ?? 0) >= 1, "the projector must have had a session to lose");
    },
    endOutage(): void { options.host = host; },
  };
}

/** A running worker whose outcome is recorded rather than left unhandled. */
function launch(r: Rig, options: WorkerOptions = {}): {
  worker: ProjectionWorker; errors: unknown[];
  /** Resolves to the error that ended the worker, or null for a clean stop. */
  finished: Promise<unknown>; ended: () => boolean;
} {
  const errors: unknown[] = [];
  let ended = false;
  const worker = new ProjectionWorker(r.own, r.directory, MARKET, {
    pollMs: 1, maxBackoffMs: 20, ...options,
    onError: (error) => { errors.push(error); },
  });
  const finished = worker.run().then(() => null, (error: unknown) => error)
    .finally(() => { ended = true; });
  return { worker, errors, finished, ended: () => ended };
}

const caughtUp = async (r: Rig): Promise<boolean> =>
  (await readCursor(r.harness.db))?.decisionSeq === r.exchange.publishedBoundary().decisionSeq;

/** Every projected row, and the cursor's position. */
async function contents(db: Database): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [table, order] of [
    ["accounts", "user_id"], ["balances", "user_id, asset"], ["supply", "asset"],
    ["orders", "order_id"], ["trades", "trade_id"],
  ] as const) {
    out[table] = (await db.query(`SELECT * FROM readmodel.${table} ORDER BY ${order}`)).rows;
  }
  out["cursor"] = (await db.query(
    "SELECT decision_seq, wal_offset, history_chain, genesis_digest FROM readmodel.projection_cursor")).rows;
  return out;
}

describe("PostgreSQL outage reported as a DNS failure", () => {
  afterEach(async () => {
    mock.restoreAll();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  test("DNS.1 EAI_AGAIN is retried, resynchronised and caught up exactly", pgOpt(), async () => {
    const r = await rig("dnsretry");
    const run = launch(r);
    await until("the first decisions are projected", () => caughtUp(r));
    const before = await readCursor(r.harness.db);

    await r.beginOutage();
    // Trading does not wait for the database.
    const trades = 25;
    for (let i = 0; i < trades; i++) {
      const outcome = await r.exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
      assert.equal(outcome.status, "accepted", "trading must continue through the outage");
    }
    await until("the worker has retried or given up", () => run.errors.length >= 5 || run.ended());
    assert.equal(run.ended(), false,
      `a DNS failure must be waited out, but the worker stopped after ${run.errors.length} error(s)`);
    // The first failure may be the dying session's own; the rest are lookups.
    assert.ok(run.errors.slice(1).every((error) => codeOf(error) === "EAI_AGAIN"),
      `the retries must be against the DNS failure: ${run.errors.map(String).join("; ")}`);
    assert.equal((await readCursor(r.harness.db))?.decisionSeq, before?.decisionSeq,
      "nothing is projected during the outage");

    r.endOutage();
    await until("the backlog is projected", () => caughtUp(r));
    assert.equal(run.ended(), false, "the SAME worker recovers, without a restart");
    assert.ok(run.worker.stats.ownershipReacquisitions >= 1, "through the resynchronisation path");
    assert.equal((await maintenanceLockHolders(r.harness.db)).shared, 1, "holding its lease again");
    run.worker.stop();
    assert.equal(await run.finished, null, "and it stops cleanly");

    // Nothing missing and nothing applied twice: the result is identical, row
    // for row, to a projection of the same log that never saw an outage.
    const recovered = await contents(r.harness.db);
    assert.equal(recovered["trades"]?.length, trades, "every trade arrived exactly once");
    const reference = await projectedDatabase("dnsreference");
    await new ProjectionWorker(reference.db, r.directory, MARKET, { pollMs: 1, stopWhenIdle: true }).run();
    assert.deepEqual(recovered, await contents(reference.db));
    assert.deepEqual(r.exchange.checkInvariants(), []);
  });

  test("DNS.2 a name that never resolves still exhausts the bounded retry", pgOpt(), async () => {
    const r = await rig("dnsbound");
    const run = launch(r, { maxConsecutiveErrors: 3 });
    await until("the first decisions are projected", () => caughtUp(r));

    await r.beginOutage();
    await r.exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
    assert.equal(codeOf(await run.finished), "EAI_AGAIN", "it gives up and reports the cause");
    assert.equal(run.errors.length, 4, "after exactly the configured bound");
    assert.equal((await maintenanceLockHolders(r.harness.db)).shared, 0, "leaving no lease behind");
  });

  test("DNS.3 a consistency failure found after the outage is still fatal", pgOpt(), async () => {
    const r = await rig("dnsfatal");
    const run = launch(r);
    await until("the first decisions are projected", () => caughtUp(r));

    await r.beginOutage();
    await r.exchange.submit(place(1, "buy", usdt(100), btc(0.01)));
    await until("the worker is retrying", () => run.errors.length >= 3 || run.ended());
    // The database that comes back does not hold the history that went away.
    await r.harness.db.query(
      "UPDATE readmodel.projection_cursor SET history_chain = $1", ["c".repeat(64)]);
    const damaged = await contents(r.harness.db);

    r.endOutage();
    const fatal = await run.finished;
    assert.ok(fatal instanceof ProjectionError, `must fail-stop, got ${String(fatal)}`);
    assert.match(fatal.message, /different history/);
    assert.equal(run.errors.filter((error) => error instanceof ProjectionError).length, 1,
      "reported once, never retried");
    assert.deepEqual(await contents(r.harness.db), damaged, "and nothing was projected over it");
  });
});
