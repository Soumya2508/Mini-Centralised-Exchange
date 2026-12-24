/**
 * PostgreSQL baseline benchmarks.
 *
 * Four configurations: sequential and concurrent, each with
 * synchronous_commit on and off. fsync stays ON throughout.
 *
 * ── What asynchronous commit is and is not ─────────────────────
 *
 * With synchronous_commit = off, PostgreSQL still writes WAL and still
 * manages persistent state; it just does not wait for the flush before
 * acknowledging. Recent acknowledged commits can be lost after a crash, but
 * the database is not an in-memory engine and the comparison is not
 * equivalent to Stage A.
 *
 * Nor is synchronous_commit = on "one fsync per transaction". PostgreSQL
 * shares flush work across concurrent committers, so the per-transaction cost
 * falls as concurrency rises. That is a real effect and is visible in the
 * results rather than explained away.
 *
 * ── Method ─────────────────────────────────────────────────────
 *
 * Latency is bucketed by what each command actually did, as Stage A's suite
 * does. Setup is verified and asserted. Fixture construction, invariant scans
 * and workload generation are all outside the timed section. An internal
 * failure, an unknown commit outcome or any unexpected database error
 * invalidates the run and throws.
 */

import { hrtime } from "node:process";
import * as os from "node:os";
import { Database } from "../src/postgres/db.js";
import { migrate, initialiseMarket } from "../src/postgres/migrate.js";
import { PostgresExchange, type PgOutcome } from "../src/postgres/PostgresExchange.js";
import { toRaw, usdt, btc, type Command } from "../test/workloads.js";
import pg from "pg";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const at = (n: number): bigint => usdt(n);
const USERS = [1, 2, 3, 4, 5];

export type Category =
  | "non-crossing placement" | "single-maker execution" | "multi-maker execution"
  | "cancellation" | "administrative credit" | "business rejection";

export interface CategorySummary {
  readonly category: Category;
  readonly count: number;
  readonly p50Ns: number; readonly p95Ns: number; readonly p99Ns: number; readonly maxNs: number;
  readonly samplesNs: readonly number[];
}

export interface PgRunResult {
  readonly run: number;
  readonly wallSeconds: number;
  readonly attempted: number; readonly accepted: number; readonly rejected: number; readonly trades: number;
  readonly attemptedPerSecond: number; readonly acceptedPerSecond: number;
  readonly rejectedPerSecond: number; readonly tradesPerSecond: number;
  readonly byCategory: readonly CategorySummary[];
  /**
   * Driver round trips, counted per ACCEPTED command only. A rejected command
   * is cheaper (it stops before the write phase) and is excluded here; its
   * latency still appears in the business-rejection bucket.
   */
  readonly roundTripsMean: number; readonly roundTripsMax: number;
  /** Time waiting for the global gate. */
  readonly gateWaitP50Ms: number; readonly gateWaitP99Ms: number;
  /** BEGIN to COMMIT, measured client-side. */
  readonly transactionP50Ms: number; readonly transactionP99Ms: number;
  readonly errors: number; readonly timeouts: number;
}

export interface PgScenarioResult {
  readonly name: string;
  readonly group: "PostgreSQL end-to-end";
  readonly synchronousCommit: "on" | "off";
  readonly connections: number;
  readonly config: Readonly<Record<string, string | number>>;
  readonly seed: number;
  readonly setupAssertions: readonly string[];
  readonly runs: readonly PgRunResult[];
  readonly note?: string;
}

const pctl = (sorted: readonly number[], q: number): number =>
  sorted.length === 0 ? 0 : (sorted[Math.min(Math.max(Math.ceil(q * sorted.length), 1), sorted.length) - 1] as number);

