/**
 * Stage F benchmarks: what a checkpoint costs and what it saves.
 *
 * Four questions, none of them answered by assumption:
 *
 *  1. Where does the time in taking a snapshot actually go? The phases are
 *     measured separately - capturing state, digesting the covered WAL prefix,
 *     serializing and writing with two fsyncs - because "snapshot writing is
 *     fsync-dominated" is a hypothesis, and at realistic state sizes it is
 *     false.
 *
 *  2. Is recovery constant in total history once a checkpoint exists? It is
 *     not. Verifying the history binding re-reads every byte the checkpoint
 *     covers, so startup grows with the log even when the number of replayed
 *     decisions is fixed. Both are reported against history length.
 *
 *  3. Does keeping snapshots change steady-state throughput and latency?
 *     Measured with and without periodic checkpointing rather than asserted
 *     to be free.
 *
 *  4. How much memory does recovery need? Two different numbers: the bounded
 *     scanner buffer, and the reconstructed state, which is not bounded. Peak
 *     RSS is taken from the kernel (VmHWM) in a dedicated child process.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";

import { DurableExchange, type SnapshotOutcome } from "../src/wal/DurableExchange.js";
import { listSnapshots, snapshotDirectory } from "../src/wal/snapshot.js";
import { logPath } from "../src/wal/scanner.js";
import { summarise } from "./harness.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));

const tmp = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `fbench-${n}-`));
const logBytes = (dir: string): number => (fs.existsSync(logPath(dir)) ? fs.statSync(logPath(dir)).size : 0);
const snapBytes = (dir: string): number => {
  const sd = snapshotDirectory(dir);
  if (!fs.existsSync(sd)) return 0;
  return fs.readdirSync(sd).filter((f) => f.endsWith(".snap"))
    .reduce((t, f) => t + fs.statSync(path.join(sd, f)).size, 0);
};

/**
 * Build a history whose resting book has `resting` orders, then pad with
 * decisions that do not add resting state. This separates "how much state the
 * snapshot holds" from "how long the history behind it is", which is the only
 * way to tell whether a cost scales with one, the other, or both.
 */
async function build(dir: string, resting: number, extraDecisions: number): Promise<{
  exchange: DurableExchange; decisions: number;
}> {
  const x = DurableExchange.open(dir, MARKET_INPUT, {
    durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
    idempotencyCapacity: 200_000,
  });
  await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(500_000_000) } });

  // Resting buys below the market: each adds one order to the book.
  const pending: Promise<unknown>[] = [];
  for (let i = 0; i < resting; i++) {
    const price = 1_000 + (i % 20_000);
    pending.push(x.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(price), quantity: btc(0.0001) } }));
    if (pending.length >= 512) { await Promise.all(pending.splice(0)); }
  }
  await Promise.all(pending);

  // Padding that leaves the book unchanged: rejections. They are durable
  // decisions and WAL bytes, but add no resting orders.
  const pad: Promise<unknown>[] = [];
  for (let i = 0; i < extraDecisions; i++) {
    pad.push(x.submit({ command: { kind: "place", userId: 99, side: "buy", price: usdt(70_000), quantity: btc(1) } }));
    if (pad.length >= 512) { await Promise.all(pad.splice(0)); }
  }
  await Promise.all(pad);
  return { exchange: x, decisions: x.watermarks().publishedSeq };
}

export interface SnapshotCostResult {
  readonly restingOrders: number;
  readonly historyDecisions: number;
  readonly walBytes: number;
  readonly snapshotBytes: number;
  readonly snapshotSeq: number;
  readonly accounts: number;
  readonly retainedDecisions: number;
  readonly captureUs: number;
  readonly digestUs: number;
  readonly serializeUs: number;
  readonly fileUs: number;
  readonly pruneUs: number;
  /** The COMPLETE interval during which no decision could execute. */
  readonly blockingUs: number;
  /** The share of the blocking interval spent on file work (two fsyncs). */
  readonly fileShare: number;
}

