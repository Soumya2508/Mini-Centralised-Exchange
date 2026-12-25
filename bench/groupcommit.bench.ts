/**
 * Stage E benchmarks: what sharing a barrier buys.
 *
 * Measured against the corrected Stage D baseline on identical workloads,
 * starting state, runtime and storage. Submission-to-result latency is timed
 * caller-side, which is the figure a client would see; component timings are
 * measured individually and reported separately, because the sum of component
 * medians is not end-to-end latency.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";

import { DurableExchange } from "../src/wal/DurableExchange.js";
import type { DurabilityMode, SubmissionOutcome } from "../src/queue/CommandBus.js";
import { summarise, type Stats } from "./harness.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
} as const;
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
const USERS = [1, 2, 3, 4, 5, 6, 7, 8];

type Req = { command: Record<string, unknown>; idempotencyKey?: string };
const place = (u: number, s: string, p: bigint, q: bigint, k?: string): Req => ({
  command: { kind: "place", userId: u, side: s, price: p.toString(), quantity: q.toString() },
  ...(k === undefined ? {} : { idempotencyKey: k }),
});

export type WorkloadName =
  | "non-crossing" | "crossing" | "mixed" | "multi-maker-sweep" | "rejections" | "duplicates";

export type Submission = "sequential" | "concurrent-8" | "pipelined";

export interface GroupResult {
  readonly mode: DurabilityMode;
  readonly maxBatchSize: number;
  readonly workload: WorkloadName;
  readonly submission: Submission;
  readonly commands: number;
  readonly wallClockMs: number;
  // Rates, each counting a different thing.
  readonly acceptedTransactionsPerSecond: number;
  readonly durableDecisionsPerSecond: number;
  readonly rejectedDecisionsPerSecond: number;
  readonly tradesPerSecond: number;
  readonly walBytesPerSecond: number;
  readonly duplicatesServedPerSecond: number;
  // Batching, as ACHIEVED rather than configured.
  readonly synchronisationsPerSecond: number;
  readonly meanDecisionsPerSynchronisation: number;
  readonly achievedBatchSizes: Readonly<Record<string, number>>;
  readonly flushTriggers: { size: number; queueEmpty: number; age: number; shutdown: number };
  // Latency, caller-side.
  readonly submissionToResult: Stats;
  readonly queueWaitP50Ns: number | null;
  readonly engineServiceP50Ns: number | null;
  readonly timerFirings: number;
  readonly readsRefusedWhileSpeculative: number;
  readonly counts: Record<string, number>;
}

function scratch(name: string): string {
  const d = path.join(os.tmpdir(), `gcbench-${name}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.rmSync(d, { recursive: true, force: true });
  return d;
}

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/** A deterministic workload. Seeded, so runs are comparable. */
function workload(name: WorkloadName, count: number, seed: number): Req[] {
  let s = seed >>> 0;
  const rnd = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
  const out: Req[] = [];
  for (let i = 0; i < count; i++) {
    const u = USERS[Math.floor(rnd() * USERS.length)] as number;
    switch (name) {
      case "non-crossing":
        // Buys far below and sells far above, so nothing ever matches.
        out.push(rnd() < 0.5
          ? place(u, "buy", usdt(10 + Math.floor(rnd() * 40)), btc(0.05))
          : place(u, "sell", usdt(500 + Math.floor(rnd() * 40)), btc(0.05)));
        break;
      case "crossing":
        out.push(place(u, rnd() < 0.5 ? "buy" : "sell", usdt(100), btc(0.05)));
        break;
      case "mixed": {
        const r = rnd();
        if (r < 0.5) out.push(place(u, rnd() < 0.5 ? "buy" : "sell", usdt(100), btc(0.05)));
        else if (r < 0.85) out.push(place(u, "buy", usdt(10 + Math.floor(rnd() * 40)), btc(0.05)));
        else out.push(place(u, "buy", usdt(100), btc(500_000)));          // rejected
        break;
      }
      case "multi-maker-sweep":
        // Makers rest at a spread of prices; every 9th command sweeps them.
        out.push(i % 9 === 8
          ? place(1, "buy", usdt(140), btc(0.4))
          : place(u, "sell", usdt(100 + (i % 8)), btc(0.05)));
        break;
      case "rejections":
        out.push(place(u, "buy", usdt(100), btc(500_000)));               // always unaffordable
        break;
      case "duplicates":
        // One in four is a retry of an earlier key, so cached lookups dominate.
        out.push(place(u, "buy", usdt(10 + (i % 40)), btc(0.05), `dup-${Math.floor(i / 4)}`));
        break;
    }
  }
  return out;
}

