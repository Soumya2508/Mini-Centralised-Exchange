/**
 * Stage D benchmarks: what per-decision durability costs.
 *
 * Three architectures on identical workloads and identical starting state:
 *   1. direct Stage A synchronous execution
 *   2. Stage C queued, non-durable
 *   3. Stage D queued, per-decision durable
 *
 * Component timings (encode, checksum, append, fsync, plan, apply) are
 * measured directly rather than inferred from the total, and are reported
 * separately from inferred overhead.
 *
 * Group commit is NOT measured here: Stage D's purpose is a correct durable
 * baseline, and group commit is a separately measurable improvement in Stage E.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";


import { ExchangeEngine } from "../src/engine/ExchangeEngine.js";
import type { ResolvedTransaction } from "../src/engine/Planner.js";
import { CommandBus, type ExecutionSample } from "../src/queue/CommandBus.js";
import { encodeRecord } from "../src/wal/codec.js";
import { checksum, encodeFrame, FRAME_OVERHEAD } from "../src/wal/format.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { WalWriter } from "../src/wal/writer.js";
import { summarise, type Stats } from "./harness.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
} as const;
const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));

const place = (u: number, s: string, p: bigint, q: bigint): Record<string, unknown> =>
  ({ kind: "place", userId: u, side: s, price: p.toString(), quantity: q.toString() });
const credit = (u: number, a: string, amt: bigint): Record<string, unknown> =>
  ({ kind: "credit", userId: u, asset: a, amount: amt.toString() });

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

function scratch(name: string): string {
  const d = path.join(os.tmpdir(), `walbench-${name}-${process.pid}`);
  fs.rmSync(d, { recursive: true, force: true });
  return d;
}

// ───────────────────────── 13.1 record sizes ─────────────────────────

export interface RecordSize {
  readonly shape: string;
  readonly trades: number;
  readonly payloadBytes: number;
  readonly frameBytes: number;
}

/** Real transactions of each shape, straight from the engine. */
function shapes(): Array<{ shape: string; transaction: ResolvedTransaction; rejected?: true }> {
  const e = new ExchangeEngine(MARKET_INPUT);
  const must = (r: ReturnType<ExchangeEngine["execute"]>): ResolvedTransaction => {
    if (!r.ok) throw new Error(`setup failed: ${JSON.stringify(r)}`);
    return r.transaction;
  };
  const out: Array<{ shape: string; transaction: ResolvedTransaction }> = [];
  out.push({ shape: "administrative credit", transaction: must(e.executeAdmin(credit(1, "USDT", usdt(10_000_000)))) });
  must(e.executeAdmin(credit(2, "BTC", btc(1_000))));
  must(e.executeAdmin(credit(3, "BTC", btc(1_000))));
  out.push({ shape: "resting placement", transaction: must(e.execute(place(2, "sell", usdt(100), btc(1)))) });
  out.push({ shape: "single-maker execution", transaction: must(e.execute(place(1, "buy", usdt(100), btc(1)))) });

  for (const makers of [4, 16, 64]) {
    for (let i = 0; i < makers; i++) {
      must(e.execute(place(3, "sell", usdt(200 + i), btc(0.05))));
    }
    out.push({
      shape: `${makers}-maker sweep`,
      transaction: must(e.execute(place(1, "buy", usdt(200 + makers), btc(0.05 * makers)))),
    });
  }
  const resting = must(e.execute(place(2, "sell", usdt(500), btc(1))));
  out.push({ shape: "cancellation", transaction: must(e.execute({ kind: "cancel", userId: 2, orderId: resting.acceptedOrder?.orderId })) });
  return out;
}

function recordSizes(): RecordSize[] {
  const sizes: RecordSize[] = [];
  for (const { shape, transaction } of shapes()) {
    const payload = encodeRecord({
      type: "accepted", decisionSeq: 1, domain: "trading",
      identity: "place|1|buy|100000000|100000000", idempotencyKey: "a-typical-key",
      userId: transaction.userId, transaction,
    });
    sizes.push({
      shape, trades: transaction.trades.length,
      payloadBytes: payload.length, frameBytes: payload.length + FRAME_OVERHEAD,
    });
  }
  // A rejection carries no transaction at all, so it is the floor.
  const rejected = encodeRecord({
    type: "rejected", decisionSeq: 2, domain: "trading",
    identity: "place|1|buy|100000000|100000000", idempotencyKey: "a-typical-key", userId: 1,
    rejection: { code: "INSUFFICIENT_BALANCE", message: "available 1000000 is below the required 100000000" },
  });
  sizes.unshift({
    shape: "rejected decision", trades: 0,
    payloadBytes: rejected.length, frameBytes: rejected.length + FRAME_OVERHEAD,
  });
  return sizes;
}

