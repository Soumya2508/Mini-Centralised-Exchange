/**
 * Final performance verification — the original engineering narrative,
 * re-established on the rebuilt implementation.
 *
 * The historical DEVLOG measured this progression on a different machine, a
 * different codebase and (for several stages) across sessions. Those results
 * are preserved as history and are NOT reused here. Everything below is
 * measured on the rebuilt implementation under one contract.
 *
 * ── The contract, applied to every directly compared configuration ──
 *
 *  - the same market, the same funded accounts, the same resting book;
 *  - the same deterministic workload of UNIQUE, adequately funded orders that
 *    all execute real trades - no rejections, no cached duplicates, and
 *    liquidity that is never exhausted;
 *  - the same client concurrency (25 primary, to keep the historical
 *    experiment's reference point);
 *  - the same submission-to-acknowledgement measurement boundary;
 *  - the same warm-up, excluded from every timed window;
 *  - the same definition of throughput: NEWLY ACCEPTED orders per second.
 *
 * ── One submission interface ──
 *
 * The architectural comparison runs through `CommandBus` in every
 * configuration, differing only in whether a journal is attached and how it
 * synchronises. An earlier comparison in Part 12 put direct synchronous
 * `ExchangeEngine.execute()` calls against queued asynchronous submissions,
 * which measured the queue as well as the durability. The non-durable row
 * here is a CommandBus with no journal: same queue, same registry, same
 * async boundary, no writes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";

import { CommandBus } from "../src/queue/CommandBus.js";
import { Journal } from "../src/wal/journal.js";
import { createMarket, type Market } from "../src/domain/units.js";
import { PostgresExchange } from "../src/postgres/PostgresExchange.js";
import { Database } from "../src/postgres/db.js";
import { installExactTypeParsers } from "../src/postgres/numeric.js";
import { migrate, initialiseMarket } from "../src/postgres/migrate.js";

export const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
export const MARKET: Market = createMarket(MARKET_INPUT);

const QUOTE = 10n ** 6n;          // quote units per USDT
const LOT = 10n ** 4n;            // base units per lot
const MAKER = 100;

/** The shared workload. Identical for every configuration. */
export interface Workload {
  /** Concurrent in-flight submissions. */
  readonly clients: number;
  /** Timed commands. */
  readonly commands: number;
  /** Commands executed before the timed window opens, and discarded. */
  readonly warmup: number;
  /** Resting sell orders placed before anything is timed. */
  readonly restingOrders: number;
  /** Lots in each resting order. Depth must exceed total taker demand. */
  readonly lotsPerResting: bigint;
  readonly takers: number;
}

export const PRIMARY: Workload = {
  clients: 25, commands: 3_000, warmup: 300,
  restingOrders: 60, lotsPerResting: 5_000n, takers: 25,
};

/**
 * One taker order.
 *
 * Every command is a buy of one lot priced above the whole resting book, so
 * it always crosses and always trades. Liquidity is sized so it can never run
 * out, and every key is unique, so nothing here measures a fast rejection, a
 * cached duplicate or an empty book.
 */
export interface Taker {
  readonly userId: number;
  readonly price: bigint;
  readonly quantity: bigint;
  readonly key: string;
}

export function buildTakers(w: Workload, tag: string): readonly Taker[] {
  const takers: Taker[] = [];
  const total = w.commands + w.warmup;
  for (let i = 0; i < total; i++) {
    takers.push({
      userId: 1 + (i % w.takers),
      // Above every resting price, so it crosses the best ask whatever it is.
      price: 20_000n * QUOTE,
      quantity: LOT,
      key: `${tag}:${String(i)}`,
    });
  }
  return takers;
}

/** Depth available, in lots, against total demand. */
export function liquidityCheck(w: Workload): { supplied: bigint; demanded: bigint } {
  return {
    supplied: BigInt(w.restingOrders) * w.lotsPerResting,
    demanded: BigInt(w.commands + w.warmup),
  };
}

// ── latency ──

export interface Latency {
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

function latencyOf(samplesNs: readonly number[]): Latency {
  if (samplesNs.length === 0) return { meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 };
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const at = (q: number): number =>
    (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) / 1e6;
  return {
    meanMs: sorted.reduce((t, x) => t + x, 0) / sorted.length / 1e6,
    p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99),
  };
}

export interface Run {
  readonly configuration: string;
  readonly clients: number;
  readonly acceptedPerSecond: number;
  readonly wallSeconds: number;
  readonly newlyAccepted: number;
  readonly trades: number;
  readonly matchRatePercent: number;
  readonly cachedDuplicates: number;
  readonly businessRejections: number;
  readonly admissionRefusals: number;
  readonly unexpectedFailures: number;
  readonly latency: Latency;
  /** Durable-path counters, where the configuration has any. */
  readonly fsyncs: number | null;
  readonly durableDecisions: number | null;
  readonly meanBatchSize: number | null;
  readonly walBytes: number | null;
}

// ── the single-writer configurations, all through CommandBus ──

export type BusMode = "non-durable" | "per-decision" | "group-commit";