export async function measure(
  mode: DurabilityMode, maxBatchSize: number, workloadName: WorkloadName,
  submission: Submission, commands: number, seed: number,
): Promise<GroupResult> {
  const dir = scratch(`${mode}-${maxBatchSize}-${workloadName}`);
  const latencyNs: number[] = [];
  const samples: Array<{ queueWait: number; service: number }> = [];
  const x = DurableExchange.open(dir, MARKET_INPUT, {
    durability: mode, maxBatchSize, maxBatchAgeMs: 1, queueCapacity: 8192,
    observer: (s) => {
      samples.push({ queueWait: Number(s.startedAt - s.admittedAt), service: Number(s.finishedAt - s.startedAt) });
    },
  });

  try {
    for (const u of USERS) {
      await x.submitAdmin({ command: { kind: "credit", userId: u, asset: "USDT", amount: usdt(5_000_000).toString() } });
      await x.submitAdmin({ command: { kind: "credit", userId: u, asset: "BTC", amount: btc(50_000).toString() } });
    }
    const work = workload(workloadName, commands, seed);
    samples.length = 0;
    const bytesBefore = x.walBytes;
    const before = x.stats;

    const counts: Record<string, number> = { accepted: 0, rejected: 0, trades: 0, other: 0 };
    const tally = (r: SubmissionOutcome): void => {
      if (r.status === "accepted") { counts["accepted"] = (counts["accepted"] ?? 0) + 1; counts["trades"] = (counts["trades"] ?? 0) + r.transaction.trades.length; }
      else if (r.status === "rejected") counts["rejected"] = (counts["rejected"] ?? 0) + 1;
      else counts["other"] = (counts["other"] ?? 0) + 1;
    };

    let timerFirings = 0;
    const ticker = setInterval(() => { timerFirings++; }, 2);
    const t0 = hrtime.bigint();

    const timed = async (req: Req): Promise<void> => {
      const a = hrtime.bigint();
      const r = await x.submit(req);
      latencyNs.push(Number(hrtime.bigint() - a));
      tally(r);
    };

    if (submission === "sequential") {
      for (const req of work) await timed(req);
    } else if (submission === "concurrent-8") {
      const per = Math.floor(work.length / 8);
      await Promise.all(Array.from({ length: 8 }, async (_u, s) => {
        for (let i = 0; i < per; i++) await timed(work[s * per + i] as Req);
      }));
    } else {
      // Pipelined: every submission fired without awaiting the previous one.
      await Promise.all(work.map(timed));
    }

    const ms = Number(hrtime.bigint() - t0) / 1e6;
    clearInterval(ticker);

    const after = x.stats;
    const bs = x.batchStats();
    const bytes = x.walBytes - bytesBefore;
    const invariants = x.checkInvariants();
    if (invariants.length > 0) throw new Error(`${mode}/${workloadName}: invariants broken: ${invariants.join(", ")}`);

    const per = (n: number): number => (ms === 0 ? 0 : (n * 1000) / ms);
    const accepted = counts["accepted"] ?? 0;
    const rejected = counts["rejected"] ?? 0;
    const duplicates = after.duplicatesServed - before.duplicatesServed;
    return {
      mode, maxBatchSize, workload: workloadName, submission,
      commands: work.length, wallClockMs: ms,
      acceptedTransactionsPerSecond: per(accepted),
      // Every accepted transaction and every business rejection is recorded.
      // Cached duplicates are NOT: they append nothing.
      durableDecisionsPerSecond: per(accepted + rejected - duplicates > 0 ? accepted + rejected - duplicates : 0),
      rejectedDecisionsPerSecond: per(rejected),
      tradesPerSecond: per(counts["trades"] ?? 0),
      walBytesPerSecond: per(bytes),
      duplicatesServedPerSecond: per(duplicates),
      synchronisationsPerSecond: per(bs.flushes),
      meanDecisionsPerSynchronisation: bs.flushes === 0 ? 0 : bs.decisionsSynchronised / bs.flushes,
      achievedBatchSizes: bs.sizeHistogram,
      flushTriggers: {
        size: bs.flushesBySizeTrigger, queueEmpty: bs.flushesByQueueEmpty,
        age: bs.flushesByAge, shutdown: bs.flushesByShutdown,
      },
      submissionToResult: summarise(latencyNs, "individual operations"),
      queueWaitP50Ns: samples.length > 0 ? median(samples.map((s) => s.queueWait)) : null,
      engineServiceP50Ns: samples.length > 0 ? median(samples.map((s) => s.service)) : null,
      timerFirings,
      readsRefusedWhileSpeculative: bs.readsRefusedWhileSpeculative,
      counts: { ...counts, duplicatesServed: duplicates, flushes: bs.flushes, walBytes: bytes },
    };
  } finally {
    await x.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export interface GroupBenchmarks {
  readonly results: readonly GroupResult[];
  readonly repeats: number;
  readonly commands: number;
  readonly seeds: readonly number[];
  readonly storage: Record<string, string>;
  readonly limitations: readonly string[];
}

export async function runGroupBenchmarks(repeats = 2, commands = 1_500): Promise<GroupBenchmarks> {
  const seeds = [0xE5, 0xE6];
  const results: GroupResult[] = [];
  const probe = scratch("storage");
  fs.mkdirSync(probe, { recursive: true });
  let mount = "unavailable";
  try { mount = execSync(`findmnt -no FSTYPE,OPTIONS --target ${JSON.stringify(probe)}`, { encoding: "utf8" }).trim(); } catch { /* reported as unavailable */ }
  fs.rmSync(probe, { recursive: true, force: true });

  for (let r = 0; r < repeats; r++) {
    const seed = seeds[r % seeds.length] as number;

    // Batch size sweep on the pipelined mixed workload - the case batching is
    // meant to help - plus the per-decision baseline for the same workload.
    results.push(await measure("per-decision", 1, "mixed", "pipelined", commands, seed));
    for (const size of [1, 4, 8, 16, 32, 64]) {
      results.push(await measure("group-commit", size, "mixed", "pipelined", commands, seed));
    }

    // Submission shapes at a fixed batch size.
    for (const submission of ["sequential", "concurrent-8", "pipelined"] as const) {
      results.push(await measure("per-decision", 1, "crossing", submission, commands, seed));
      results.push(await measure("group-commit", 32, "crossing", submission, commands, seed));
    }

    // Workload shapes, pipelined, at a fixed batch size.
    for (const w of ["non-crossing", "crossing", "multi-maker-sweep", "rejections", "duplicates"] as const) {
      results.push(await measure("per-decision", 1, w, "pipelined", commands, seed));
      results.push(await measure("group-commit", 32, w, "pipelined", commands, seed));
    }
  }

  return {
    results, repeats, commands, seeds,
    storage: { mount },
    limitations: [
      "Measured against the corrected Stage D baseline (commit 7737fc0) on identical workloads, starting state, runtime and storage. Both modes run in the same process and container.",
      "Achieved batch sizes are reported, not the configured maximum. The two differ substantially: a batch is bounded by whichever of size, queue-empty or age arrives first, and at the suggested 1 ms age the achieved size is well below a configured 32 or 64.",
      "submissionToResult is timed caller-side and is the figure a client would see. Component timings - queue wait, engine service - are measured separately inside the consumer. The SUM of component medians is not end-to-end latency and is not presented as such.",
      "durableDecisionsPerSecond counts accepted transactions and business rejections, and excludes cached duplicates, which append no record and consume no financial identifier.",
      "In the multi-maker-sweep workload most commands are maker placements and one in nine sweeps them. Sweep latency is therefore NOT isolated here: the reported latency distribution mixes both, and the maker placements dominate the count.",
      "The ext4 nobarrier finding establishes a limitation of THIS storage configuration - fsync issues no device cache flush on this mount - and not a complete characterisation of every device-cache operation. The measured fsync latency is specific to this configuration and is not a universal hardware lower bound; on storage honouring a real barrier it is commonly far higher, which would make batching more valuable.",
      "Process-crash tests demonstrate behaviour under process failure only. They do not demonstrate physical power-loss durability.",
      "Event-loop responsiveness is reported as timer firings during the run. A run with zero firings would indicate the loop was starved.",
      "A run whose invariants fail aborts the benchmark rather than reporting a figure.",
      "The 8,000-20,000 transactions/sec figure in the Stage E proposal was an experimental hypothesis stated before measuring, not an acceptance condition. The measured result is reported as measured.",
    ],
  };
}
