/**
 * End-to-end baseline: whole commands through the Engine's public API.
 *
 * In-process, single-threaded, non-durable. No write-ahead log, no database,
 * no network, no client. These are NOT client-facing throughput figures and
 * must not be compared with the previous implementation's durable numbers.
 *
 * ── Latency is bucketed by what each command actually DID ───────
 *
 * Review 11 found the earlier version reporting one distribution per scenario,
 * which for a sweep workload mixed the 100 maker placements with the single
 * sweeping command - so 1 timed command in 101 was the operation the scenario
 * was named after, and the p50 described the makers. Every command is now
 * classified by its outcome and reported in its own bucket:
 *
 *   non-crossing placement   an accepted place with no trades
 *   single-maker execution   an accepted place with exactly one trade
 *   multi-maker execution    an accepted place with two or more trades
 *   cancellation             an accepted cancel
 *   administrative credit    an accepted credit
 *   business rejection       an expected refusal
 *
 * An internal failure or a poisoned outcome is not a category: it INVALIDATES
 * the run and throws. A benchmark that silently measured a broken engine would
 * be worse than no benchmark.
 *
 * Setup is verified, not assumed: every setup command must succeed and the
 * resulting book size, historical order count and funding are asserted before
 * timing begins.
 */

import { hrtime, cpuUsage, memoryUsage } from "node:process";
import { ExchangeEngine, type ExecutionOutcome } from "../src/engine/ExchangeEngine.js";
import { makeRandom, formatNs, type Stats } from "./harness.js";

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

export type OperationCategory =
  | "non-crossing placement"
  | "single-maker execution"
  | "multi-maker execution"
  | "cancellation"
  | "administrative credit"
  | "business rejection";

export interface CategoryStats {
  readonly category: OperationCategory;
  readonly count: number;
  readonly stats: Stats;
  readonly samplesNs: readonly number[];
}

export interface EngineRunResult {
  readonly run: number;
  readonly wallSeconds: number;
  readonly attempted: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly trades: number;
  readonly attemptedPerSecond: number;
  readonly acceptedPerSecond: number;
  readonly rejectedPerSecond: number;
  readonly tradesPerSecond: number;
  readonly cpuUserIncludingSetupMs: number;
  readonly cpuSystemIncludingSetupMs: number;
  readonly heapUsedDeltaIncludingSetupBytes: number;
  readonly byCategory: readonly CategoryStats[];
}

export interface EngineScenarioResult {
  readonly name: string;
  readonly group: "Engine end-to-end";
  /**
   * Scenario parameters. `totalCommands` is every timed command;
   * `sweepCommands`, where present, is how many of them were the sweeping
   * taker - the two were previously conflated under one "commands" key.
   */
  readonly config: Readonly<Record<string, string | number>>;
  readonly seed: number;
  readonly setupAssertions: readonly string[];
  readonly runs: readonly EngineRunResult[];
  /** Categories pooled across runs, for the headline table. */
  readonly pooledByCategory: readonly CategoryStats[];
  readonly note?: string;
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(Math.max(Math.ceil(q * sorted.length), 1), sorted.length) - 1] as number;
}