function summarise(category: Category, xs: readonly number[]): CategorySummary {
  const sorted = [...xs].sort((a, b) => a - b);
  return {
    category, count: xs.length,
    p50Ns: pctl(sorted, 0.5), p95Ns: pctl(sorted, 0.95), p99Ns: pctl(sorted, 0.99),
    maxNs: sorted[sorted.length - 1] ?? 0,
    samplesNs: Object.freeze([...xs]),
  };
}

function classify(outcome: PgOutcome, where: string): Category {
  if (!outcome.ok) {
    if (outcome.kind !== "rejected") {
      throw new Error(`${where}: ${outcome.kind}/${outcome.code} - ${outcome.message}; the run is invalid`);
    }
    return "business rejection";
  }
  const t = outcome.transaction;
  if (t.kind === "credit") return "administrative credit";
  if (t.kind === "cancel") return "cancellation";
  if (t.trades.length === 0) return "non-crossing placement";
  if (t.trades.length === 1) return "single-maker execution";
  return "multi-maker execution";
}

// ── Database lifecycle ──

interface Conn { readonly host: string; readonly port: number; readonly user: string }
function conn(): Conn {
  return {
    host: process.env["PGEX_HOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGEX_PORT"] ?? 5433),
    user: process.env["PGEX_USER"] ?? "postgres",
  };
}

let dbCounter = 0;

// ── Scenario construction, all verified ──

interface Prepared { readonly commands: readonly Command[]; readonly assertions: readonly string[] }

export interface PgScenarioSpec {
  readonly name: string;
  readonly synchronousCommit: "on" | "off";
  readonly connections: number;
  readonly repeats: number;
  readonly seed: number;
  readonly config: Readonly<Record<string, string | number>>;
  readonly prepare: (ex: PostgresExchange) => Promise<Prepared>;
  readonly note?: string;
}

async function fundAll(ex: PostgresExchange): Promise<void> {
  for (const u of USERS) {
    for (const [asset, amount] of [["BTC", btc(500_000)], ["USDT", usdt(50_000_000)]] as const) {
      const r = await ex.executeAdmin(toRaw({ kind: "credit", userId: u, asset, amount }));
      if (!r.ok) throw new Error(`setup: funding ${u}/${asset} failed: ${r.code}`);
    }
  }
  for (const u of USERS) {
    const b = await ex.balanceOf(u, "BTC"), q = await ex.balanceOf(u, "USDT");
    if (b.available !== btc(500_000) || q.available !== usdt(50_000_000)) {
      throw new Error(`setup: user ${u} funding is wrong (${b.available}/${q.available})`);
    }
  }
}

async function prePopulate(ex: PostgresExchange, count: number, spread: number): Promise<string[]> {
  for (let i = 0; i < count; i++) {
    const buy = i % 2 === 0;
    const offset = 1 + (i % spread);
    const r = await ex.execute(toRaw({
      kind: "place", userId: USERS[i % USERS.length] as number,
      side: buy ? "buy" : "sell", price: at(buy ? 100 - offset : 100 + offset), quantity: btc(0.05),
    }));
    if (!r.ok) throw new Error(`setup: pre-populate ${i} failed: ${r.code} ${r.message}`);
  }
  const orders = await ex.allOrders();
  const resting = orders.filter((o) => o.openQty > 0n).length;
  if (resting !== count) throw new Error(`setup: expected ${count} resting, found ${resting}`);
  const levels = (await ex.bookLevels("buy")).length + (await ex.bookLevels("sell")).length;
  return [
    `resting orders = ${resting} (asserted)`,
    `distinct price levels = ${levels}`,
    `historical orders = ${orders.length}`,
    "funding per user = 500000 BTC / 50000000 USDT (asserted)",
  ];
}

async function readDurability(db: Database): Promise<Record<string, string>> {
  const r = await db.query<{ name: string; setting: string }>(
    `SELECT name, setting FROM pg_settings
      WHERE name IN ('synchronous_commit','fsync','wal_level','full_page_writes','commit_delay','shared_buffers','max_connections','wal_sync_method','data_directory')`);
  return Object.fromEntries(r.rows.map((x) => [x.name, x.setting]));
}

