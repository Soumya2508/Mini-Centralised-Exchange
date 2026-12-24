/**
 * Benchmark harness.
 *
 * Two measurement modes, because the operations differ by five orders of
 * magnitude:
 *
 *   "throughput"  - the operation is faster than the clock can resolve, so a
 *                   batch of `inner` iterations is timed as a unit and the
 *                   per-operation cost is derived. Repeated `runs` times; the
 *                   spread across runs is the uncertainty. No per-operation
 *                   percentiles are reported, because none were measured.
 *
 *   "latency"     - the operation is slow enough to time individually, so
 *                   every sample is recorded and p50/p95/p99 are real
 *                   order statistics rather than estimates.
 *
 * Nothing here is a claim about exchange throughput. These measure components
 * in isolation, with no I/O, no network, no durability and no contention.
 */

import { hrtime, memoryUsage, cpuUsage } from "node:process";
import * as os from "node:os";

export interface Environment {
  readonly commit: string;
  readonly nodeVersion: string;
  readonly v8Version: string;
  readonly platform: string;
  readonly arch: string;
  readonly cpuModel: string;
  readonly cpuCount: number;
  readonly totalMemoryGiB: string;
  readonly osRelease: string;
  readonly capturedAt: string;
}

export function captureEnvironment(commit: string): Environment {
  const cpu = os.cpus()[0];
  return {
    commit,
    nodeVersion: process.version,
    v8Version: process.versions.v8 ?? "unknown",
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpu?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryGiB: (os.totalmem() / 2 ** 30).toFixed(1),
    osRelease: os.release(),
    capturedAt: new Date().toISOString(),
  };
}

export interface Stats {
  readonly samples: number;
  /**
   * What each sample is. In latency mode a sample is one operation, so the
   * percentiles are per-operation. In throughput mode a sample is the mean of
   * one timed run of many operations, so the percentiles describe RUN MEANS -
   * they say how stable the measurement is, not how a single operation's tail
   * behaves. Reporting per-operation tails from batch timings would be an
   * invention; the distinction is kept in the data, not just the prose.
   */
  readonly percentileBasis: "individual operations" | "run means";
  readonly meanNs: number;
  readonly minNs: number;
  readonly p50Ns: number;
  readonly p95Ns: number;
  readonly p99Ns: number;
  readonly maxNs: number;
  readonly stdDevNs: number;
  readonly relativeStdDev: number;
  /**
   * 1 / median latency. An ESTIMATE of what throughput would be if operations
   * were the only thing happening, not a measurement of throughput. Compare
   * `measuredThroughputPerSecond` on results that have one.
   */
  readonly reciprocalOfMedianLatencyPerSecond: number;
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  // Nearest-rank. No interpolation: with integer nanosecond samples an
  // interpolated "p99" is a number nothing actually measured.
  const rank = Math.ceil(q * sorted.length);
  const idx = Math.min(Math.max(rank, 1), sorted.length) - 1;
  return sorted[idx] as number;
}

export function summarise(samplesNs: readonly number[], basis: Stats["percentileBasis"]): Stats {
  const n = samplesNs.length;
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const mean = samplesNs.reduce((a, b) => a + b, 0) / n;
  const variance = samplesNs.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const sd = Math.sqrt(variance);
  const p50 = percentile(sorted, 0.5);
  return {
    samples: n,
    percentileBasis: basis,
    meanNs: mean,
    minNs: sorted[0] as number,
    p50Ns: p50,
    p95Ns: percentile(sorted, 0.95),
    p99Ns: percentile(sorted, 0.99),
    maxNs: sorted[n - 1] as number,
    stdDevNs: sd,
    relativeStdDev: mean > 0 ? sd / mean : 0,
    // NOT a measured throughput. This is 1 / median latency, which is what a
    // single operation's cost implies if nothing else ever happened - no
    // interleaving, no amortisation, no queueing. A real throughput figure
    // comes from dividing a command count by wall time, and is reported
    // separately as measuredThroughputPerSecond where it was measured.
    reciprocalOfMedianLatencyPerSecond: p50 > 0 ? 1e9 / p50 : 0,
  };
}