// ───────────────────────── 13.2 component latencies ─────────────────────────

export interface ComponentTimings {
  readonly encodePayload: Stats;
  readonly checksumPayload: Stats;
  readonly encodeFrame: Stats;
  readonly append: Stats;
  readonly fsync: Stats;
  readonly enginePlanAndPrepare: Stats;
  readonly engineApply: Stats;
  readonly recordBytes: number;
}

async function componentTimings(samples: number): Promise<ComponentTimings> {
  // One representative shape: a single-maker execution, the common crossing case.
  const sample = shapes().find((s) => s.shape === "single-maker execution");
  if (sample === undefined) throw new Error("no single-maker sample");
  const record = {
    type: "accepted" as const, decisionSeq: 1, domain: "trading" as const,
    identity: "place|1|buy|100000000|100000000", idempotencyKey: "a-typical-key",
    userId: sample.transaction.userId, transaction: sample.transaction,
  };
  const payload = encodeRecord(record);

  const t = (): bigint => hrtime.bigint();
  const encodeNs: number[] = [];
  const crcNs: number[] = [];
  const frameNs: number[] = [];
  for (let i = 0; i < samples; i++) {
    let a = t(); const p = encodeRecord(record); encodeNs.push(Number(t() - a));
    a = t(); checksum(p); crcNs.push(Number(t() - a));
    a = t(); encodeFrame(p); frameNs.push(Number(t() - a));
  }

  // Append and fsync, timed separately against a real file.
  const dir = scratch("components");
  fs.mkdirSync(dir, { recursive: true });
  const writer = WalWriter.create(dir);
  const appendNs: number[] = [];
  const fsyncNs: number[] = [];
  for (let i = 0; i < samples; i++) {
    let a = t(); writer.append(payload); appendNs.push(Number(t() - a));
    a = t(); await writer.syncAsync(); fsyncNs.push(Number(t() - a));
  }
  writer.close();
  fs.rmSync(dir, { recursive: true, force: true });

  // Engine planning/preparation and application, timed separately.
  const planNs: number[] = [];
  const applyNs: number[] = [];
  {
    const e = new ExchangeEngine(MARKET_INPUT);
    e.executeAdmin(credit(1, "USDT", usdt(100_000_000)));
    e.executeAdmin(credit(2, "BTC", btc(100_000)));
    for (let i = 0; i < samples; i++) {
      // A resting sell for the buy to cross, so each timed pair is a real fill.
      const sell = e.decide(place(2, "sell", usdt(100), btc(0.05)));
      if (!sell.ok) throw new Error("setup decide failed");
      e.applyPrepared(sell.decision);
      let a = t();
      const d = e.decide(place(1, "buy", usdt(100), btc(0.05)));
      planNs.push(Number(t() - a));
      if (!d.ok) throw new Error(`decide failed: ${d.code}`);
      a = t();
      const r = e.applyPrepared(d.decision);
      applyNs.push(Number(t() - a));
      if (!r.ok) throw new Error("apply failed");
    }
  }

  return {
    encodePayload: summarise(encodeNs, "individual operations"),
    checksumPayload: summarise(crcNs, "individual operations"),
    encodeFrame: summarise(frameNs, "individual operations"),
    append: summarise(appendNs, "individual operations"),
    fsync: summarise(fsyncNs, "individual operations"),
    enginePlanAndPrepare: summarise(planNs, "individual operations"),
    engineApply: summarise(applyNs, "individual operations"),
    recordBytes: payload.length + FRAME_OVERHEAD,
  };
}

// ───────────────────────── 13.3/13.4 architecture comparison ─────────────────────────

export interface ArchitectureResult {
  readonly architecture: "direct-stage-a" | "stage-c-queued" | "stage-d-durable";
  readonly commands: number;
  readonly wallClockMs: number;
  readonly attemptedSubmissionsPerSecond: number;
  readonly uniqueExecutionsPerSecond: number;
  readonly acceptedTransactionsPerSecond: number;
  readonly durableDecisionsPerSecond: number;
  readonly rejectedDecisionsPerSecond: number;
  readonly tradesPerSecond: number;
  readonly walBytesPerSecond: number;
  readonly walBytesTotal: number;
  readonly queueWaitP50Ns: number | null;
  readonly engineServiceP50Ns: number | null;
  readonly counts: Record<string, number>;
}