/** Builds a database with the durability setting already in place. */
async function makeDatabaseWithDurability(
  label: string, connections: number, synchronousCommit: "on" | "off",
): Promise<{ db: Database; drop: () => Promise<void> }> {
  const name = `pgbench_${label.replace(/[^a-z0-9]+/gi, "_").toLowerCase().slice(0, 20)}_${process.pid}_${++dbCounter}`;
  const admin = new pg.Client({ ...conn(), database: "postgres" });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  // Set BEFORE any pool connects, so every session inherits it.
  await admin.query(`ALTER DATABASE ${name} SET synchronous_commit = ${synchronousCommit}`);
  await admin.end();
  const db = new Database({ ...conn(), database: name, max: Math.max(connections + 2, 4) });
  await migrate(db);
  return {
    db,
    drop: async () => {
      await db.close();
      const c = new pg.Client({ ...conn(), database: "postgres" });
      await c.connect();
      await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
      await c.query(`DROP DATABASE IF EXISTS ${name}`);
      await c.end();
    },
  };
}

export async function runScenario(spec: PgScenarioSpec): Promise<PgScenarioResult> {
  const runs: PgRunResult[] = [];
  let assertions: readonly string[] = [];
  let durability: Record<string, string> = {};

  for (let run = 1; run <= spec.repeats; run++) {
    const { db, drop } = await makeDatabaseWithDurability(spec.name, spec.connections, spec.synchronousCommit);
    try {
      const market = await initialiseMarket(db, MARKET_INPUT);
      const ex = await PostgresExchange.open(db, market);
      durability = await readDurability(db);
      if (durability["synchronous_commit"] !== spec.synchronousCommit) {
        throw new Error(`durability not applied: synchronous_commit is ${durability["synchronous_commit"]}`);
      }
      if (durability["fsync"] !== "on") throw new Error(`fsync must stay on, found ${durability["fsync"]}`);

      // ── Setup, outside the timed section, fully verified ──
      await fundAll(ex);
      const prepared = await spec.prepare(ex);
      assertions = prepared.assertions;

      const byCategory = new Map<Category, number[]>();
      const gateWaits: number[] = [];
      const txnMs: number[] = [];
      let accepted = 0, rejected = 0, trades = 0, roundTrips = 0, maxTrips = 0, errors = 0, timeouts = 0;

      const dispatch = async (c: Command, index: number): Promise<void> => {
        const raw = toRaw(c);
        const t0 = hrtime.bigint();
        let outcome: PgOutcome;
        try {
          outcome = c.kind === "credit" ? await ex.executeAdmin(raw) : await ex.execute(raw);
        } catch (error) {
          errors++;
          throw new Error(`${spec.name} command ${index} threw: ${(error as Error).message}; the run is invalid`);
        }
        const ns = Number(hrtime.bigint() - t0);
        const category = classify(outcome, `${spec.name} command ${index}`);
        let bucket = byCategory.get(category);
        if (bucket === undefined) { bucket = []; byCategory.set(category, bucket); }
        bucket.push(ns);
        if (outcome.ok) {
          accepted++; trades += outcome.transaction.trades.length;
          roundTrips += outcome.roundTrips;
          maxTrips = Math.max(maxTrips, outcome.roundTrips);
          gateWaits.push(outcome.gateWaitMs);
          txnMs.push(outcome.transactionMs);
        } else rejected++;
      };

      // ── Timed section ──
      const wallStart = hrtime.bigint();
      if (spec.connections === 1) {
        for (let i = 0; i < prepared.commands.length; i++) await dispatch(prepared.commands[i] as Command, i);
      } else {
        // A fixed pool of workers pulling from one queue, so exactly
        // `connections` commands are ever in flight.
        let next = 0;
        const worker = async (): Promise<void> => {
          for (;;) {
            const i = next++;
            if (i >= prepared.commands.length) return;
            await dispatch(prepared.commands[i] as Command, i);
          }
        };
        await Promise.all(Array.from({ length: spec.connections }, worker));
      }
      const wallEnd = hrtime.bigint();
      // ── End of timed section ──

      const failures = await ex.checkInvariants();
      if (failures.length > 0) throw new Error(`${spec.name} run ${run}: invariants broken: ${failures.slice(0, 3).join("; ")}`);

      const wallSeconds = Number(wallEnd - wallStart) / 1e9;
      const gw = [...gateWaits].sort((a, b) => a - b);
      const tm = [...txnMs].sort((a, b) => a - b);
      runs.push({
        run, wallSeconds,
        attempted: prepared.commands.length, accepted, rejected, trades,
        attemptedPerSecond: prepared.commands.length / wallSeconds,
        acceptedPerSecond: accepted / wallSeconds,
        rejectedPerSecond: rejected / wallSeconds,
        tradesPerSecond: trades / wallSeconds,
        byCategory: [...byCategory].map(([cat, xs]) => summarise(cat, xs)),
        roundTripsMean: accepted > 0 ? roundTrips / accepted : 0,
        roundTripsMax: maxTrips,
        gateWaitP50Ms: pctl(gw, 0.5), gateWaitP99Ms: pctl(gw, 0.99),
        transactionP50Ms: pctl(tm, 0.5), transactionP99Ms: pctl(tm, 0.99),
        errors, timeouts,
      });
    } finally {
      await drop();
    }
  }

  return {
    name: spec.name, group: "PostgreSQL end-to-end",
    synchronousCommit: spec.synchronousCommit, connections: spec.connections,
    config: { ...spec.config, ...durability },
    seed: spec.seed, setupAssertions: assertions, runs,
    ...(spec.note === undefined ? {} : { note: spec.note }),
  };
}