/** Question 1: where the time goes, as state size grows. */
export async function measureSnapshotCost(
  sizes: readonly number[], padding: number,
): Promise<SnapshotCostResult[]> {
  const out: SnapshotCostResult[] = [];
  for (const resting of sizes) {
    const dir = tmp(`cost-${String(resting)}`);
    try {
      const { exchange, decisions } = await build(dir, resting, padding);
      // One warm checkpoint first, so the directory and page cache are in a
      // steady state and the measured one is not paying first-touch costs.
      await exchange.snapshot();
      const taken = await exchange.snapshot();
      if (taken === null) throw new Error("the checkpoint did not run");
      const t = (taken as SnapshotOutcome).timings;
      out.push({
        restingOrders: resting,
        historyDecisions: decisions,
        walBytes: logBytes(dir),
        snapshotBytes: taken.bytes,
        snapshotSeq: taken.decisionSeq,
        accounts: taken.accounts,
        retainedDecisions: taken.retainedDecisions,
        captureUs: t.captureNs / 1_000,
        digestUs: t.digestNs / 1_000,
        serializeUs: t.serializeNs / 1_000,
        fileUs: t.fileNs / 1_000,
        pruneUs: t.pruneNs / 1_000,
        blockingUs: t.blockingNs / 1_000,
        fileShare: t.fileNs / Math.max(1, t.blockingNs),
      });
      await exchange.shutdown();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return out;
}

export interface RecoveryResult {
  readonly historyDecisions: number;
  readonly walBytes: number;
  readonly withSnapshot: boolean;
  readonly decisionsReplayed: number;
  readonly snapshotLoadUs: number;
  readonly digestVerifyUs: number;
  readonly tailReplayUs: number;
  readonly totalStartupUs: number;
}

/**
 * Question 2: recovery against history length, with and without a checkpoint.
 *
 * The checkpoint is taken at a FIXED distance from the end, so the number of
 * replayed decisions is constant across history lengths. Anything that still
 * grows is growing with total history, not with the tail.
 */
export async function measureRecovery(
  histories: readonly number[], tail: number,
): Promise<RecoveryResult[]> {
  const out: RecoveryResult[] = [];
  for (const target of histories) {
    for (const withSnapshot of [false, true]) {
      const dir = tmp(`rec-${String(target)}-${withSnapshot ? "s" : "n"}`);
      try {
        const { exchange } = await build(dir, 200, Math.max(0, target - 200));
        if (withSnapshot) {
          await exchange.snapshot();
          // Then add the fixed tail that must be replayed on top.
          const after: Promise<unknown>[] = [];
          for (let i = 0; i < tail; i++) {
            after.push(exchange.submit({
              command: { kind: "place", userId: 99, side: "buy", price: usdt(70_000), quantity: btc(1) },
            }));
          }
          await Promise.all(after);
        }
        await exchange.shutdown();

        const reopened = DurableExchange.open(dir, MARKET_INPUT, {
          durability: "group-commit", idempotencyCapacity: 500_000, queueCapacity: 65_536,
        });
        const r = reopened.recovery;
        out.push({
          historyDecisions: reopened.watermarks().publishedSeq,
          walBytes: logBytes(dir),
          withSnapshot,
          decisionsReplayed: r.decisionsReplayed,
          snapshotLoadUs: r.timings.snapshotLoadNs / 1_000,
          digestVerifyUs: r.timings.digestVerifyNs / 1_000,
          tailReplayUs: r.timings.tailReplayNs / 1_000,
          totalStartupUs: r.timings.totalNs / 1_000,
        });
        await reopened.shutdown();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  return out;
}

export interface SteadyStateResult {
  readonly snapshotEvery: number | null;
  readonly commands: number;
  readonly acceptedPerSecond: number;
  readonly p50Us: number;
  readonly p99Us: number;
  readonly maxUs: number;
  readonly snapshotsTaken: number;
  readonly walBytes: number;
  readonly snapshotBytes: number;
}

/** Question 3: whether keeping checkpoints changes steady state. */
export async function measureSteadyState(
  commands: number, every: number | null,
): Promise<SteadyStateResult> {
  const dir = tmp(`steady-${every === null ? "off" : String(every)}`);
  try {
    const x = DurableExchange.open(dir, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
      idempotencyCapacity: 200_000,
      ...(every === null ? {} : { snapshotInterval: every }),
    });
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(500_000_000) } });

    const latencies: number[] = [];
    let taken = 0;
    const started = hrtime.bigint();
    const inFlight: Promise<void>[] = [];
    for (let i = 0; i < commands; i++) {
      const price = 1_000 + (i % 20_000);
      const at = hrtime.bigint();
      inFlight.push(x.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(price), quantity: btc(0.0001) },
      }).then(() => { latencies.push(Number(hrtime.bigint() - at) / 1_000); }));
      if (inFlight.length >= 256) {
        await Promise.all(inFlight.splice(0));
        if (every !== null && (await x.maybeSnapshot()) !== null) taken += 1;
      }
    }
    await Promise.all(inFlight);
    const elapsed = Number(hrtime.bigint() - started) / 1e9;
    // summarise works in nanoseconds; these samples are microseconds.
    const p = summarise(latencies.map((us) => us * 1_000), "individual operations");
    const result: SteadyStateResult = {
      snapshotEvery: every,
      commands,
      acceptedPerSecond: commands / elapsed,
      p50Us: p.p50Ns / 1_000, p99Us: p.p99Ns / 1_000, maxUs: p.maxNs / 1_000,
      snapshotsTaken: taken,
      walBytes: logBytes(dir),
      snapshotBytes: snapBytes(dir),
    };
    await x.shutdown();
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Storage facts, so no durability claim rests on an unstated mount option. */
export function storageFacts(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const mounts = fs.readFileSync("/proc/mounts", "utf8").split("\n");
    const temp = os.tmpdir();
    const match = mounts.filter((m) => {
      const target = m.split(" ")[1];
      return target !== undefined && temp.startsWith(target);
    }).sort((a, b) => (b.split(" ")[1] ?? "").length - (a.split(" ")[1] ?? "").length)[0];
    if (match !== undefined) out["mount"] = match;
  } catch { /* not fatal */ }
  try {
    out["kernel"] = execSync("uname -r").toString().trim();
  } catch { /* not fatal */ }
  return out;
}

export { listSnapshots };
