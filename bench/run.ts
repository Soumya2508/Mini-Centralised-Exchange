/**
 * Benchmark runner.
 *
 * Writes raw results to bench/results/<commit>-<timestamp>.json and prints a
 * summary. Raw output is preserved: summaries are derived, never edited.
 *
 * Usage: npm run bench [-- group-substring]
 */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { captureEnvironment, reportLine, type BenchmarkResult } from "./harness.js";
import { settlementBenchmarks } from "./components/settlement.bench.js";
import { accountsBenchmarks } from "./components/accounts.bench.js";
import { orderStoreBenchmarks } from "./components/orderstore.bench.js";
import { orderBookBenchmarks } from "./components/orderbook.bench.js";
import { engineBenchmarks, reportEngineScenario, type EngineScenarioResult } from "./engine.bench.js";

function currentCommit(): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim() !== "";
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

const SUITES: ReadonlyArray<readonly [string, () => BenchmarkResult[]]> = [
  ["settlement", settlementBenchmarks],
  ["accounts", accountsBenchmarks],
  ["orderstore", orderStoreBenchmarks],
  ["orderbook", orderBookBenchmarks],
];

function main(): void {
  const filter = process.argv[2];
  const commit = currentCommit();
  const env = captureEnvironment(commit);

  console.log("Component benchmarks");
  console.log(`  commit ${env.commit}   node ${env.nodeVersion}   V8 ${env.v8Version}`);
  console.log(`  ${env.cpuModel} x${env.cpuCount}, ${env.totalMemoryGiB} GiB, ${env.platform} ${env.osRelease}`);
  if (commit.endsWith("-dirty")) console.log("  WARNING: working tree is dirty; results are not attributable to a commit");
  console.log("");

  const all: BenchmarkResult[] = [];
  const started = Date.now();

  for (const [name, suite] of SUITES) {
    if (filter !== undefined && !name.includes(filter)) continue;
    process.stdout.write(`${name}: running...`);
    const t0 = Date.now();
    const results = suite();
    process.stdout.write(`\r${name}: ${results.length} benchmarks in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
    let group = "";
    for (const r of results) {
      if (r.group !== group) { group = r.group; console.log(`\n  -- ${group} --`); }
      console.log(reportLine(r));
    }
    console.log("");
    all.push(...results);
  }

  // ── The engine suite has a different result shape: one scenario holds
  //      several runs, each bucketed by operation category. Kept separate
  //      rather than flattened, so a scenario's categories stay together.
  let engineResults: EngineScenarioResult[] = [];
  if (filter === undefined || "engine".includes(filter)) {
    process.stdout.write("engine: running...");
    const t0 = Date.now();
    engineResults = engineBenchmarks();
    process.stdout.write(`\rengine: ${engineResults.length} scenarios in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
    console.log("\n  -- Engine end-to-end --");
    for (const r of engineResults) for (const line of reportEngineScenario(r)) console.log(line);
    console.log("");
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(import.meta.dirname, "..", "..", "bench", "results");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${commit}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify({
    environment: env,
    wallClockSeconds: (Date.now() - started) / 1000,
    limitations: [
      "Shared virtualised container with 2 vCPUs, not dedicated hardware. Absolute figures are not reproducible elsewhere; relative comparisons within one run are the useful part.",
      "Components measured in isolation. No I/O, no durability, no network, no concurrency, no engine. These are NOT exchange throughput figures.",
      "Single process, single thread, warm JIT. Cold-start and GC-pause behaviour is not characterised.",
      "Throughput-mode benchmarks time a batch and divide, so they report a mean and a spread across runs, not per-operation percentiles. Percentiles appear only for latency-mode benchmarks, where each sample was timed individually.",
      "Metrics named *IncludingSetup cover the whole benchmark, per-sample setup included, and for an expensive setup are dominated by it. The samples themselves exclude setup.",
      "stats.reciprocalOfMedianLatencyPerSecond is 1 / median latency, an estimate of what throughput would be if operations were the only thing happening. It is NOT a measured throughput. Only results carrying measuredThroughputPerSecond have one.",
      "samplesNs preserves every individual timing in measurement order, so the summary statistics can be re-derived or challenged independently.",
      "The OrderBook pre-fix comparison changes more than the validation loop: the frozen baseline also performs different token and record validation, since it accepts a wrapper while the corrected version resolves records from the token. The measured difference is therefore 'the corrected implementation versus the pre-fix one', not 'the Map versus the find' in isolation.",
      "The balanceOf working-set experiment is CONSISTENT WITH a memory-hierarchy explanation and rules out Map size as the cause. It does not conclusively isolate cache behaviour: no counters were read, and allocation and pointer-chasing effects were not separated.",
      "Engine end-to-end latencies are bucketed by what each command ACTUALLY did (non-crossing placement, single-maker execution, multi-maker execution, cancellation, administrative credit, business rejection), not by the scenario's name. In a sweep scenario the sweeping command is one in makersPerSweep+1, so a single per-scenario distribution would have described the maker placements.",
      "An internal-failure or poisoned outcome is not a category: it throws and invalidates the run. Setup commands are verified to succeed and the resulting book size, historical order count and funding are asserted before timing begins.",
      "Non-crossing placement scenarios vary the resting ORDER count at a fixed number of distinct price LEVELS. They say nothing about how cost scales with the number of distinct prices; the component suite shows new-level insertion is not flat in that.",
      "Engine end-to-end results are in-process, single-threaded and non-durable. No write-ahead log, database, network or client. They are not client-facing throughput and must not be compared with the previous implementation's durable figures.",
    ],
    results: all,
    engineScenarios: engineResults,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");

  console.log(`${all.length} component benchmarks, ${engineResults.length} engine scenarios, ${((Date.now() - started) / 1000).toFixed(1)}s total`);
  console.log(`raw results: bench/results/${path.basename(file)}`);
}

main();
