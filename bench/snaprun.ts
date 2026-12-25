/** Stage F snapshot and recovery benchmark runner. */
import { execSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { captureEnvironment } from "./harness.js";
import {
  measureSnapshotCost, measureRecovery, measureSteadyState, storageFacts,
  type SnapshotCostResult, type RecoveryResult, type SteadyStateResult,
} from "./snapshot.bench.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";

const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });
const pad = (s: string, n: number): string => s.padEnd(n);
const kib = (b: number): string => `${num(b / 1024, 1)} KiB`;

function costTable(rows: readonly SnapshotCostResult[]): void {
  console.log(pad("resting orders", 16) + pad("history", 10) + pad("snapshot", 11)
    + pad("capture", 10) + pad("digest", 10) + pad("serialize", 11) + pad("file+fsync", 12)
    + pad("prune", 9) + pad("BLOCKING", 12) + "file share");
  console.log("-".repeat(124));
  for (const r of rows) {
    console.log(pad(num(r.restingOrders), 16)
      + pad(num(r.historyDecisions), 10)
      + pad(kib(r.snapshotBytes), 11)
      + pad(`${num(r.captureUs)} us`, 10)
      + pad(`${num(r.digestUs)} us`, 10)
      + pad(`${num(r.serializeUs)} us`, 11)
      + pad(`${num(r.fileUs)} us`, 12)
      + pad(`${num(r.pruneUs)} us`, 9)
      + pad(`${num(r.blockingUs / 1000, 1)} ms`, 12)
      + `${num(r.fileShare * 100, 1)}%`);
  }
}

function recoveryTable(rows: readonly RecoveryResult[]): void {
  console.log(pad("history", 10) + pad("WAL", 12) + pad("checkpoint", 12) + pad("replayed", 10)
    + pad("load", 11) + pad("digest check", 14) + pad("tail replay", 13) + "startup");
  console.log("-".repeat(96));
  for (const r of rows) {
    console.log(pad(num(r.historyDecisions), 10)
      + pad(kib(r.walBytes), 12)
      + pad(r.withSnapshot ? "yes" : "no", 12)
      + pad(num(r.decisionsReplayed), 10)
      + pad(`${num(r.snapshotLoadUs)} us`, 11)
      + pad(`${num(r.digestVerifyUs)} us`, 14)
      + pad(`${num(r.tailReplayUs)} us`, 13)
      + `${num(r.totalStartupUs / 1000, 1)} ms`);
  }
}

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/**
 * Medians across repeats, with the observed spread shown. Without the spread a
 * reader cannot tell a real regression from run-to-run noise - and on a
 * two-core container the noise is not small.
 */
function steadyTable(groups: ReadonlyMap<string, readonly SteadyStateResult[]>): void {
  console.log(pad("checkpointing", 24) + pad("accepted/s", 13) + pad("spread", 17) + pad("p50", 11)
    + pad("p99", 11) + pad("taken", 8) + "snapshot bytes");
  console.log("-".repeat(100));
  for (const [label, runs] of groups) {
    const rates = runs.map((r) => r.acceptedPerSecond);
    const lo = Math.min(...rates);
    const hi = Math.max(...rates);
    console.log(pad(`  ${label}`, 24)
      + pad(num(median(rates)), 13)
      + pad(`${num(lo)}-${num(hi)}`, 17)
      + pad(`${num(median(runs.map((r) => r.p50Us)))} us`, 11)
      + pad(`${num(median(runs.map((r) => r.p99Us)))} us`, 11)
      + pad(num(median(runs.map((r) => r.snapshotsTaken))), 8)
      + kib(median(runs.map((r) => r.snapshotBytes))));
  }
}