export interface BenchmarkResult {
  readonly name: string;
  readonly group: string;
  readonly mode: "throughput" | "latency";
  readonly config: Readonly<Record<string, string | number>>;
  readonly warmupIterations: number;
  readonly runs: number;
  readonly innerIterations: number;
  /**
   * Wall time for the whole benchmark INCLUDING per-sample setup, which is not
   * timed into the samples themselves. For a benchmark whose setup is
   * expensive this is dominated by setup and says nothing about the operation.
   */
  readonly totalDurationIncludingSetupMs: number;
  readonly cpuUserIncludingSetupMs: number;
  readonly cpuSystemIncludingSetupMs: number;
  /**
   * Heap change across the whole benchmark, setup included. In throughput mode
   * setup allocates state for every sample before timing begins, so this
   * reflects that allocation rather than the operation's own footprint.
   */
  readonly heapUsedDeltaIncludingSetupBytes: number;
  readonly stats: Stats;
  /**
   * Every individual timing, nanoseconds, in the order measured. In latency
   * mode one entry is one operation; in throughput mode one entry is the mean
   * of one timed run. Preserved so the summary above can be re-derived or
   * challenged - a median is a claim, these are the evidence for it.
   */
  readonly samplesNs: readonly number[];
  /**
   * Commands divided by wall time, where that was actually measured. Absent
   * for component benchmarks, which measure one operation in isolation and so
   * have no throughput to report.
   */
  readonly measuredThroughputPerSecond?: number;
  readonly note?: string;
}

export interface BenchmarkSpec<S> {
  readonly name: string;
  readonly group: string;
  readonly mode?: "throughput" | "latency";
  readonly config?: Readonly<Record<string, string | number>>;
  /** Fresh state per measured sample. Its cost is NOT timed. */
  readonly setup: () => S;
  /** The operation under measurement. Return a value to defeat elimination. */
  readonly operation: (state: S) => unknown;
  readonly runs?: number;
  readonly innerIterations?: number;
  readonly warmupIterations?: number;
  readonly note?: string;
}

/** Kept live so V8 cannot discard the operation's result. */
export let sink: unknown;

export function runBenchmark<S>(spec: BenchmarkSpec<S>): BenchmarkResult {
  const mode = spec.mode ?? "throughput";
  const runs = spec.runs ?? (mode === "throughput" ? 15 : 1);
  const inner = spec.innerIterations ?? (mode === "throughput" ? 4_000 : 300);
  const warmup = spec.warmupIterations ?? Math.min(inner, 1_000);

  // ── Warm-up. Discarded: it pays for JIT compilation and shape feedback. ──
  for (let i = 0; i < warmup; i++) sink = spec.operation(spec.setup());

  const samplesNs: number[] = [];
  const heapBefore = memoryUsage().heapUsed;
  const cpuBefore = cpuUsage();
  const wallStart = hrtime.bigint();

  if (mode === "throughput") {
    for (let r = 0; r < runs; r++) {
      const states: S[] = new Array(inner);
      for (let i = 0; i < inner; i++) states[i] = spec.setup();
      const t0 = hrtime.bigint();
      for (let i = 0; i < inner; i++) sink = spec.operation(states[i] as S);
      const t1 = hrtime.bigint();
      samplesNs.push(Number(t1 - t0) / inner);
    }
  } else {
    for (let i = 0; i < inner; i++) {
      const state = spec.setup();
      const t0 = hrtime.bigint();
      sink = spec.operation(state);
      const t1 = hrtime.bigint();
      samplesNs.push(Number(t1 - t0));
    }
  }

  const wallEnd = hrtime.bigint();
  const cpu = cpuUsage(cpuBefore);
  const heapAfter = memoryUsage().heapUsed;

  const result: BenchmarkResult = {
    name: spec.name,
    group: spec.group,
    mode,
    config: spec.config ?? {},
    warmupIterations: warmup,
    runs,
    innerIterations: inner,
    totalDurationIncludingSetupMs: Number(wallEnd - wallStart) / 1e6,
    cpuUserIncludingSetupMs: cpu.user / 1000,
    cpuSystemIncludingSetupMs: cpu.system / 1000,
    heapUsedDeltaIncludingSetupBytes: heapAfter - heapBefore,
    stats: summarise(samplesNs, mode === "latency" ? "individual operations" : "run means"),
    samplesNs: Object.freeze([...samplesNs]),
    ...(spec.note === undefined ? {} : { note: spec.note }),
  };
  return result;
}

export function formatNs(ns: number): string {
  if (ns < 1_000) return `${ns.toFixed(0)} ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(2)} us`;
  return `${(ns / 1_000_000).toFixed(2)} ms`;
}

export function reportLine(r: BenchmarkResult): string {
  const s = r.stats;
  const noisy = s.relativeStdDev > 0.25 ? " !noisy" : "";
  const tail = s.percentileBasis === "individual operations"
    ? `p95 ${formatNs(s.p95Ns)} p99 ${formatNs(s.p99Ns)}`
    : `min ${formatNs(s.minNs)} rsd ${(s.relativeStdDev * 100).toFixed(0)}%`;
  return `  ${r.name.padEnd(48)} ${formatNs(s.p50Ns).padStart(10)}  ${tail}${noisy}`;
}

/** A deterministic 32-bit PRNG, so every run uses the same data. */
export function makeRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;  s >>>= 0;
    return s / 0x1_0000_0000;
  };
}
