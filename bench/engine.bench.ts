/**
 * The first end-to-end baseline: whole commands through the Engine's public
 * API, validation and all.
 *
 * In-process, single-threaded, non-durable. There is no write-ahead log, no
 * database, no network and no client. These are NOT client-facing throughput
 * figures and must not be compared with the previous implementation's durable
 * measurements - that system did different work.
 *
 * Workload generation and invariant checking happen OUTSIDE the timed section.
 * Commands are built up front into an array; the timer covers only the loop
 * that feeds them to the engine.
 */

import { hrtime, cpuUsage, memoryUsage } from "node:process";
import { ExchangeEngine } from "../src/engine/ExchangeEngine.js";
import { makeRandom, formatNs, type BenchmarkResult, type Stats } from "./harness.js";

const MARKET = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));

type Raw = Record<string, unknown>;

const credit = (userId: number, asset: string, amount: bigint): Raw =>
  ({ kind: "credit", userId, asset, amount: amount.toString() });
const place = (userId: number, side: string, price: bigint, quantity: bigint): Raw =>
  ({ kind: "place", userId, side, price: price.toString(), quantity: quantity.toString() });
const cancel = (userId: number, orderId: number): Raw => ({ kind: "cancel", userId, orderId });

export interface EngineBenchmarkResult extends BenchmarkResult {
  readonly attemptedPerSecond: number;
  readonly acceptedPerSecond: number;
  readonly rejectedPerSecond: number;
  readonly tradesPerSecond: number;
  readonly attempted: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly trades: number;
  readonly seed: number;
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(Math.max(Math.ceil(q * sorted.length), 1), sorted.length) - 1;
  return sorted[idx] as number;
}

