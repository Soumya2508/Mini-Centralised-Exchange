/** Stage E benchmark runner. */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { captureEnvironment, formatNs } from "./harness.js";
import { runGroupBenchmarks, type GroupResult } from "./groupcommit.bench.js";

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });
const pad = (s: string, n: number): string => s.padEnd(n);

function group(results: readonly GroupResult[], key: (r: GroupResult) => string): Map<string, GroupResult[]> {
  const out = new Map<string, GroupResult[]>();
  for (const r of results) {
    const k = key(r);
    const list = out.get(k) ?? [];
    list.push(r);
    out.set(k, list);
  }
  return out;
}

function row(label: string, runs: readonly GroupResult[]): string {
  const m = (pick: (r: GroupResult) => number): number => median(runs.map(pick));
  const sizes = runs[0]?.achievedBatchSizes ?? {};
  const maxAchieved = Math.max(0, ...Object.keys(sizes).map(Number));
  return pad(label, 34)
    + pad(num(m((r) => r.acceptedTransactionsPerSecond)), 11)
    + pad(num(m((r) => r.durableDecisionsPerSecond)), 11)
    + pad(num(m((r) => r.tradesPerSecond)), 10)
    + pad(num(m((r) => r.synchronisationsPerSecond)), 9)
    + pad(m((r) => r.meanDecisionsPerSynchronisation).toFixed(1), 8)
    + pad(String(maxAchieved), 7)
    + pad(formatNs(m((r) => r.submissionToResult.p50Ns)), 11)
    + pad(formatNs(m((r) => r.submissionToResult.p99Ns)), 11)
    + pad(num(m((r) => r.walBytesPerSecond)), 12)
    + num(m((r) => r.timerFirings));
}

const HEAD = pad("configuration", 34) + pad("accepted/s", 11) + pad("durable/s", 11) + pad("trades/s", 10)
  + pad("syncs/s", 9) + pad("per/sy", 8) + pad("maxsz", 7) + pad("lat p50", 11) + pad("lat p99", 11)
  + pad("WAL B/s", 12) + "timers";

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const started = Date.now();
  const repeats = Number(process.env["REPEATS"] ?? 2);
  const commands = Number(process.env["COMMANDS"] ?? 1_500);

  console.log(`Stage E group-commit benchmarks - commit ${commit}, node ${env.nodeVersion}, ${env.cpuCount} vCPU\n`);
  const b = await runGroupBenchmarks(repeats, commands);

  console.log("Batch size sweep (mixed workload, pipelined)");
  console.log(HEAD);
  console.log("-".repeat(141));
  const sweep = b.results.filter((r) => r.workload === "mixed" && r.submission === "pipelined");
  for (const [key, runs] of group(sweep, (r) => `${r.mode}:${r.maxBatchSize}`)) {
    const [mode, size] = key.split(":");
    console.log(row(mode === "per-decision" ? "  per-decision (baseline)" : `  group-commit maxBatchSize=${String(size)}`, runs));
  }

  console.log("\nSubmission shapes (crossing workload)");
  console.log(HEAD);
  console.log("-".repeat(141));
  for (const [key, runs] of group(b.results.filter((r) => r.workload === "crossing"), (r) => `${r.submission}:${r.mode}`)) {
    const [submission, mode] = key.split(":");
    console.log(row(`  ${String(submission)} / ${mode === "per-decision" ? "per-decision" : "group 32"}`, runs));
  }

  console.log("\nWorkload shapes (pipelined)");
  console.log(HEAD);
  console.log("-".repeat(141));
  for (const [key, runs] of group(
    b.results.filter((r) => r.submission === "pipelined" && r.workload !== "mixed"),
    (r) => `${r.workload}:${r.mode}`,
  )) {
    const [w, mode] = key.split(":");
    console.log(row(`  ${String(w)} / ${mode === "per-decision" ? "per-decision" : "group 32"}`, runs));
  }

  // The headline comparison, stated once.
  const base = b.results.filter((r) => r.mode === "per-decision" && r.workload === "mixed" && r.submission === "pipelined");
  const best = b.results.filter((r) => r.mode === "group-commit" && r.workload === "mixed" && r.submission === "pipelined" && r.maxBatchSize === 64);
  if (base.length > 0 && best.length > 0) {
    const a = median(base.map((r) => r.acceptedTransactionsPerSecond));
    const g = median(best.map((r) => r.acceptedTransactionsPerSecond));
    console.log(`\n  group commit at maxBatchSize=64 is ${(g / a).toFixed(1)}x the per-decision baseline `
      + `(${num(a)} -> ${num(g)} accepted transactions/s)`);
    const achieved = best[0]?.achievedBatchSizes ?? {};
    console.log(`  achieved batch sizes at that setting: ${JSON.stringify(achieved)}`);
  }

  console.log(`\nStorage: ${b.storage["mount"] ?? "unknown"}`);
  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `groupcommit-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "E", environment: env, wallClockSeconds: (Date.now() - started) / 1000, ...b,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\nraw results: ${file}`);
}

void main();