async function seedBus(bus: CommandBus, w: Workload): Promise<void> {
  for (let u = 1; u <= w.takers; u++) {
    await bus.submitAdmin({
      command: { kind: "credit", userId: u, asset: "USDT", amount: (10n ** 15n).toString() },
      idempotencyKey: `fund:${String(u)}`,
    });
  }
  await bus.submitAdmin({
    command: { kind: "credit", userId: MAKER, asset: "BTC", amount: (10n ** 15n).toString() },
    idempotencyKey: "fund:maker",
  });
  for (let i = 0; i < w.restingOrders; i++) {
    const r = await bus.submit({
      command: {
        kind: "place", userId: MAKER, side: "sell",
        price: ((10_000n + BigInt(i)) * QUOTE).toString(),
        quantity: (w.lotsPerResting * LOT).toString(),
      },
      idempotencyKey: `rest:${String(i)}`,
    });
    if (r.status !== "accepted") throw new Error(`resting ${String(i)}: ${r.status}`);
  }
}

export async function runBus(
  mode: BusMode, w: Workload, takers: readonly Taker[], clients: number,
): Promise<Run> {
  const directory = mode === "non-durable"
    ? null
    : fs.mkdtempSync(path.join(os.tmpdir(), `final-${mode}-`));
  // Genesis carries the market and the starting counters, exactly as
  // DurableExchange.open does.
  const journal = directory === null
    ? null
    : Journal.create(directory, MARKET, { nextOrderId: 1, nextTradeId: 1, nextTransactionSeq: 1 });
  const bus = new CommandBus(MARKET, {
    ...(journal === null ? {} : { journal }),
    durability: mode === "group-commit" ? "group-commit" : "per-decision",
    maxBatchSize: 64, queueCapacity: 65_536, idempotencyCapacity: 400_000,
  });
  try {
    // ── setup and warm-up, both outside the timed window ──
    await seedBus(bus, w);

    const warm = takers.slice(0, w.warmup);
    let warmIndex = 0;
    await Promise.all(Array.from({ length: clients }, async () => {
      for (;;) {
        const t = warm[warmIndex++];
        if (t === undefined) return;
        await bus.submit({
          command: {
            kind: "place", userId: t.userId, side: "buy",
            price: t.price.toString(), quantity: t.quantity.toString(),
          },
          idempotencyKey: t.key,
        });
      }
    }));

    const before = bus.batchStats() as unknown as Record<string, unknown>;
    const walBefore = journal === null ? 0 : journal.appendOffset;

    // ── the timed window ──
    const timed = takers.slice(w.warmup);
    let accepted = 0, duplicates = 0, rejections = 0, refusals = 0, failures = 0, trades = 0;
    const samples: number[] = [];
    let index = 0;
    const started = hrtime.bigint();
    await Promise.all(Array.from({ length: clients }, async () => {
      for (;;) {
        const t = timed[index++];
        if (t === undefined) return;
        const at = hrtime.bigint();
        const r = await bus.submit({
          command: {
            kind: "place", userId: t.userId, side: "buy",
            price: t.price.toString(), quantity: t.quantity.toString(),
          },
          idempotencyKey: t.key,
        });
        samples.push(Number(hrtime.bigint() - at));
        if (r.status === "accepted") {
          if (r.duplicate) duplicates += 1;
          else { accepted += 1; trades += r.transaction.trades.length; }
        } else if (r.status === "rejected") rejections += 1;
        else if (r.status === "queue-full" || r.status === "registry-full") refusals += 1;
        else failures += 1;
      }
    }));
    const wall = hrtime.bigint() - started;

    const after = bus.batchStats() as unknown as Record<string, unknown>;
    const flushes = Number(after["flushes"] ?? 0) - Number(before["flushes"] ?? 0);
    const synchronised = Number(after["decisionsSynchronised"] ?? 0)
      - Number(before["decisionsSynchronised"] ?? 0);
    const wallSeconds = Number(wall) / 1e9;

    return {
      configuration: mode === "non-durable"
        ? "A. non-durable single writer (CommandBus, no journal)"
        : mode === "per-decision"
          ? "B. durable WAL, one fsync per decision"
          : "C. durable WAL, group commit",
      clients,
      acceptedPerSecond: accepted / wallSeconds,
      wallSeconds,
      newlyAccepted: accepted,
      trades,
      matchRatePercent: accepted === 0 ? 0 : (trades / accepted) * 100,
      cachedDuplicates: duplicates,
      businessRejections: rejections,
      admissionRefusals: refusals,
      unexpectedFailures: failures,
      latency: latencyOf(samples),
      fsyncs: journal === null ? null : flushes,
      durableDecisions: journal === null ? null : synchronised,
      meanBatchSize: journal === null ? null : (flushes === 0 ? 0 : synchronised / flushes),
      walBytes: journal === null ? null : journal.appendOffset - walBefore,
    };
  } finally {
    await bus.shutdown();
    if (directory !== null) fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── the PostgreSQL baseline ──

/**
 * Wait-event samples, taken from a separate connection while the run is in
 * flight.
 *
 * These are SAMPLES of backend state, not a time integral. A share of samples
 * is not a share of request execution time, and is not reported as one.
 */
export interface WaitProfile {
  readonly samples: number;
  readonly byState: Record<string, number>;
}

export async function runPostgresBaseline(
  w: Workload, takers: readonly Taker[], clients: number, database: string,
  profile: boolean,
): Promise<{ run: Run; waits: WaitProfile | null; gateSeconds: number }> {
  installExactTypeParsers();
  const base = {
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    user: process.env["PGUSER"] ?? "postgres",
  };
  const db = new Database({ ...base, database, max: Math.max(8, clients + 4) });
  const watcher = profile ? new Database({ ...base, database, max: 2 }) : null;
  try {
    await migrate(db);
    await initialiseMarket(db, MARKET_INPUT);
    const exchange = await PostgresExchange.open(db);

    for (let u = 1; u <= w.takers; u++) {
      const r = await exchange.executeAdmin({
        kind: "credit", userId: u, asset: "USDT", amount: (10n ** 15n).toString(),
      });
      if (!r.ok) throw new Error(`funding ${String(u)}: ${r.code}`);
    }
    const m = await exchange.executeAdmin({
      kind: "credit", userId: MAKER, asset: "BTC", amount: (10n ** 15n).toString(),
    });
    if (!m.ok) throw new Error(`funding maker: ${m.code}`);
    for (let i = 0; i < w.restingOrders; i++) {
      const r = await exchange.execute({
        kind: "place", userId: MAKER, side: "sell",
        price: ((10_000n + BigInt(i)) * QUOTE).toString(),
        quantity: (w.lotsPerResting * LOT).toString(),
      });
      if (!r.ok) throw new Error(`resting ${String(i)}: ${r.code}`);
    }

    const submit = async (t: Taker): Promise<ReturnType<typeof exchange.execute>> =>
      exchange.execute({
        kind: "place", userId: t.userId, side: "buy",
        price: t.price.toString(), quantity: t.quantity.toString(),
      });

    // Warm-up, discarded.
    const warm = takers.slice(0, w.warmup);
    let warmIndex = 0;
    await Promise.all(Array.from({ length: clients }, async () => {
      for (;;) {
        const t = warm[warmIndex++];
        if (t === undefined) return;
        await submit(t);
      }
    }));

    // ── sampling, started only for the timed window ──
    const byState: Record<string, number> = {};
    let samples = 0;
    let sampling = profile;
    const sampler = async (): Promise<void> => {
      while (sampling && watcher !== null) {
        try {
          const rows = await watcher.query<{ state: string | null; wait: string | null }>(
            `SELECT state, coalesce(wait_event_type || '|' || wait_event, 'none') AS wait
               FROM pg_stat_activity
              WHERE datname = current_database()
                AND pid <> pg_backend_pid()
                AND state IS NOT NULL`);
          for (const row of rows.rows) {
            const key = row.state === "active"
              ? `active|${row.wait ?? "none"}`
              : `${row.state ?? "unknown"}|${row.wait ?? "none"}`;
            byState[key] = (byState[key] ?? 0) + 1;
            samples += 1;
          }
        } catch { /* the pool may be saturated; skip this sample */ }
        await new Promise<void>((r) => { setTimeout(r, 4); });
      }
    };
    const sampling_task = sampler();

    let accepted = 0, rejections = 0, failures = 0, trades = 0;
    const latencies: number[] = [];
    let gateNs = 0n;
    const timed = takers.slice(w.warmup);
    let index = 0;
    const started = hrtime.bigint();
    await Promise.all(Array.from({ length: clients }, async () => {
      for (;;) {
        const t = timed[index++];
        if (t === undefined) return;
        const at = hrtime.bigint();
        const r = await submit(t);
        const elapsed = hrtime.bigint() - at;
        latencies.push(Number(elapsed));
        // Client-side elapsed time for the whole transaction, which includes
        // waiting for the global gate. Reported as such; the backend samples
        // above cannot be converted into this.
        gateNs += elapsed;
        if (r.ok) { accepted += 1; trades += r.transaction.trades.length; }
        else if (typeof r.code === "string") rejections += 1;
        else failures += 1;
      }
    }));
    const wall = hrtime.bigint() - started;
    sampling = false;
    await sampling_task;

    const wallSeconds = Number(wall) / 1e9;
    return {
      run: {
        configuration: "PostgreSQL, fully transactional (global gate)",
        clients,
        acceptedPerSecond: accepted / wallSeconds,
        wallSeconds,
        newlyAccepted: accepted,
        trades,
        matchRatePercent: accepted === 0 ? 0 : (trades / accepted) * 100,
        cachedDuplicates: 0,
        businessRejections: rejections,
        admissionRefusals: 0,
        unexpectedFailures: failures,
        latency: latencyOf(latencies),
        fsyncs: null, durableDecisions: null, meanBatchSize: null, walBytes: null,
      },
      waits: profile ? { samples, byState } : null,
      gateSeconds: Number(gateNs) / 1e9,
    };
  } finally {
    if (watcher !== null) await watcher.close();
    await db.close();
  }
}