function summarise(samplesNs: readonly number[]): Stats {
  const n = samplesNs.length;
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const mean = samplesNs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(samplesNs.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const p50 = percentile(sorted, 0.5);
  return {
    samples: n,
    percentileBasis: "individual operations",
    meanNs: mean,
    minNs: sorted[0] as number,
    p50Ns: p50,
    p95Ns: percentile(sorted, 0.95),
    p99Ns: percentile(sorted, 0.99),
    maxNs: sorted[n - 1] as number,
    stdDevNs: sd,
    relativeStdDev: mean > 0 ? sd / mean : 0,
    reciprocalOfMedianLatencyPerSecond: p50 > 0 ? 1e9 / p50 : 0,
  };
}

interface Scenario {
  readonly name: string;
  readonly config: Readonly<Record<string, string | number>>;
  readonly seed: number;
  /** Builds the engine and the command list. Not timed. */
  readonly build: () => { engine: ExchangeEngine; commands: Raw[]; admin: boolean };
  readonly note?: string;
}

/**
 * Runs one scenario. Each command is timed individually, so the percentiles
 * are real per-command latencies; throughput is the command count over the
 * summed wall time of the timed section, which is a MEASUREMENT rather than a
 * reciprocal of the median.
 */
function runScenario(s: Scenario): EngineBenchmarkResult {
  const { engine, commands, admin } = s.build();

  // ── Warm-up on a throwaway engine, so JIT cost is not in the samples ──
  {
    const warm = s.build();
    const upTo = Math.min(warm.commands.length, 300);
    for (let i = 0; i < upTo; i++) {
      const c = warm.commands[i] as Raw;
      if (warm.admin && c["kind"] === "credit") warm.engine.executeAdmin(c);
      else warm.engine.execute(c);
    }
  }

  const samplesNs: number[] = [];
  let accepted = 0, rejected = 0, trades = 0;
  const heapBefore = memoryUsage().heapUsed;
  const cpuBefore = cpuUsage();
  const wallStart = hrtime.bigint();

  // ── Timed section. Nothing in here allocates commands or checks invariants.
  for (let i = 0; i < commands.length; i++) {
    const c = commands[i] as Raw;
    const isAdmin = admin && c["kind"] === "credit";
    const t0 = hrtime.bigint();
    const outcome = isAdmin ? engine.executeAdmin(c) : engine.execute(c);
    const t1 = hrtime.bigint();
    samplesNs.push(Number(t1 - t0));
    if (outcome.ok) { accepted++; trades += outcome.transaction.trades.length; } else rejected++;
  }
  const wallEnd = hrtime.bigint();
  // ── End of timed section ──

  const cpu = cpuUsage(cpuBefore);
  const heapAfter = memoryUsage().heapUsed;
  const wallSeconds = Number(wallEnd - wallStart) / 1e9;
  const attempted = commands.length;

  // Verified after timing, never inside it.
  const failures = engine.checkInvariants();
  if (failures.length > 0) throw new Error(`${s.name}: invariants broken: ${failures.slice(0, 3).join("; ")}`);

  const base: EngineBenchmarkResult = {
    name: s.name,
    group: "Engine end-to-end",
    mode: "latency",
    config: s.config,
    warmupIterations: 300,
    runs: 1,
    innerIterations: attempted,
    totalDurationIncludingSetupMs: wallSeconds * 1000,
    cpuUserIncludingSetupMs: cpu.user / 1000,
    cpuSystemIncludingSetupMs: cpu.system / 1000,
    heapUsedDeltaIncludingSetupBytes: heapAfter - heapBefore,
    stats: summarise(samplesNs),
    samplesNs: Object.freeze([...samplesNs]),
    measuredThroughputPerSecond: attempted / wallSeconds,
    attemptedPerSecond: attempted / wallSeconds,
    acceptedPerSecond: accepted / wallSeconds,
    rejectedPerSecond: rejected / wallSeconds,
    tradesPerSecond: trades / wallSeconds,
    attempted, accepted, rejected, trades,
    seed: s.seed,
    ...(s.note === undefined ? {} : { note: s.note }),
  };
  return base;
}

// ── Scenario builders ──

const USERS = [1, 2, 3, 4, 5];
const SEED = 0xE1;

function funded(initialOrders = 0, seed = SEED, spread = 20): { engine: ExchangeEngine; seedOrders: number } {
  const engine = new ExchangeEngine(MARKET);
  for (const u of USERS) {
    engine.executeAdmin(credit(u, "BTC", btc(500_000)));
    engine.executeAdmin(credit(u, "USDT", usdt(50_000_000)));
  }
  // Rest `initialOrders` orders far from the mid, so they do not cross. Not
  // timed: this is setup.
  const rnd = makeRandom(seed);
  for (let i = 0; i < initialOrders; i++) {
    const buy = i % 2 === 0;
    const offset = 1 + Math.floor(rnd() * spread);
    engine.execute(place(
      USERS[i % USERS.length] as number,
      buy ? "buy" : "sell",
      usdt(buy ? 100 - offset : 100 + offset),
      btc(0.05),
    ));
  }
  return { engine, seedOrders: initialOrders };
}

export function engineBenchmarks(): EngineBenchmarkResult[] {
  const results: EngineBenchmarkResult[] = [];
  const N = 4_000;

  // ── 1. Non-crossing placements, against increasing resting-book size ──
  for (const resting of [0, 1_000, 10_000, 50_000]) {
    results.push(runScenario({
      name: `non-crossing placement, ${resting.toLocaleString()} resting`,
      config: { restingOrders: resting, commands: N },
      seed: SEED,
      build: () => {
        const { engine } = funded(resting);
        const rnd = makeRandom(SEED + 1);
        const commands: Raw[] = [];
        for (let i = 0; i < N; i++) {
          const buy = rnd() < 0.5;
          commands.push(place(USERS[i % USERS.length] as number, buy ? "buy" : "sell",
            usdt(buy ? 100 - 1 - Math.floor(rnd() * 20) : 100 + 1 + Math.floor(rnd() * 20)), btc(0.05)));
        }
        return { engine, commands, admin: false };
      },
      note: "Every command rests. Tests whether placement cost grows with the book.",
    }));
  }

  // ── 2. Single-maker executions ──
  results.push(runScenario({
    name: "single-maker execution",
    config: { commands: N },
    seed: SEED,
    build: () => {
      const { engine } = funded(0);
      const commands: Raw[] = [];
      // Alternate: rest one ask, then take exactly it.
      for (let i = 0; i < N / 2; i++) {
        commands.push(place(1, "sell", usdt(100), btc(0.05)));
        commands.push(place(2, "buy", usdt(100), btc(0.05)));
      }
      return { engine, commands, admin: false };
    },
    note: "Half the commands rest, half fill exactly one maker.",
  }));

  // ── 3. Multi-maker sweeps, by depth consumed ──
  for (const makers of [5, 25, 100]) {
    results.push(runScenario({
      name: `sweep consuming ${makers} makers`,
      config: { makersPerSweep: makers, commands: 400 },
      seed: SEED,
      build: () => {
        const { engine } = funded(0);
        const commands: Raw[] = [];
        for (let s = 0; s < 400; s++) {
          // Rest `makers` asks at one price, then one buy that takes them all.
          for (let m = 0; m < makers; m++) commands.push(place(1, "sell", usdt(100), btc(0.05)));
          commands.push(place(2, "buy", usdt(100), btc(0.05 * makers)));
        }
        return { engine, commands, admin: false };
      },
      note: "Includes the resting commands; the sweep itself is 1 command in makers+1.",
    }));
  }

  // ── 4. Cancellations ──
  results.push(runScenario({
    name: "cancellation",
    config: { commands: N },
    seed: SEED,
    build: () => {
      const { engine } = funded(0);
      const commands: Raw[] = [];
      // Place then cancel, so every cancellation targets a live order.
      for (let i = 0; i < N / 2; i++) {
        commands.push(place(1, "buy", usdt(80), btc(0.05)));
        commands.push(cancel(1, i + 1));
      }
      return { engine, commands, admin: false };
    },
    note: "Order ids are predictable because placements are the only id consumers.",
  }));

  // ── 5. Mixed realistic workload, against resting-book size ──
  for (const resting of [1_000, 20_000]) {
    results.push(runScenario({
      name: `mixed workload, ${resting.toLocaleString()} resting`,
      config: { restingOrders: resting, commands: N },
      seed: SEED,
      build: () => {
        const { engine } = funded(resting);
        const rnd = makeRandom(SEED + 2);
        const commands: Raw[] = [];
        for (let i = 0; i < N; i++) {
          const roll = rnd();
          if (roll < 0.15) {
            commands.push(cancel(USERS[Math.floor(rnd() * USERS.length)] as number, 1 + Math.floor(rnd() * Math.max(1, resting))));
          } else {
            const buy = rnd() < 0.5;
            // A narrow spread, so a meaningful share crosses.
            commands.push(place(USERS[Math.floor(rnd() * USERS.length)] as number, buy ? "buy" : "sell",
              usdt(98 + Math.floor(rnd() * 5)), BigInt(1 + Math.floor(rnd() * 6)) * btc(0.05)));
          }
        }
        return { engine, commands, admin: false };
      },
      note: "15% cancellations, the rest placements around a narrow spread.",
    }));
  }

  // ── 6. Against historical order count, with a small live book ──
  for (const history of [10_000, 100_000]) {
    results.push(runScenario({
      name: `placement with ${history.toLocaleString()} historical orders`,
      config: { historicalOrders: history, commands: 2_000 },
      seed: SEED,
      build: () => {
        const engine = new ExchangeEngine(MARKET);
        for (const u of USERS) {
          engine.executeAdmin(credit(u, "BTC", btc(500_000)));
          engine.executeAdmin(credit(u, "USDT", usdt(50_000_000)));
        }
        // Build history by placing and cancelling, so the orders are stored
        // but not resting. Setup, not timed.
        for (let i = 0; i < history; i++) {
          engine.execute(place(1, "buy", usdt(80), btc(0.05)));
          engine.execute(cancel(1, i + 1));
        }
        const rnd = makeRandom(SEED + 3);
        const commands: Raw[] = [];
        for (let i = 0; i < 2_000; i++) {
          const buy = rnd() < 0.5;
          commands.push(place(2, buy ? "buy" : "sell",
            usdt(buy ? 100 - 1 - Math.floor(rnd() * 20) : 100 + 1 + Math.floor(rnd() * 20)), btc(0.05)));
        }
        return { engine, commands, admin: false };
      },
      note: "Orders accumulate in OrderStore but not in the book.",
    }));
  }

  // ── 7. Administrative credit ──
  results.push(runScenario({
    name: "administrative credit",
    config: { commands: N },
    seed: SEED,
    build: () => {
      const engine = new ExchangeEngine(MARKET);
      const commands: Raw[] = [];
      for (let i = 0; i < N; i++) commands.push(credit(1 + (i % 50), "USDT", usdt(1)));
      return { engine, commands, admin: true };
    },
  }));

  // ── 8. Rejected commands, to price the refusal path ──
  results.push(runScenario({
    name: "rejected placement (insufficient balance)",
    config: { commands: N },
    seed: SEED,
    build: () => {
      const engine = new ExchangeEngine(MARKET);
      engine.executeAdmin(credit(1, "USDT", usdt(1)));
      const commands: Raw[] = [];
      for (let i = 0; i < N; i++) commands.push(place(1, "buy", usdt(100), btc(1)));
      return { engine, commands, admin: false };
    },
    note: "Every command is refused, so this is the cost of saying no.",
  }));

  return results;
}

export function reportEngineLine(r: EngineBenchmarkResult): string {
  const s = r.stats;
  return `  ${r.name.padEnd(44)} ${formatNs(s.p50Ns).padStart(9)}  p99 ${formatNs(s.p99Ns).padStart(9)}  `
    + `${Math.round(r.attemptedPerSecond).toLocaleString().padStart(9)} cmd/s  `
    + `${Math.round(r.tradesPerSecond).toLocaleString().padStart(8)} trades/s`;
}