/** The same command sequence for every architecture. */
function workload(count: number, seed: number): Array<Record<string, unknown>> {
  let s = seed >>> 0;
  const rnd = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    const u = 1 + Math.floor(rnd() * 4);
    const r = rnd();
    if (r < 0.1) {
      // Deliberately unaffordable, to exercise the durable rejection path.
      out.push(place(u, "buy", usdt(100), btc(500_000)));
    } else {
      out.push(place(u, rnd() < 0.5 ? "buy" : "sell", usdt(98 + Math.floor(rnd() * 5)),
        BigInt(1 + Math.floor(rnd() * 4)) * btc(0.05)));
    }
  }
  return out;
}

const FUND_USERS = [1, 2, 3, 4];

async function measureDirect(commands: readonly Record<string, unknown>[]): Promise<ArchitectureResult> {
  const e = new ExchangeEngine(MARKET_INPUT);
  for (const u of FUND_USERS) {
    e.executeAdmin(credit(u, "USDT", usdt(5_000_000)));
    e.executeAdmin(credit(u, "BTC", btc(50_000)));
  }
  const counts: Record<string, number> = { accepted: 0, rejected: 0, trades: 0 };
  const serviceNs: number[] = [];
  const t0 = hrtime.bigint();
  for (const c of commands) {
    const a = hrtime.bigint();
    const r = e.execute(c);
    serviceNs.push(Number(hrtime.bigint() - a));
    if (r.ok) { counts["accepted"] = (counts["accepted"] ?? 0) + 1; counts["trades"] = (counts["trades"] ?? 0) + r.transaction.trades.length; }
    else counts["rejected"] = (counts["rejected"] ?? 0) + 1;
  }
  const ms = Number(hrtime.bigint() - t0) / 1e6;
  if (e.checkInvariants().length > 0) throw new Error("direct run broke invariants");
  return rate("direct-stage-a", commands.length, ms, counts, 0, null, median(serviceNs));
}

async function measureQueued(commands: readonly Record<string, unknown>[], durableDir: string | null): Promise<ArchitectureResult> {
  const samples: ExecutionSample[] = [];
  const observer = (s: ExecutionSample): void => { samples.push(s); };

  let submit: (c: Record<string, unknown>) => Promise<{ status: string; trades: number }>;
  let walBytes = (): number => 0;
  let invariants: () => readonly string[];
  let finish: () => Promise<void>;

  if (durableDir === null) {
    const bus = new CommandBus(MARKET_INPUT, { queueCapacity: 4096, observer });
    for (const u of FUND_USERS) {
      await bus.submitAdmin({ command: credit(u, "USDT", usdt(5_000_000)) });
      await bus.submitAdmin({ command: credit(u, "BTC", btc(50_000)) });
    }
    submit = async (c) => {
      const r = await bus.submit({ command: c });
      return { status: r.status, trades: r.status === "accepted" ? r.transaction.trades.length : 0 };
    };
    invariants = () => bus.checkInvariants();
    finish = async () => { await bus.shutdown(); };
  } else {
    fs.rmSync(durableDir, { recursive: true, force: true });
    const x = DurableExchange.open(durableDir, MARKET_INPUT, { queueCapacity: 4096, observer });
    for (const u of FUND_USERS) {
      await x.submitAdmin({ command: credit(u, "USDT", usdt(5_000_000)) });
      await x.submitAdmin({ command: credit(u, "BTC", btc(50_000)) });
    }
    submit = async (c) => {
      const r = await x.submit({ command: c });
      return { status: r.status, trades: r.status === "accepted" ? r.transaction.trades.length : 0 };
    };
    walBytes = () => x.walBytes;
    invariants = () => x.checkInvariants();
    finish = async () => { await x.shutdown(); };
  }

  samples.length = 0;
  const bytesBefore = walBytes();
  const counts: Record<string, number> = { accepted: 0, rejected: 0, trades: 0, other: 0 };
  const t0 = hrtime.bigint();
  for (const c of commands) {
    const r = await submit(c);
    if (r.status === "accepted") { counts["accepted"] = (counts["accepted"] ?? 0) + 1; counts["trades"] = (counts["trades"] ?? 0) + r.trades; }
    else if (r.status === "rejected") counts["rejected"] = (counts["rejected"] ?? 0) + 1;
    else counts["other"] = (counts["other"] ?? 0) + 1;
  }
  const ms = Number(hrtime.bigint() - t0) / 1e6;
  const bytes = walBytes() - bytesBefore;
  if (invariants().length > 0) throw new Error("queued run broke invariants");
  await finish();

  const qw = samples.length > 0 ? median(samples.map((s) => Number(s.startedAt - s.admittedAt))) : null;
  const svc = samples.length > 0 ? median(samples.map((s) => Number(s.finishedAt - s.startedAt))) : null;
  return rate(durableDir === null ? "stage-c-queued" : "stage-d-durable", commands.length, ms, counts, bytes, qw, svc);
}