/** Memory, measured in a child process from the kernel's own high-water mark. */
async function measureMemory(resting: number, padding: number): Promise<Record<string, unknown>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fbench-mem-"));
  try {
    const x = DurableExchange.open(dir, { base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6, tickSize: 10_000n, lotSize: 10_000n }, {
      durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536, idempotencyCapacity: 200_000,
    });
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: "500000000000000" } });
    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < resting; i++) {
      pending.push(x.submit({ command: { kind: "place", userId: 1, side: "buy", price: String(BigInt(1_000 + (i % 20_000)) * 1_000_000n), quantity: "10000" } }));
      if (pending.length >= 512) await Promise.all(pending.splice(0));
    }
    await Promise.all(pending);
    const pad2: Promise<unknown>[] = [];
    for (let i = 0; i < padding; i++) {
      pad2.push(x.submit({ command: { kind: "place", userId: 99, side: "buy", price: "70000000000", quantity: "100000000" } }));
      if (pad2.length >= 512) await Promise.all(pad2.splice(0));
    }
    await Promise.all(pad2);
    await x.shutdown();

    const out: Record<string, unknown> = {};
    for (const withSnapshot of [false, true]) {
      if (withSnapshot) {
        const y = DurableExchange.open(dir, { base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6, tickSize: 10_000n, lotSize: 10_000n }, { durability: "group-commit", idempotencyCapacity: 500_000, queueCapacity: 65_536 });
        await y.snapshot();
        await y.shutdown();
      }
      const r = spawnSync(process.execPath, [path.resolve("build/bench/memchild.js"), dir], { encoding: "utf8", timeout: 300_000 });
      const line = (r.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
      out[withSnapshot ? "withSnapshot" : "fullReplay"] = line === undefined ? { error: (r.stderr ?? "").slice(0, 300) } : JSON.parse(line);
    }
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const started = Date.now();
  console.log(`Stage F snapshot benchmarks - commit ${commit}, node ${env.nodeVersion}, ${env.cpuCount} vCPU\n`);

  console.log("1. Where the time in one checkpoint goes, as state grows");
  console.log("   (history padded to a similar length so state size is the variable)\n");
  const cost = await measureSnapshotCost([0, 100, 1_000, 5_000, 20_000], 500);
  costTable(cost);

  console.log("\n2. Recovery against history length, replayed tail held constant");
  console.log("   (the checkpoint is taken a fixed distance from the end)\n");
  const recovery = await measureRecovery([2_000, 8_000, 20_000], 200);
  recoveryTable(recovery);

  const repeats = Number(process.env["REPEATS"] ?? 3);
  console.log(`\n3. Steady state with and without periodic checkpointing (${repeats} repeats, median)\n`);
  const steady: SteadyStateResult[] = [];
  const groups = new Map<string, SteadyStateResult[]>();
  // Interleaved rather than grouped, so a drift in machine speed partway
  // through does not land entirely on one configuration.
  for (let i = 0; i < repeats; i++) {
    for (const every of [null, 5_000, 2_000, 1_000]) {
      const label = every === null ? "off" : `every ${num(every)} decisions`;
      const r = await measureSteadyState(20_000, every);
      steady.push(r);
      const list = groups.get(label) ?? [];
      list.push(r);
      groups.set(label, list);
    }
  }
  steadyTable(groups);

  console.log("\n4. Memory during recovery (peak RSS from /proc VmHWM, in a dedicated child)\n");
  const memory = await measureMemory(20_000, 10_000);
  for (const [mode, data] of Object.entries(memory)) {
    const d = data as Record<string, number>;
    console.log(`  ${pad(mode, 14)} replayed ${pad(num(d["decisionsReplayed"] ?? 0), 8)}`
      + `peak RSS ${pad(num((d["peakRssBytes"] ?? 0) / 2 ** 20, 1) + " MiB", 12)}`
      + `heap ${pad(num((d["heapUsedBytes"] ?? 0) / 2 ** 20, 1) + " MiB", 12)}`
      + `scanner buffer ${num((d["scannerBufferBytes"] ?? 0) / 2 ** 20, 1)} MiB`);
  }

  const facts = storageFacts();
  console.log(`\nStorage: ${facts["mount"] ?? "unknown"}`);
  console.log(`Kernel:  ${facts["kernel"] ?? "unknown"}`);

  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `snapshot-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "F", environment: env, wallClockSeconds: (Date.now() - started) / 1000,
    snapshotCost: cost, recovery, steadyState: steady, memory, storage: facts,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\nraw results: ${file}`);
}

void main();