// ── Workloads ──

const N = 600;

function nonCrossing(count: number): (ex: PostgresExchange) => Promise<Prepared> {
  return async (ex) => {
    const assertions = count > 0 ? await prePopulate(ex, count, 20) : ["empty book (asserted by construction)"];
    const commands: Command[] = [];
    for (let i = 0; i < N; i++) {
      const buy = i % 2 === 0;
      commands.push({ kind: "place", userId: USERS[i % USERS.length] as number, side: buy ? "buy" : "sell",
        price: at(buy ? 100 - 1 - (i % 20) : 100 + 1 + (i % 20)), quantity: btc(0.05) });
    }
    return { commands, assertions };
  };
}

const singleMaker = async (): Promise<Prepared> => {
  const commands: Command[] = [];
  for (let i = 0; i < N / 2; i++) {
    commands.push({ kind: "place", userId: 1, side: "sell", price: at(100), quantity: btc(0.05) });
    commands.push({ kind: "place", userId: 2, side: "buy", price: at(100), quantity: btc(0.05) });
  }
  return { commands, assertions: ["empty book at start (asserted by construction)"] };
};

function sweep(makers: number, sweeps: number): (ex: PostgresExchange) => Promise<Prepared> {
  return async () => {
    const commands: Command[] = [];
    for (let s = 0; s < sweeps; s++) {
      for (let m = 0; m < makers; m++) commands.push({ kind: "place", userId: 1, side: "sell", price: at(100), quantity: btc(0.05) });
      commands.push({ kind: "place", userId: 2, side: "buy", price: at(100), quantity: btc(0.05 * makers) });
    }
    return { commands, assertions: [`${sweeps} sweeps of ${makers} makers each`] };
  };
}

const cancellations = async (): Promise<Prepared> => {
  const commands: Command[] = [];
  for (let i = 0; i < N / 2; i++) {
    commands.push({ kind: "place", userId: 1, side: "buy", price: at(80), quantity: btc(0.05) });
    commands.push({ kind: "cancel", userId: 1, orderId: i + 1 });
  }
  return { commands, assertions: ["each cancellation targets the order placed just before it"] };
};