function rate(
  architecture: ArchitectureResult["architecture"], commands: number, ms: number,
  counts: Record<string, number>, walBytesTotal: number,
  queueWaitP50Ns: number | null, engineServiceP50Ns: number | null,
): ArchitectureResult {
  const per = (n: number): number => (ms === 0 ? 0 : (n * 1000) / ms);
  const accepted = counts["accepted"] ?? 0;
  const rejected = counts["rejected"] ?? 0;
  return {
    architecture, commands, wallClockMs: ms,
    attemptedSubmissionsPerSecond: per(commands),
    uniqueExecutionsPerSecond: per(accepted + rejected),
    acceptedTransactionsPerSecond: per(accepted),
    // Every accepted transaction AND every business rejection is recorded.
    durableDecisionsPerSecond: architecture === "stage-d-durable" ? per(accepted + rejected) : 0,
    rejectedDecisionsPerSecond: per(rejected),
    tradesPerSecond: per(counts["trades"] ?? 0),
    walBytesPerSecond: per(walBytesTotal),
    walBytesTotal,
    queueWaitP50Ns, engineServiceP50Ns, counts,
  };
}

// ───────────────────────── runner ─────────────────────────

export interface WalBenchmarks {
  readonly recordSizes: readonly RecordSize[];
  readonly components: ComponentTimings;
  readonly architectures: readonly ArchitectureResult[];
  readonly repeats: number;
  readonly seed: number;
  readonly commands: number;
  readonly storage: Record<string, string>;
  readonly limitations: readonly string[];
}

function storageInfo(directory: string): Record<string, string> {
  const info: Record<string, string> = { directory, tmpdir: os.tmpdir() };
  try {
    info["filesystem"] = execSync(`df -PT ${JSON.stringify(directory)} | tail -1`, { encoding: "utf8" }).trim();
  } catch { info["filesystem"] = "unavailable"; }
  try {
    info["mount"] = execSync(`findmnt -no FSTYPE,OPTIONS --target ${JSON.stringify(directory)}`, { encoding: "utf8" }).trim();
  } catch { info["mount"] = "unavailable"; }
  return info;
}

export async function runWalBenchmarks(repeats = 3, commands = 2_000, seed = 0xD3): Promise<WalBenchmarks> {
  const work = workload(commands, seed);
  const dir = scratch("arch");
  fs.mkdirSync(dir, { recursive: true });
  const storage = storageInfo(dir);

  const architectures: ArchitectureResult[] = [];
  for (let r = 0; r < repeats; r++) {
    architectures.push(await measureDirect(work));
    architectures.push(await measureQueued(work, null));
    architectures.push(await measureQueued(work, path.join(dir, `run-${r}`)));
  }
  fs.rmSync(dir, { recursive: true, force: true });

  return {
    recordSizes: recordSizes(),
    components: await componentTimings(300),
    architectures,
    repeats, seed, commands,
    storage,
    limitations: [
      "A process-kill recovery test is not a power-loss durability test. SIGKILL leaves the kernel's page cache intact, so bytes written but not yet fsynced still reach the file; a power cut does not behave that way, and whether fsync's barrier is honoured depends on the device and the filesystem. The storage block above records what was actually measured on.",
      "The fsync figures here are for THIS container's filesystem, which may not issue a true device barrier. On hardware with a real barrier fsync is commonly 0.5-10 ms, which would dominate every other component by an order of magnitude.",
      "Component timings (encode, checksum, frame, append, fsync, plan, apply) are measured DIRECTLY and individually. They are not derived from the end-to-end total, and the difference between their sum and the total is explicitly not attributed to any one of them.",
      "Record sizes are measured from real transactions produced by the engine, with a representative identity and idempotency key. A record's size grows with its fill count, so the sweep shapes bound what a single decision can cost.",
      "durableDecisionsPerSecond counts accepted transactions AND business rejections, because both are recorded and fsynced. It is zero for the non-durable architectures by definition, not because nothing happened.",
      "A cached duplicate lookup is never counted as a newly processed transaction; this workload issues no duplicates, so attempted and unique rates coincide here by construction.",
      "Group commit is deliberately absent. Stage D establishes a correct per-decision durable baseline; group commit is a separate architectural change to be measured against this baseline in Stage E.",
      "All three architectures run the identical command sequence against identical funded starting state in the same process and container. Absolute figures are not reproducible elsewhere; the comparison between them is the useful part.",
      "Invariants are checked after every run, outside the timed section, and a run that broke them would abort the benchmark rather than report a figure.",
    ],
  };
}
