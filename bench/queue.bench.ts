/**
 * Stage C benchmarks: the cost of asynchronous submission.
 *
 * What this measures is the DIFFERENCE between calling the Stage A engine
 * directly and reaching it through the command bus. The matching algorithm is
 * identical in both, so any difference is the submission layer: validation,
 * identity construction, queueing, promise settlement and consumer scheduling.
 *
 * On "concurrent submitters". Node runs one thread. Sixteen submitters here
 * are sixteen logical senders interleaving on one event loop, NOT sixteen
 * cores. They cannot make the engine faster - the engine is a single writer by
 * construction - so more submitters buy queue depth, not throughput. The
 * figures below are reported to show exactly that, not to suggest scaling.
 *
 * Nothing here is durable. No write-ahead log, no database, no network.
 */

import { hrtime } from "node:process";

import { ExchangeEngine } from "../src/engine/ExchangeEngine.js";
import { CommandBus, type ExecutionSample, type SubmissionOutcome } from "../src/queue/CommandBus.js";
import { type Stats, summarise } from "./harness.js";

const MARKET = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
} as const;

const USDT = (n: number): bigint => BigInt(Math.round(n * 1e6));
const BTC = (n: number): bigint => BigInt(Math.round(n * 1e8));
const FUNDING = USDT(500_000_000);

/** Rates reported separately, because they count different things. */
export interface Rates {
  /** Every call to submit(), duplicates and refusals included. */
  readonly attemptedSubmissionsPerSecond: number;
  /** Commands the engine actually processed. A cached retry is NOT one of these. */
  readonly uniqueExecutionsPerSecond: number;
  readonly acceptedPerSecond: number;
  readonly rejectedPerSecond: number;
  readonly refusedPerSecond: number;
  readonly duplicatesServedPerSecond: number;
  readonly tradesPerSecond: number;
}

export interface QueueResult {
  readonly name: string;
  readonly what: string;
  readonly submitters: number;
  readonly commands: number;
  readonly wallClockMs: number;
  readonly rates: Rates;
  readonly counts: Record<string, number>;
  /** Admission to the start of the engine call. */
  readonly queueWait: Stats | null;
  /** The engine call alone. */
  readonly engineService: Stats | null;
  /** Admission to the engine returning. Not the caller's full latency. */
  readonly admissionToCompletion: Stats | null;
  readonly highWaterQueueDepth: number;
  readonly note?: string;
}

/**
 * One configuration measured several times.
 *
 * The Stage A benchmarks established a run-to-run throughput spread of 10-90%
 * on this container, so a single run cannot distinguish a real difference from
 * scheduling noise: the first draft of this benchmark showed the one-submitter
 * overhead as 20% in one run and 1% in the next. Every configuration is
 * therefore repeated and reported as a median with its observed range; a
 * difference smaller than the ranges overlap is not a finding.
 */
