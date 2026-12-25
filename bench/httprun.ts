/** End-to-end HTTP benchmark runner. */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { captureEnvironment } from "./harness.js";
import { runHttpWorkload, environmentNote, type HttpResult, type HttpWorkload } from "./http.bench.js";

const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });
const pad = (s: string, n: number): string => s.padEnd(n);
const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

const WORKLOADS: readonly HttpWorkload[] = Object.freeze([
  { label: "c1", requests: 2_000, concurrency: 1 },
  { label: "c8", requests: 4_000, concurrency: 8 },
  { label: "c32", requests: 6_000, concurrency: 32 },
  { label: "c128", requests: 6_000, concurrency: 128 },
  { label: "c32-mixed", requests: 6_000, concurrency: 32, duplicateFraction: 0.25, rejectFraction: 0.1 },
]);

function table(groups: ReadonlyMap<string, readonly HttpResult[]>): void {
  console.log(pad("workload", 13) + pad("conc", 6) + pad("HTTP req/s", 13) + pad("spread", 17)
    + pad("new txn/s", 12) + pad("durable/s", 12) + pad("p50", 9) + pad("p95", 9) + pad("p99", 9) + "batch");
  console.log("-".repeat(112));
  for (const [label, runs] of groups) {
    const rates = runs.map((r) => r.httpRequestsPerSecond);
    console.log(pad(`  ${label}`, 13)
      + pad(String(runs[0]?.concurrency ?? 0), 6)
      + pad(num(median(rates)), 13)
      + pad(`${num(Math.min(...rates))}-${num(Math.max(...rates))}`, 17)
      + pad(num(median(runs.map((r) => r.newTransactionsPerSecond))), 12)
      + pad(num(median(runs.map((r) => r.durableDecisionsPerSecond))), 12)
      + pad(`${num(median(runs.map((r) => r.latencyP50Ms)), 1)} ms`, 9)
      + pad(`${num(median(runs.map((r) => r.latencyP95Ms)), 1)} ms`, 9)
      + pad(`${num(median(runs.map((r) => r.latencyP99Ms)), 1)} ms`, 9)
      + num(median(runs.map((r) => r.meanGroupCommitBatch)), 1));
  }
}

function outcomeTable(groups: ReadonlyMap<string, readonly HttpResult[]>): void {
  console.log(pad("workload", 13) + pad("newly accepted", 16) + pad("cached dup", 13)
    + pad("rejections", 13) + pad("refusals", 11) + pad("unexpected", 12) + "max queue");
  console.log("-".repeat(92));
  for (const [label, runs] of groups) {
    console.log(pad(`  ${label}`, 13)
      + pad(num(median(runs.map((r) => r.newlyAccepted))), 16)
      + pad(num(median(runs.map((r) => r.cachedDuplicates))), 13)
      + pad(num(median(runs.map((r) => r.businessRejections))), 13)
      + pad(num(median(runs.map((r) => r.admissionRefusals))), 11)
      + pad(num(runs.reduce((a, r) => a + r.unexpectedFailures, 0)), 12)
      + num(median(runs.map((r) => r.maxQueueDepth))));
  }
}

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const note = environmentNote();
  const repeats = Number(process.env["REPEATS"] ?? 3);
  const started = Date.now();

  console.log(`End-to-end HTTP benchmarks - commit ${commit}`);
  console.log(`node ${note["node"]}, ${note["cpus"]} vCPU, kernel ${note["kernel"]}`);
  console.log("durability: group-commit, fsync=on, ext4 nobarrier - fsync issues no device cache");
  console.log("flush, so nothing here demonstrates power-loss durability.");
  console.log("bounds: 4 KiB bodies, 512 in-flight mutations, 65,536 queue capacity, no rate limiter.");
  console.log("PostgreSQL projector: NOT running. Projected endpoints are not exercised.");
  console.log(`${repeats} repeats per workload; setup and 200 warm-up requests excluded.\n`);

  const groups = new Map<string, HttpResult[]>();
  const all: HttpResult[] = [];
  for (let r = 0; r < repeats; r++) {
    for (const workload of WORKLOADS) {
      const result = await runHttpWorkload(workload);
      all.push(result);
      const list = groups.get(workload.label) ?? [];
      list.push(result);
      groups.set(workload.label, list);
    }
  }

  console.log("Throughput and latency\n");
  table(groups);
  console.log("\nOutcomes, counted separately\n");
  outcomeTable(groups);

  const mixed = groups.get("c32-mixed") ?? [];
  if (mixed.length > 0) {
    const http = median(mixed.map((r) => r.httpRequestsPerSecond));
    const fresh = median(mixed.map((r) => r.newTransactionsPerSecond));
    console.log(`\n  the mixed workload answers ${num(http)} HTTP requests/s but executes only `
      + `${num(fresh)} new transactions/s:`);
    console.log("  cached duplicates and business rejections are real answers and not executed work.");
  }
  console.log("\n  HTTP throughput is NOT engine throughput. The engine benchmarks measure how fast");
  console.log("  commands are decided and made durable; these measure how fast a client gets an");
  console.log("  answer, including sockets, JSON, validation and decimal conversion.");

  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `http-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "H", measurement: "end-to-end HTTP", environment: { ...env, ...note },
    wallClockSeconds: (Date.now() - started) / 1000, repeats, results: all,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\nraw results: ${file}`);
}

void main();
