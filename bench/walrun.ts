/** Stage D benchmark runner. */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { captureEnvironment, formatNs } from "./harness.js";
import { runWalBenchmarks, type ArchitectureResult } from "./wal.bench.js";

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const started = Date.now();
  const repeats = Number(process.env["REPEATS"] ?? 3);
  const commands = Number(process.env["COMMANDS"] ?? 2_000);

  console.log(`Stage D WAL benchmarks - commit ${commit}, node ${env.nodeVersion}, ${env.cpuCount} vCPU\n`);
  const b = await runWalBenchmarks(repeats, commands);

  const pad = (s: string, n: number): string => s.padEnd(n);
  const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });

  console.log("Record sizes (real transactions from the engine)");
  console.log(pad("  shape", 26) + pad("trades", 8) + pad("payload", 10) + "frame");
  for (const r of b.recordSizes) {
    console.log(pad(`  ${r.shape}`, 26) + pad(num(r.trades), 8) + pad(`${num(r.payloadBytes)} B`, 10) + `${num(r.frameBytes)} B`);
  }

  console.log("\nComponent latencies, measured directly (median / p99)");
  const c = b.components;
  for (const [name, s] of [
    ["encode payload", c.encodePayload], ["checksum payload", c.checksumPayload], ["encode frame", c.encodeFrame],
    ["append", c.append], ["fsync", c.fsync],
    ["engine plan+prepare", c.enginePlanAndPrepare], ["engine apply", c.engineApply],
  ] as const) {
    console.log(`  ${pad(name, 22)}${pad(formatNs(s.p50Ns), 12)}${formatNs(s.p99Ns)}`);
  }
  const sum = c.encodePayload.p50Ns + c.checksumPayload.p50Ns + c.encodeFrame.p50Ns
    + c.append.p50Ns + c.fsync.p50Ns + c.enginePlanAndPrepare.p50Ns + c.engineApply.p50Ns;
  console.log(`  ${pad("sum of the above", 22)}${formatNs(sum)}  (${(100 * c.fsync.p50Ns / sum).toFixed(1)}% is fsync)`);

  console.log("\nArchitectures, identical workload and starting state");
  console.log(pad("  architecture", 20) + pad("wall ms", 10) + pad("attempt/s", 11) + pad("accepted/s", 12)
    + pad("durable/s", 11) + pad("trades/s", 10) + pad("WAL B/s", 12) + pad("service p50", 12) + "qwait p50");
  const byArch = new Map<string, ArchitectureResult[]>();
  for (const r of b.architectures) {
    const list = byArch.get(r.architecture) ?? [];
    list.push(r);
    byArch.set(r.architecture, list);
  }
  for (const [arch, runs] of byArch) {
    const m = (pick: (r: ArchitectureResult) => number): number => median(runs.map(pick));
    console.log(pad(`  ${arch}`, 20)
      + pad(num(m((r) => r.wallClockMs)), 10)
      + pad(num(m((r) => r.attemptedSubmissionsPerSecond)), 11)
      + pad(num(m((r) => r.acceptedTransactionsPerSecond)), 12)
      + pad(num(m((r) => r.durableDecisionsPerSecond)), 11)
      + pad(num(m((r) => r.tradesPerSecond)), 10)
      + pad(num(m((r) => r.walBytesPerSecond)), 12)
      + pad(runs[0]?.engineServiceP50Ns === null || runs[0]?.engineServiceP50Ns === undefined ? "-" : formatNs(median(runs.map((r) => r.engineServiceP50Ns ?? 0))), 12)
      + (runs[0]?.queueWaitP50Ns === null || runs[0]?.queueWaitP50Ns === undefined ? "-" : formatNs(median(runs.map((r) => r.queueWaitP50Ns ?? 0)))));
  }
  const d = byArch.get("stage-d-durable") ?? [];
  const cq = byArch.get("stage-c-queued") ?? [];
  if (d.length > 0 && cq.length > 0) {
    const dRate = median(d.map((r) => r.acceptedTransactionsPerSecond));
    const cRate = median(cq.map((r) => r.acceptedTransactionsPerSecond));
    console.log(`\n  durability costs ${(cRate / dRate).toFixed(1)}x on accepted transactions/s (${num(cRate)} -> ${num(dRate)})`);
  }

  console.log(`\nStorage: ${b.storage["mount"] ?? "unknown"}`);
  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `wal-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "D", environment: env, wallClockSeconds: (Date.now() - started) / 1000, ...b,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\nraw results: ${file}`);
}

void main();