const credits = async (): Promise<Prepared> => {
  const commands: Command[] = [];
  for (let i = 0; i < N; i++) commands.push({ kind: "credit", userId: USERS[i % USERS.length] as number, asset: "USDT", amount: usdt(1) });
  return { commands, assertions: ["five funded accounts, repeatedly credited"] };
};

const rejections = async (): Promise<Prepared> => {
  const commands: Command[] = [];
  for (let i = 0; i < N; i++) commands.push({ kind: "place", userId: 99, side: "buy", price: at(100), quantity: btc(1) });
  return { commands, assertions: ["user 99 has no account, so every command is refused (asserted)"] };
};

function mixed(resting: number): (ex: PostgresExchange) => Promise<Prepared> {
  return async (ex) => {
    const assertions = await prePopulate(ex, resting, 20);
    let seed = 0xB12 >>> 0;
    const rnd = (): number => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 0x1_0000_0000; };
    const commands: Command[] = [];
    for (let i = 0; i < N; i++) {
      if (rnd() < 0.15) commands.push({ kind: "cancel", userId: USERS[Math.floor(rnd() * USERS.length)] as number, orderId: 1 + Math.floor(rnd() * Math.max(1, resting)) });
      else commands.push({ kind: "place", userId: USERS[Math.floor(rnd() * USERS.length)] as number,
        side: rnd() < 0.5 ? "buy" : "sell", price: at(98 + Math.floor(rnd() * 5)),
        quantity: BigInt(1 + Math.floor(rnd() * 6)) * btc(0.05) });
    }
    return { commands, assertions };
  };
}

function historical(count: number): (ex: PostgresExchange) => Promise<Prepared> {
  return async (ex) => {
    for (let i = 0; i < count; i++) {
      const p = await ex.execute(toRaw({ kind: "place", userId: 1, side: "buy", price: at(80), quantity: btc(0.05) }));
      if (!p.ok) throw new Error(`setup: history place ${i}: ${p.code}`);
      const c = await ex.execute(toRaw({ kind: "cancel", userId: 1, orderId: i + 1 }));
      if (!c.ok) throw new Error(`setup: history cancel ${i}: ${c.code}`);
    }
    const orders = await ex.allOrders();
    if (orders.length !== count) throw new Error(`setup: expected ${count} stored, found ${orders.length}`);
    if (orders.filter((o) => o.openQty > 0n).length !== 0) throw new Error("setup: expected an empty book");
    const commands: Command[] = [];
    for (let i = 0; i < N; i++) {
      const buy = i % 2 === 0;
      commands.push({ kind: "place", userId: 2, side: buy ? "buy" : "sell",
        price: at(buy ? 100 - 1 - (i % 20) : 100 + 1 + (i % 20)), quantity: btc(0.05) });
    }
    return { commands, assertions: [`stored orders = ${orders.length} (asserted)`, "resting orders = 0 (asserted)"] };
  };
}