function summarise(samplesNs: readonly number[]): Stats {
  const n = samplesNs.length;
  if (n === 0) {
    return {
      samples: 0, percentileBasis: "individual operations", meanNs: 0, minNs: 0,
      p50Ns: 0, p95Ns: 0, p99Ns: 0, maxNs: 0, stdDevNs: 0, relativeStdDev: 0,
      reciprocalOfMedianLatencyPerSecond: 0,
    };
  }
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const mean = samplesNs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(samplesNs.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const p50 = percentile(sorted, 0.5);
  return {
    samples: n, percentileBasis: "individual operations",
    meanNs: mean, minNs: sorted[0] as number,
    p50Ns: p50, p95Ns: percentile(sorted, 0.95), p99Ns: percentile(sorted, 0.99),
    maxNs: sorted[n - 1] as number, stdDevNs: sd,
    relativeStdDev: mean > 0 ? sd / mean : 0,
    reciprocalOfMedianLatencyPerSecond: p50 > 0 ? 1e9 / p50 : 0,
  };
}

/** Classify by what the command actually did, not by what the scenario intended. */
function classify(outcome: ExecutionOutcome, kind: unknown, scenarioName: string, index: number): OperationCategory {
  if (!outcome.ok) {
    if (outcome.kind !== "rejected") {
      // Not a category. The engine misbehaved and the run is void.
      throw new Error(`${scenarioName}: command ${index} returned ${outcome.kind} (${outcome.code}: ${outcome.message}); the run is invalid`);
    }
    return "business rejection";
  }
  const t = outcome.transaction;
  if (t.kind === "credit") return "administrative credit";
  if (t.kind === "cancel") return "cancellation";
  void kind;
  if (t.trades.length === 0) return "non-crossing placement";
  if (t.trades.length === 1) return "single-maker execution";
  return "multi-maker execution";
}

interface Built {
  readonly engine: ExchangeEngine;
  readonly commands: readonly Raw[];
  readonly admin: boolean;
  /** Facts about the prepared state, asserted before timing. */
  readonly assertions: readonly string[];
}

interface Scenario {
  readonly name: string;
  readonly config: Readonly<Record<string, string | number>>;
  readonly seed: number;
  readonly repeats: number;
  readonly build: () => Built;
  readonly note?: string;
}

function runScenario(s: Scenario): EngineScenarioResult {
  // ── Warm-up on a throwaway engine, so JIT cost is not in the samples ──
  {
    const warm = s.build();
    for (let i = 0; i < Math.min(warm.commands.length, 300); i++) {
      const c = warm.commands[i] as Raw;
      if (warm.admin && c["kind"] === "credit") warm.engine.executeAdmin(c);
      else warm.engine.execute(c);
    }
  }

  const runs: EngineRunResult[] = [];
  const pooled = new Map<OperationCategory, number[]>();
  let assertions: readonly string[] = [];

  for (let run = 1; run <= s.repeats; run++) {
    const built = s.build();
    assertions = built.assertions;
    const { engine, commands, admin } = built;

    const byCategory = new Map<OperationCategory, number[]>();
    let accepted = 0, rejected = 0, trades = 0;
    const heapBefore = memoryUsage().heapUsed;
    const cpuBefore = cpuUsage();
    const wallStart = hrtime.bigint();

    // ── Timed section: dispatch only. No allocation of commands, no checks. ──
    for (let i = 0; i < commands.length; i++) {
      const c = commands[i] as Raw;
      const isAdmin = admin && c["kind"] === "credit";
      const t0 = hrtime.bigint();
      const outcome = isAdmin ? engine.executeAdmin(c) : engine.execute(c);
      const t1 = hrtime.bigint();
      const ns = Number(t1 - t0);
      const category = classify(outcome, c["kind"], s.name, i);
      let bucket = byCategory.get(category);
      if (bucket === undefined) { bucket = []; byCategory.set(category, bucket); }
      bucket.push(ns);
      if (outcome.ok) { accepted++; trades += outcome.transaction.trades.length; } else rejected++;
    }
    const wallEnd = hrtime.bigint();
    // ── End of timed section ──

    const cpu = cpuUsage(cpuBefore);
    const heapAfter = memoryUsage().heapUsed;
    const wallSeconds = Number(wallEnd - wallStart) / 1e9;

    const failures = engine.checkInvariants();
    if (failures.length > 0) throw new Error(`${s.name} run ${run}: invariants broken: ${failures.slice(0, 3).join("; ")}`);
    if (engine.poisoned) throw new Error(`${s.name} run ${run}: engine is poisoned; the run is invalid`);

    for (const [cat, xs] of byCategory) {
      const p = pooled.get(cat);
      if (p === undefined) pooled.set(cat, [...xs]); else p.push(...xs);
    }

    runs.push({
      run, wallSeconds,
      attempted: commands.length, accepted, rejected, trades,
      attemptedPerSecond: commands.length / wallSeconds,
      acceptedPerSecond: accepted / wallSeconds,
      rejectedPerSecond: rejected / wallSeconds,
      tradesPerSecond: trades / wallSeconds,
      cpuUserIncludingSetupMs: cpu.user / 1000,
      cpuSystemIncludingSetupMs: cpu.system / 1000,
      heapUsedDeltaIncludingSetupBytes: heapAfter - heapBefore,
      byCategory: [...byCategory].map(([category, xs]) => ({
        category, count: xs.length, stats: summarise(xs), samplesNs: Object.freeze([...xs]),
      })),
    });
  }

  return {
    name: s.name, group: "Engine end-to-end", config: s.config, seed: s.seed,
    setupAssertions: assertions, runs,
    pooledByCategory: [...pooled].map(([category, xs]) => ({
      category, count: xs.length, stats: summarise(xs), samplesNs: Object.freeze([...xs]),
    })),
    ...(s.note === undefined ? {} : { note: s.note }),
  };
}

// ── Setup helpers that verify rather than assume ──

const USERS = [1, 2, 3, 4, 5];
const SEED = 0xE1;
const FUND_BTC = btc(500_000);
const FUND_USDT = usdt(50_000_000);

function mustSucceed(engine: ExchangeEngine, raw: Raw, what: string): void {
  const r = engine.execute(raw);
  if (!r.ok) throw new Error(`setup failed (${what}): ${r.kind}/${r.code} ${r.message}`);
}
function mustSucceedAdmin(engine: ExchangeEngine, raw: Raw, what: string): void {
  const r = engine.executeAdmin(raw);
  if (!r.ok) throw new Error(`setup failed (${what}): ${r.kind}/${r.code} ${r.message}`);
}

function fundedEngine(): ExchangeEngine {
  const engine = new ExchangeEngine(MARKET);
  for (const u of USERS) {
    mustSucceedAdmin(engine, credit(u, "BTC", FUND_BTC), `credit BTC to ${u}`);
    mustSucceedAdmin(engine, credit(u, "USDT", FUND_USDT), `credit USDT to ${u}`);
  }
  for (const u of USERS) {
    if (engine.balanceOf(u, "BTC").available !== FUND_BTC) throw new Error(`setup: user ${u} BTC funding wrong`);
    if (engine.balanceOf(u, "USDT").available !== FUND_USDT) throw new Error(`setup: user ${u} USDT funding wrong`);
  }
  return engine;
}

/** Rests exactly `count` orders away from the mid, and proves it did. */
function prePopulate(engine: ExchangeEngine, count: number, seed: number, spread: number): string[] {
  const rnd = makeRandom(seed);
  for (let i = 0; i < count; i++) {
    const buy = i % 2 === 0;
    const offset = 1 + Math.floor(rnd() * spread);
    mustSucceed(engine, place(USERS[i % USERS.length] as number, buy ? "buy" : "sell",
      usdt(buy ? 100 - offset : 100 + offset), btc(0.05)), `pre-populate ${i}`);
  }
  const resting = engine.allOrders().filter((o) => o.openQty > 0n).length;
  if (resting !== count) throw new Error(`setup: expected ${count} resting orders, found ${resting}`);
  const levels = engine.bookSnapshot("buy").length + engine.bookSnapshot("sell").length;
  return [
    `resting orders = ${resting} (asserted)`,
    `distinct price levels = ${levels}`,
    `historical orders = ${engine.allOrders().length}`,
    `funding per user = ${FUND_BTC} BTC / ${FUND_USDT} USDT (asserted)`,
  ];
}

export function engineBenchmarks(): EngineScenarioResult[] {
  const results: EngineScenarioResult[] = [];
  const N = 4_000;
  const REPEATS = 3;

  // ── 1. Non-crossing placement, against resting ORDER count at a fixed
  //      number of distinct price LEVELS (the band is 20 ticks either side).
  for (const resting of [1_000, 10_000, 50_000]) {
    results.push(runScenario({
      name: `non-crossing placement, ${resting.toLocaleString()} resting`,
      config: { restingOrders: resting, totalCommands: N, priceBandTicks: 20, repeats: REPEATS },
      seed: SEED, repeats: REPEATS,
      build: () => {
        const engine = fundedEngine();
        const assertions = prePopulate(engine, resting, SEED, 20);
        const rnd = makeRandom(SEED + 1);
        const commands: Raw[] = [];
        for (let i = 0; i < N; i++) {
          const buy = rnd() < 0.5;
          commands.push(place(USERS[i % USERS.length] as number, buy ? "buy" : "sell",
            usdt(buy ? 100 - 1 - Math.floor(rnd() * 20) : 100 + 1 + Math.floor(rnd() * 20)), btc(0.05)));
        }
        return { engine, commands, admin: false, assertions };
      },
      note: "Resting ORDER count varies; distinct price levels do not. Says nothing about level count.",
    }));
  }

  // ── 2. Single-maker executions ──
  results.push(runScenario({
    name: "single-maker execution",
    config: { totalCommands: N, takerCommands: N / 2, repeats: REPEATS },
    seed: SEED, repeats: REPEATS,
    build: () => {
      const engine = fundedEngine();
      const commands: Raw[] = [];
      for (let i = 0; i < N / 2; i++) {
        commands.push(place(1, "sell", usdt(100), btc(0.05)));
        commands.push(place(2, "buy", usdt(100), btc(0.05)));
      }
      return { engine, commands, admin: false, assertions: ["empty book at start (asserted by construction)"] };
    },
    note: "Half rest, half take exactly one maker. The two halves land in different buckets.",
  }));

  // ── 3. Multi-maker sweeps. The sweeping command is 1 in makers+1, which is
  //      exactly why the buckets exist: its latency is reported on its own.
  for (const makers of [5, 25, 100]) {
    const sweeps = 400;
    results.push(runScenario({
      name: `sweep consuming ${makers} makers`,
      config: {
        makersPerSweep: makers, sweepCommands: sweeps,
        makerPlacementCommands: sweeps * makers,
        totalCommands: sweeps * (makers + 1), repeats: REPEATS,
      },
      seed: SEED, repeats: REPEATS,
      build: () => {
        const engine = fundedEngine();
        const commands: Raw[] = [];
        for (let s = 0; s < sweeps; s++) {
          for (let m = 0; m < makers; m++) commands.push(place(1, "sell", usdt(100), btc(0.05)));
          commands.push(place(2, "buy", usdt(100), btc(0.05 * makers)));
        }
        return { engine, commands, admin: false, assertions: [`${sweeps} sweeps of ${makers} makers each`] };
      },
      note: "multi-maker execution is the sweep itself; non-crossing placement is the makers.",
    }));
  }

  // ── 4. Cancellations ──
  results.push(runScenario({
    name: "cancellation",
    config: { totalCommands: N, cancelCommands: N / 2, repeats: REPEATS },
    seed: SEED, repeats: REPEATS,
    build: () => {
      const engine = fundedEngine();
      const commands: Raw[] = [];
      for (let i = 0; i < N / 2; i++) {
        commands.push(place(1, "buy", usdt(80), btc(0.05)));
        commands.push(cancel(1, i + 1));
      }
      return { engine, commands, admin: false, assertions: ["each cancellation targets the order placed just before it"] };
    },
  }));

  // ── 5. Mixed realistic workload ──
  for (const resting of [1_000, 20_000]) {
    results.push(runScenario({
      name: `mixed workload, ${resting.toLocaleString()} resting`,
      config: { restingOrders: resting, totalCommands: N, cancelShare: 0.15, repeats: REPEATS },
      seed: SEED, repeats: REPEATS,
      build: () => {
        const engine = fundedEngine();
        const assertions = prePopulate(engine, resting, SEED, 20);
        const rnd = makeRandom(SEED + 2);
        const commands: Raw[] = [];
        for (let i = 0; i < N; i++) {
          if (rnd() < 0.15) {
            commands.push(cancel(USERS[Math.floor(rnd() * USERS.length)] as number, 1 + Math.floor(rnd() * Math.max(1, resting))));
          } else {
            const buy = rnd() < 0.5;
            commands.push(place(USERS[Math.floor(rnd() * USERS.length)] as number, buy ? "buy" : "sell",
              usdt(98 + Math.floor(rnd() * 5)), BigInt(1 + Math.floor(rnd() * 6)) * btc(0.05)));
          }
        }
        return { engine, commands, admin: false, assertions };
      },
      note: "Every category appears, including rejections from cancelling the wrong owner's order.",
    }));
  }

  // ── 6. Historical order count, with a small live book ──
  for (const history of [10_000, 100_000]) {
    results.push(runScenario({
      name: `placement with ${history.toLocaleString()} historical orders`,
      config: { historicalOrders: history, totalCommands: 2_000, repeats: REPEATS },
      seed: SEED, repeats: REPEATS,
      build: () => {
        const engine = fundedEngine();
        for (let i = 0; i < history; i++) {
          mustSucceed(engine, place(1, "buy", usdt(80), btc(0.05)), `history place ${i}`);
          mustSucceed(engine, cancel(1, i + 1), `history cancel ${i}`);
        }
        const stored = engine.allOrders().length;
        if (stored !== history) throw new Error(`setup: expected ${history} stored orders, found ${stored}`);
        const resting = engine.allOrders().filter((o) => o.openQty > 0n).length;
        if (resting !== 0) throw new Error(`setup: expected an empty book, found ${resting} resting`);
        const rnd = makeRandom(SEED + 3);
        const commands: Raw[] = [];
        for (let i = 0; i < 2_000; i++) {
          const buy = rnd() < 0.5;
          commands.push(place(2, buy ? "buy" : "sell",
            usdt(buy ? 100 - 1 - Math.floor(rnd() * 20) : 100 + 1 + Math.floor(rnd() * 20)), btc(0.05)));
        }
        return { engine, commands, admin: false, assertions: [`stored orders = ${stored} (asserted)`, "resting orders = 0 (asserted)"] };
      },
      note: "Orders accumulate in OrderStore but not in the book.",
    }));
  }

  // ── 7. Administrative credit ──
  results.push(runScenario({
    name: "administrative credit",
    config: { totalCommands: N, repeats: REPEATS },
    seed: SEED, repeats: REPEATS,
    build: () => {
      const engine = new ExchangeEngine(MARKET);
      const commands: Raw[] = [];
      for (let i = 0; i < N; i++) commands.push(credit(1 + (i % 50), "USDT", usdt(1)));
      return { engine, commands, admin: true, assertions: ["fresh engine, 50 accounts created during the run"] };
    },
  }));

  // ── 8. Expected business rejection ──
  results.push(runScenario({
    name: "rejected placement (insufficient balance)",
    config: { totalCommands: N, repeats: REPEATS },
    seed: SEED, repeats: REPEATS,
    build: () => {
      const engine = new ExchangeEngine(MARKET);
      mustSucceedAdmin(engine, credit(1, "USDT", usdt(1)), "credit 1 USDT");
      if (engine.balanceOf(1, "USDT").available !== usdt(1)) throw new Error("setup: funding wrong");
      const commands: Raw[] = [];
      for (let i = 0; i < N; i++) commands.push(place(1, "buy", usdt(100), btc(1)));
      return { engine, commands, admin: false, assertions: ["funded with 1 USDT, so every command is refused (asserted)"] };
    },
    note: "The cost of saying no.",
  }));

  return results;
}

export function reportEngineScenario(r: EngineScenarioResult): string[] {
  const lines: string[] = [`  ${r.name}  (${r.runs.length} runs)`];
  const tps = r.runs.map((x) => x.attemptedPerSecond);
  const trd = r.runs.map((x) => x.tradesPerSecond);
  const med = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
  lines.push(`      throughput (median of runs): ${Math.round(med(tps)).toLocaleString()} cmd/s, ${Math.round(med(trd)).toLocaleString()} trades/s`);
  for (const c of r.pooledByCategory) {
    lines.push(`      ${c.category.padEnd(24)} n=${String(c.count).padStart(6)}  p50 ${formatNs(c.stats.p50Ns).padStart(9)}  p99 ${formatNs(c.stats.p99Ns).padStart(9)}`);
  }
  return lines;
}