export interface Aggregate {
  readonly name: string;
  readonly what: string;
  readonly submitters: number;
  readonly repeats: number;
  readonly medianWallClockMs: number;
  readonly minWallClockMs: number;
  readonly maxWallClockMs: number;
  readonly medianAttemptedPerSecond: number;
  readonly medianUniqueExecutionsPerSecond: number;
  readonly minUniqueExecutionsPerSecond: number;
  readonly maxUniqueExecutionsPerSecond: number;
  readonly medianAcceptedPerSecond: number;
  readonly medianRejectedPerSecond: number;
  readonly medianRefusedPerSecond: number;
  readonly medianDuplicatesServedPerSecond: number;
  readonly medianTradesPerSecond: number;
  readonly medianEngineServiceP50Ns: number | null;
  readonly medianQueueWaitP50Ns: number | null;
  readonly medianQueueWaitP99Ns: number | null;
  readonly maxHighWaterQueueDepth: number;
  readonly runs: readonly QueueResult[];
  readonly note?: string;
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

function aggregate(runs: readonly QueueResult[]): Aggregate {
  const first = runs[0] as QueueResult;
  const exec = runs.map((r) => r.rates.uniqueExecutionsPerSecond);
  const wall = runs.map((r) => r.wallClockMs);
  const svc = runs.map((r) => r.engineService?.p50Ns).filter((x): x is number => x !== undefined);
  const qw = runs.map((r) => r.queueWait?.p50Ns).filter((x): x is number => x !== undefined);
  const qw99 = runs.map((r) => r.queueWait?.p99Ns).filter((x): x is number => x !== undefined);
  const result: Aggregate = {
    name: first.name, what: first.what, submitters: first.submitters, repeats: runs.length,
    medianWallClockMs: median(wall), minWallClockMs: Math.min(...wall), maxWallClockMs: Math.max(...wall),
    medianAttemptedPerSecond: median(runs.map((r) => r.rates.attemptedSubmissionsPerSecond)),
    medianUniqueExecutionsPerSecond: median(exec),
    minUniqueExecutionsPerSecond: Math.min(...exec), maxUniqueExecutionsPerSecond: Math.max(...exec),
    medianAcceptedPerSecond: median(runs.map((r) => r.rates.acceptedPerSecond)),
    medianRejectedPerSecond: median(runs.map((r) => r.rates.rejectedPerSecond)),
    medianRefusedPerSecond: median(runs.map((r) => r.rates.refusedPerSecond)),
    medianDuplicatesServedPerSecond: median(runs.map((r) => r.rates.duplicatesServedPerSecond)),
    medianTradesPerSecond: median(runs.map((r) => r.rates.tradesPerSecond)),
    medianEngineServiceP50Ns: svc.length > 0 ? median(svc) : null,
    medianQueueWaitP50Ns: qw.length > 0 ? median(qw) : null,
    medianQueueWaitP99Ns: qw99.length > 0 ? median(qw99) : null,
    maxHighWaterQueueDepth: Math.max(...runs.map((r) => r.highWaterQueueDepth)),
    runs,
  };
  return first.note === undefined ? result : { ...result, note: first.note };
}

async function repeat(times: number, make: () => Promise<QueueResult>): Promise<Aggregate> {
  const runs: QueueResult[] = [];
  for (let i = 0; i < times; i++) runs.push(await make());
  return aggregate(runs);
}

function place(userId: number, side: string, price: bigint, quantity: bigint): Record<string, unknown> {
  return { kind: "place", userId, side, price: price.toString(), quantity: quantity.toString() };
}

function rates(counts: Record<string, number>, ms: number): Rates {
  const per = (n: number): number => (ms === 0 ? 0 : (n * 1000) / ms);
  return {
    attemptedSubmissionsPerSecond: per(counts["attempted"] ?? 0),
    uniqueExecutionsPerSecond: per(counts["executed"] ?? 0),
    acceptedPerSecond: per(counts["accepted"] ?? 0),
    rejectedPerSecond: per(counts["rejected"] ?? 0),
    refusedPerSecond: per(counts["queue-full"] ?? 0),
    duplicatesServedPerSecond: per(counts["duplicatesServed"] ?? 0),
    tradesPerSecond: per(counts["trades"] ?? 0),
  };
}

function collector(): { samples: ExecutionSample[]; observe: (s: ExecutionSample) => void } {
  const samples: ExecutionSample[] = [];
  return { samples, observe: (s) => { samples.push(s); } };
}

function timings(samples: readonly ExecutionSample[]): Pick<QueueResult, "queueWait" | "engineService" | "admissionToCompletion"> {
  if (samples.length === 0) return { queueWait: null, engineService: null, admissionToCompletion: null };
  const ns = (a: bigint, b: bigint): number => Number(b - a);
  return {
    queueWait: summarise(samples.map((s) => ns(s.admittedAt, s.startedAt)), "individual operations"),
    engineService: summarise(samples.map((s) => ns(s.startedAt, s.finishedAt)), "individual operations"),
    admissionToCompletion: summarise(samples.map((s) => ns(s.admittedAt, s.finishedAt)), "individual operations"),
  };
}

/** A fresh engine funded for one user, with no resting book. */
async function fresh(options: ConstructorParameters<typeof CommandBus>[1] = {}): Promise<CommandBus> {
  const bus = new CommandBus(new ExchangeEngine(MARKET), options);
  for (let u = 1; u <= 20; u++) {
    await bus.submitAdmin({ command: { kind: "credit", userId: u, asset: "USDT", amount: FUNDING.toString() } });
    await bus.submitAdmin({ command: { kind: "credit", userId: u, asset: "BTC", amount: BTC(1_000_000).toString() } });
  }
  return bus;
}

// ─────────────────────────────────────────────────────────────────────────
// 1. The baseline: Stage A called directly, no bus.
// ─────────────────────────────────────────────────────────────────────────

function directBaseline(commands: number): QueueResult {
  const engine = new ExchangeEngine(MARKET);
  for (let u = 1; u <= 20; u++) {
    engine.executeAdmin({ kind: "credit", userId: u, asset: "USDT", amount: FUNDING.toString() });
  }
  const samples: number[] = [];
  let accepted = 0, rejected = 0;
  const t0 = hrtime.bigint();
  for (let i = 0; i < commands; i++) {
    const a = hrtime.bigint();
    const r = engine.execute(place(1, "buy", USDT(10 + (i % 80)), BTC(0.05)));
    samples.push(Number(hrtime.bigint() - a));
    if (r.ok) accepted++; else rejected++;
  }
  const ms = Number(hrtime.bigint() - t0) / 1e6;
  const counts = { attempted: commands, executed: commands, accepted, rejected, trades: 0, duplicatesServed: 0 };
  return {
    name: "direct-stage-a", what: "ExchangeEngine.execute called directly, no queue, no promise",
    submitters: 0, commands, wallClockMs: ms, rates: rates(counts, ms), counts,
    queueWait: null,
    engineService: summarise(samples, "individual operations"),
    admissionToCompletion: null,
    highWaterQueueDepth: 0,
    note: "The reference point. Every bus figure below includes this work plus the submission layer.",
  };
}

// ─────────────────────────────────────────────────────────────────────────
// 2. Through the bus, varying the number of logical submitters.
// ─────────────────────────────────────────────────────────────────────────

async function throughBus(
  name: string, what: string, submitters: number, commands: number,
  make: (i: number) => { command: Record<string, unknown>; idempotencyKey?: string },
  options: ConstructorParameters<typeof CommandBus>[1] = {},
  observe = true,
): Promise<QueueResult> {
  const c = collector();
  const bus = await fresh({ queueCapacity: 8192, ...options, ...(observe ? { observer: c.observe } : {}) });
  const before = bus.stats;
  c.samples.length = 0;

  const counts: Record<string, number> = {
    attempted: 0, accepted: 0, rejected: 0, "queue-full": 0, "idempotency-conflict": 0,
    internal: 0, poisoned: 0, invalid: 0, "registry-full": 0, "shutting-down": 0, trades: 0,
  };
  const tally = (r: SubmissionOutcome): void => {
    counts["attempted"] = (counts["attempted"] ?? 0) + 1;
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if (r.status === "accepted") counts["trades"] = (counts["trades"] ?? 0) + r.transaction.trades.length;
  };

  // Each submitter keeps exactly one submission outstanding, so `submitters`
  // is the offered concurrency rather than a thread count.
  const perSubmitter = Math.floor(commands / submitters);
  const t0 = hrtime.bigint();
  await Promise.all(Array.from({ length: submitters }, async (_unused, s) => {
    for (let i = 0; i < perSubmitter; i++) tally(await bus.submit(make(s * perSubmitter + i)));
  }));
  const ms = Number(hrtime.bigint() - t0) / 1e6;

  const after = bus.stats;
  counts["executed"] = after.executed - before.executed;
  counts["duplicatesServed"] = after.duplicatesServed - before.duplicatesServed;
  const invariants = bus.checkInvariants();
  if (invariants.length > 0) throw new Error(`${name}: invariants broken: ${invariants.join(", ")}`);

  return {
    name, what, submitters, commands: perSubmitter * submitters, wallClockMs: ms,
    rates: rates(counts, ms), counts, ...timings(c.samples),
    highWaterQueueDepth: after.highWaterQueueDepth,
  };
}

/**
 * A burst: every submission fired without awaiting the previous one, so the
 * queue actually fills.
 *
 * The awaiting runner above cannot test backpressure. Each of its submitters
 * holds one outstanding submission, so the queue never exceeds the submitter
 * count - with 64 submitters against a queue of 64 nothing is ever refused,
 * and the first version of this benchmark "measured" backpressure that never
 * occurred. Depth comes from pipelining, not from submitter count.
 */
async function burst(
  name: string, what: string, commands: number, capacity: number,
  make: (i: number) => { command: Record<string, unknown>; idempotencyKey?: string },
  options: ConstructorParameters<typeof CommandBus>[1] = {},
): Promise<QueueResult> {
  const c = collector();
  const bus = await fresh({ ...options, queueCapacity: capacity, observer: c.observe });
  const before = bus.stats;
  c.samples.length = 0;

  const counts: Record<string, number> = { attempted: 0, trades: 0 };
  const t0 = hrtime.bigint();
  const pending: Promise<SubmissionOutcome>[] = [];
  for (let i = 0; i < commands; i++) pending.push(bus.submit(make(i)));
  for (const r of await Promise.all(pending)) {
    counts["attempted"] = (counts["attempted"] ?? 0) + 1;
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if (r.status === "accepted") counts["trades"] = (counts["trades"] ?? 0) + r.transaction.trades.length;
  }
  const ms = Number(hrtime.bigint() - t0) / 1e6;

  const after = bus.stats;
  counts["executed"] = after.executed - before.executed;
  counts["duplicatesServed"] = after.duplicatesServed - before.duplicatesServed;
  const invariants = bus.checkInvariants();
  if (invariants.length > 0) throw new Error(`${name}: invariants broken: ${invariants.join(", ")}`);

  return {
    name, what, submitters: commands, commands, wallClockMs: ms,
    rates: rates(counts, ms), counts, ...timings(c.samples),
    highWaterQueueDepth: after.highWaterQueueDepth,
    note: `offered ${commands} into a queue of ${capacity}; ${counts["queue-full"] ?? 0} refused`,
  };
}

/**
 * What the submission layer costs, measured by PAIRED interleaving.
 *
 * Comparing a block of direct runs with a block of bus runs does not work on
 * this container: the run-to-run spread is wide enough that the two sets of
 * ranges overlap completely, and the medians alone cannot separate a real
 * overhead from slow drift in the container's available CPU. Alternating the
 * two within the same process cancels drift that is common to both, so the
 * per-pair DIFFERENCE is measurable even when neither absolute figure is.
 *
 * Both arms execute the identical command sequence against a freshly funded
 * engine, so the matching work is the same and what remains is validation,
 * identity, queueing, promise settlement and consumer scheduling.
 */
export interface PairedOverhead {
  readonly name: string;
  /**
   * With one submitter every command waits its own macrotask, so the figure is
   * the worst case: per-command scheduling is paid in full and amortised over
   * nothing. With several submitters the consumer drains a batch per scheduled
   * turn, so the difference between the two arms isolates how much of the
   * overhead is scheduling rather than bus work.
   */
  readonly submitters: number;
  readonly pairs: number;
  readonly commandsPerArm: number;
  readonly medianDirectMs: number;
  readonly medianBusMs: number;
  readonly medianDifferenceMs: number;
  readonly medianOverheadPercent: number;
  readonly medianPerCommandOverheadNs: number;
  /** How many pairs had the bus arm slower. A real overhead shows near all of them. */
  readonly pairsBusSlower: number;
  readonly differencesMs: readonly number[];
}

async function pairedOverhead(pairs: number, commandsPerArm: number, submitters = 1): Promise<PairedOverhead> {
  const cmd = (i: number): Record<string, unknown> =>
    place(1 + (i % 20), "buy", USDT(10 + (i % 80)), BTC(0.05));

  const directArm = (): number => {
    const engine = new ExchangeEngine(MARKET);
    for (let u = 1; u <= 20; u++) {
      engine.executeAdmin({ kind: "credit", userId: u, asset: "USDT", amount: FUNDING.toString() });
    }
    const t = hrtime.bigint();
    for (let i = 0; i < commandsPerArm; i++) engine.execute(cmd(i));
    return Number(hrtime.bigint() - t) / 1e6;
  };

  const busArm = async (): Promise<number> => {
    const bus = await fresh({ queueCapacity: 8192 });
    const per = Math.floor(commandsPerArm / submitters);
    const t = hrtime.bigint();
    await Promise.all(Array.from({ length: submitters }, async (_u, sub) => {
      for (let i = 0; i < per; i++) await bus.submit({ command: cmd(sub * per + i) });
    }));
    return Number(hrtime.bigint() - t) / 1e6;
  };

  const differences: number[] = [];
  const directs: number[] = [];
  const buses: number[] = [];
  for (let p = 0; p < pairs; p++) {
    // Alternate the order within each pair so neither arm consistently
    // benefits from a warmer or colder moment.
    if (p % 2 === 0) {
      const d = directArm(); const b = await busArm();
      directs.push(d); buses.push(b); differences.push(b - d);
    } else {
      const b = await busArm(); const d = directArm();
      directs.push(d); buses.push(b); differences.push(b - d);
    }
  }

  const md = median(directs), mb = median(buses), diff = median(differences);
  return {
    name: `paired-direct-versus-bus-${submitters}-submitter${submitters === 1 ? "" : "s"}`,
    submitters, pairs, commandsPerArm,
    medianDirectMs: md, medianBusMs: mb, medianDifferenceMs: diff,
    medianOverheadPercent: (diff / md) * 100,
    medianPerCommandOverheadNs: (diff * 1e6) / commandsPerArm,
    pairsBusSlower: differences.filter((x) => x > 0).length,
    differencesMs: differences,
  };
}

// ─────────────────────────────────────────────────────────────────────────

export async function runQueueBenchmarks(repeats = 5): Promise<{ results: Aggregate[]; paired: PairedOverhead[]; limitations: string[] }> {
  const results: Aggregate[] = [];
  const N = 20_000;
  const NONCROSSING = (i: number): { command: Record<string, unknown> } =>
    ({ command: place(1 + (i % 20), "buy", USDT(10 + (i % 80)), BTC(0.05)) });

  results.push(await repeat(repeats, async () => directBaseline(N)));

  // Submitter counts. The engine is a single writer, so this tests whether
  // added concurrency COSTS anything, not whether it buys anything.
  for (const sub of [1, 2, 4, 8, 16, 32, 64]) {
    results.push(await repeat(repeats, () => throughBus(
      `bus-noncrossing-${sub}-submitters`,
      `${sub} logical submitter(s), each one outstanding submission, non-crossing placements`,
      sub, N, NONCROSSING,
    )));
  }

  // The instrumentation's own cost, measured rather than assumed.
  results.push(await repeat(repeats, () => throughBus(
    "bus-noncrossing-8-submitters-unobserved",
    "identical to the 8-submitter run with the timing observer removed",
    8, N, NONCROSSING, {}, false,
  )));

  // Idempotency overhead: the same workload, every command keyed uniquely.
  results.push(await repeat(repeats, () => throughBus(
    "bus-noncrossing-8-submitters-keyed",
    "identical workload with a unique idempotency key on every submission",
    8, N, (i) => ({ ...NONCROSSING(i), idempotencyKey: `k-${i}` }),
    { idempotencyCapacity: 64_000 },
  )));

  // Duplicate workload. A cached retry is counted as a duplicate served,
  // never as an execution.
  results.push(await repeat(repeats, () => throughBus(
    "bus-duplicates-8-submitters",
    "every submission repeats one of 64 keys, so almost all are cached retries",
    8, N, (i) => ({ command: place(1, "buy", USDT(50), BTC(0.05)), idempotencyKey: `dup-${i % 64}` }),
    { idempotencyCapacity: 1_024 },
  )));

  // Mixed workload: crossing, non-crossing, cancellations and rejections.
  results.push(await repeat(repeats, () => throughBus(
    "bus-mixed-8-submitters",
    "placements that cross, placements that rest, cancellations and unaffordable orders",
    8, N, (i) => {
      const r = i % 10;
      if (r < 5) return { command: place(1 + (i % 20), i % 2 === 0 ? "buy" : "sell", USDT(100), BTC(0.05)) };
      if (r < 8) return { command: place(1 + (i % 20), "buy", USDT(10 + (i % 40)), BTC(0.05)) };
      if (r === 8) return { command: { kind: "cancel", userId: 1 + (i % 20), orderId: 1 + (i % 500) } };
      return { command: place(1 + (i % 20), "buy", USDT(1e6), BTC(900_000)) };
    },
  )));

  // Backpressure, for real: the whole burst fired without awaiting.
  for (const cap of [64, 1_024, 8_192, 32_768]) {
    results.push(await repeat(repeats, () => burst(
      `burst-${N}-into-capacity-${cap}`,
      `${N} submissions fired without awaiting, into a queue of ${cap}`,
      N, cap, NONCROSSING,
    )));
  }

  // Yield policy: what the consumer's yield interval costs.
  for (const y of [1, 8, 32, 256]) {
    results.push(await repeat(repeats, () => throughBus(
      `bus-yield-every-${y}`,
      `8 submitters with the consumer yielding every ${y} command(s)`,
      8, N, NONCROSSING, { yieldEvery: y },
    )));
  }

  const paired = [
    await pairedOverhead(repeats * 4, 20_000, 1),
    await pairedOverhead(repeats * 4, 20_000, 8),
  ];

  return {
    results, paired,
    limitations: [
      "Node is single-threaded. 'Submitters' are logical senders interleaving on one event loop, not threads or cores. The engine is a single writer by construction, so no submitter count can increase the rate at which commands are matched.",
      "Nothing here is durable. No write-ahead log, no database, no network, no client. These are not client-facing throughput figures and must not be compared with the previous implementation's durable numbers.",
      "attemptedSubmissionsPerSecond counts every call to submit(). uniqueExecutionsPerSecond counts only commands the engine processed. In the duplicate workload the first is far larger than the second BY DESIGN: a cached retry is not another processed order, and treating it as one would inflate the headline figure by whatever duplicate rate the workload happens to have.",
      "queueWait, engineService and admissionToCompletion are measured inside the consumer. They exclude the caller's own promise settlement and the macrotask the submission waits for before any drain begins, so admissionToCompletion is NOT the latency a caller observes. The difference between the direct baseline and a bus run's wall clock is the honest end-to-end cost.",
      "Timing instrumentation takes three hrtime reads per command and is opt-in. Its cost is measured by the *-unobserved run rather than assumed negligible; compare that run's wall clock with the observed 8-submitter run.",
      "The submitter-count comparisons are NOT separable: every configuration's observed range overlaps every other's, so no submitter count is measurably faster or slower than another. This is the expected result for a single writer - more submitters buy queue depth, not throughput - but it is reported as unmeasurable rather than as a confirmed equality.",
      "The cost of the submission layer is taken from the paired result, not from comparing the direct and bus medians, because those ranges overlap too. Alternating the arms within one process cancels drift common to both; the per-pair difference and the fraction of pairs in which the bus arm was slower are the evidence.",
      "Shared virtualised container with 2 vCPUs. Absolute figures are not reproducible elsewhere; the comparisons within one run are the useful part.",
      "Every configuration is repeated and reported as a median with the observed minimum and maximum. Where the ranges of two configurations overlap, the difference between their medians is NOT a measured difference - it is within this container's scheduling noise, which the Stage A work measured at 10-90% run to run.",
      "Queue-wait figures depend on how many commands were already queued, which depends on how fast the submitters ran - a property of the benchmark loop, not of the exchange. High queue wait at high submitter counts means the queue was deep, not that the engine slowed down; engineService shows whether it did.",
      "In the submitter-count runs each submitter keeps exactly one submission outstanding, so the queue cannot exceed the submitter count and NO refusal is possible however small the capacity. Queue depth and backpressure are measured only by the burst runs, which fire every submission without awaiting. An earlier version of this benchmark set a small capacity under awaiting submitters and reported backpressure figures for refusals that never happened.",
      "The mixed workload's cancellations target order ids that may already be filled or cancelled, so a share of them are legitimately rejected. The counts distinguish accepted from rejected; neither is an error.",
    ],
  };
}