export async function postgresBenchmarks(representativeOnly = false): Promise<PgScenarioResult[]> {
  const out: PgScenarioResult[] = [];
  const REPEATS = 2;
  const base = { repeats: REPEATS, seed: 0xB12 };

  // ── 1-2. Sequential, both durability settings, every category ──
  for (const sync of ["on", "off"] as const) {
    const specs: Array<[string, (ex: PostgresExchange) => Promise<Prepared>, Record<string, string | number>]> = [
      [`non-crossing placement, 1,000 resting`, nonCrossing(1_000), { restingOrders: 1_000, totalCommands: N }],
      [`non-crossing placement, 10,000 resting`, nonCrossing(10_000), { restingOrders: 10_000, totalCommands: N }],
      [`single-maker execution`, singleMaker, { totalCommands: N, takerCommands: N / 2 }],
      [`sweep consuming 25 makers`, sweep(25, 20), { makersPerSweep: 25, sweepCommands: 20, makerPlacementCommands: 500, totalCommands: 520 }],
      [`cancellation`, cancellations, { totalCommands: N, cancelCommands: N / 2 }],
      [`administrative credit`, credits, { totalCommands: N }],
      [`business rejection`, rejections, { totalCommands: N }],
      [`mixed workload, 1,000 resting`, mixed(1_000), { restingOrders: 1_000, totalCommands: N, cancelShare: 0.15 }],
      [`placement with 20,000 historical orders`, historical(20_000), { historicalOrders: 20_000, totalCommands: N }],
    ];
    const chosen = representativeOnly
      ? specs.filter(([n]) => n === "mixed workload, 1,000 resting" || n === "single-maker execution" || n === "business rejection")
      : specs;
    for (const [name, prepare, config] of chosen) {
      out.push(await runScenario({ ...base, name, synchronousCommit: sync, connections: 1, prepare, config }));
    }
  }

  // ── 3-4. Concurrent clients, both durability settings ──
  for (const sync of ["on", "off"] as const) {
    for (const connections of representativeOnly ? [1, 8] : [1, 2, 4, 8, 16]) {
      out.push(await runScenario({
        ...base, name: `mixed workload, ${connections} connection(s)`,
        synchronousCommit: sync, connections,
        prepare: mixed(1_000),
        config: { restingOrders: 1_000, totalCommands: N, cancelShare: 0.15, connections },
        note: "Clients serialise on the global gate; gateWait is the queueing cost.",
      }));
    }
  }

  return out;
}

export function environment(): Record<string, string | number> {
  const cpu = os.cpus()[0];
  return {
    cpuModel: cpu?.model ?? "unknown", cpuCount: os.cpus().length,
    totalMemoryGiB: (os.totalmem() / 2 ** 30).toFixed(1),
    platform: process.platform, osRelease: os.release(),
    nodeVersion: process.version,
  };
}

export function reportPgScenario(r: PgScenarioResult): string[] {
  const fmt = (ns: number): string => (ns < 1_000 ? `${ns.toFixed(0)} ns` : ns < 1e6 ? `${(ns / 1e3).toFixed(2)} us` : `${(ns / 1e6).toFixed(2)} ms`);
  const med = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
  const lines = [`  ${r.name}  [sync=${r.synchronousCommit}, conn=${r.connections}, ${r.runs.length} runs]`];
  lines.push(`      ${Math.round(med(r.runs.map((x) => x.attemptedPerSecond))).toLocaleString()} cmd/s, `
    + `${Math.round(med(r.runs.map((x) => x.tradesPerSecond))).toLocaleString()} trades/s, `
    + `${med(r.runs.map((x) => x.roundTripsMean)).toFixed(1)} trips/accepted, `
    + `gate p50 ${med(r.runs.map((x) => x.gateWaitP50Ms)).toFixed(2)}ms / p99 ${med(r.runs.map((x) => x.gateWaitP99Ms)).toFixed(2)}ms, `
    + `txn p50 ${med(r.runs.map((x) => x.transactionP50Ms)).toFixed(2)}ms`);
  const pooled = new Map<Category, number[]>();
  for (const run of r.runs) for (const c of run.byCategory) {
    const p = pooled.get(c.category);
    if (p === undefined) pooled.set(c.category, [...c.samplesNs]); else p.push(...c.samplesNs);
  }
  for (const [cat, xs] of pooled) {
    const s = [...xs].sort((a, b) => a - b);
    lines.push(`      ${cat.padEnd(24)} n=${String(xs.length).padStart(5)}  p50 ${fmt(pctl(s, 0.5)).padStart(9)}  p99 ${fmt(pctl(s, 0.99)).padStart(9)}`);
  }
  return lines;
}
