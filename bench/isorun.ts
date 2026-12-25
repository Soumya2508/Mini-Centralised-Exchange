/** Stage G independent-process isolation benchmark runner. */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { captureEnvironment } from "./harness.js";
import { runIsolation, type IsolationResult, type IsolationScenario } from "./isolation.bench.js";

const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });
const pad = (s: string, n: number): string => s.padEnd(n);
const dash = (v: number | null, d = 0): string => (v === null ? "-" : num(v, d));

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

const LABELS: Record<IsolationScenario, string> = {
  "writer-alone": "1. writer alone",
  "announcing-no-projector": "2. announcing, no projector",
  "independent-projector": "3. + independent projector",
  "independent-projector-and-reads": "4. + projector + reads",
  "during-catchup": "5. during catch-up",
};

const ORDER: IsolationScenario[] = [
  "writer-alone", "announcing-no-projector", "independent-projector",
  "independent-projector-and-reads", "during-catchup",
];

function writerTable(groups: ReadonlyMap<IsolationScenario, readonly IsolationResult[]>): void {
  console.log(pad("scenario", 30) + pad("accepted/s", 13) + pad("spread", 17)
    + pad("p50", 10) + pad("p95", 10) + pad("p99", 10) + pad("batch", 8) + "WAL MB/s");
  console.log("-".repeat(106));
  for (const scenario of ORDER) {
    const runs = groups.get(scenario);
    if (runs === undefined || runs.length === 0) continue;
    const rates = runs.map((r) => r.acceptedPerSecond);
    console.log(pad(`  ${LABELS[scenario]}`, 30)
      + pad(num(median(rates)), 13)
      + pad(`${num(Math.min(...rates))}-${num(Math.max(...rates))}`, 17)
      + pad(`${num(median(runs.map((r) => r.latencyP50Us)) / 1000, 1)} ms`, 10)
      + pad(`${num(median(runs.map((r) => r.latencyP95Us)) / 1000, 1)} ms`, 10)
      + pad(`${num(median(runs.map((r) => r.latencyP99Us)) / 1000, 1)} ms`, 10)
      + pad(num(median(runs.map((r) => r.meanBatchSize)), 1), 8)
      + num(median(runs.map((r) => r.walBytesPerSecondInWindow)) / 1e6, 1));
  }
}

function projectionTable(groups: ReadonlyMap<IsolationScenario, readonly IsolationResult[]>): void {
  console.log(pad("scenario", 30) + pad("proj dec/s", 12) + pad("batches", 9)
    + pad("batch p50", 11) + pad("batch p99", 11) + pad("lag p50", 10) + pad("lag max", 10)
    + pad("catch-up", 11) + "reached");
  console.log("-".repeat(112));
  for (const scenario of ORDER) {
    const runs = groups.get(scenario);
    if (runs === undefined || runs.length === 0) continue;
    if (runs[0]?.projectionDecisionsPerSecondInWindow === null) continue;
    console.log(pad(`  ${LABELS[scenario]}`, 30)
      + pad(dash(median(runs.map((r) => r.projectionDecisionsPerSecondInWindow ?? 0))), 12)
      + pad(dash(median(runs.map((r) => r.projectionBatchesInWindow ?? 0))), 9)
      + pad(`${dash(median(runs.map((r) => r.batchLatencyP50Ms ?? 0)), 1)} ms`, 11)
      + pad(`${dash(median(runs.map((r) => r.batchLatencyP99Ms ?? 0)), 1)} ms`, 11)
      + pad(dash(median(runs.map((r) => r.lagP50Decisions ?? 0))), 10)
      + pad(dash(median(runs.map((r) => r.lagMaxDecisions ?? 0))), 10)
      + pad(`${dash(median(runs.map((r) => r.catchUpMs ?? 0)))} ms`, 11)
      + (runs.every((r) => r.finalCursorReachedBoundary === true) ? "yes" : "NO"));
  }
}

function resourceTable(groups: ReadonlyMap<IsolationScenario, readonly IsolationResult[]>): void {
  console.log(pad("scenario", 30) + pad("writer CPU", 13) + pad("writer RSS", 13)
    + pad("projector CPU", 15) + pad("projector RSS", 15) + "proj failures");
  console.log("-".repeat(98));
  for (const scenario of ORDER) {
    const runs = groups.get(scenario);
    if (runs === undefined || runs.length === 0) continue;
    console.log(pad(`  ${LABELS[scenario]}`, 30)
      + pad(`${num(median(runs.map((r) => r.writerCpuSeconds)), 2)} s`, 13)
      + pad(`${num(median(runs.map((r) => r.writerPeakRssMiB)), 1)} MiB`, 13)
      + pad(runs[0]?.projectorCpuSeconds === null ? "-"
        : `${num(median(runs.map((r) => r.projectorCpuSeconds ?? 0)), 2)} s`, 15)
      + pad(runs[0]?.projectorPeakRssMiB === null ? "-"
        : `${num(median(runs.map((r) => r.projectorPeakRssMiB ?? 0)), 1)} MiB`, 15)
      + num(runs.reduce((a, r) => a + r.projectionFailures, 0)));
  }
}

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const started = Date.now();
  const repeats = Number(process.env["REPEATS"] ?? 3);
  const commands = Number(process.env["COMMANDS"] ?? 6_000);
  const backlog = Number(process.env["BACKLOG"] ?? 3_000);

  console.log(`Stage G isolation benchmarks (INDEPENDENT PROJECTOR PROCESS) - commit ${commit}`);
  console.log(`node ${env.nodeVersion}, ${env.cpuCount} vCPU, ${repeats} repeats of ${num(commands)} commands`);
  console.log(`catch-up scenario carries an additional ${num(backlog)}-decision backlog built before the window\n`);

  // A discarded warm-up, for the reason recorded in Part 9: without it the
  // first scenario pays JIT and page-cache costs and its range overlaps
  // everything else.
  const warm: number[] = [];
  for (const scenario of ORDER) {
    const r = await runIsolation(scenario, { commands: Math.min(commands, 1_500), initialBacklog: 500 });
    warm.push(r.acceptedPerSecond);
  }
  console.log(`warm-up discarded: ${warm.map((w) => num(w)).join(", ")} accepted/s\n`);

  const groups = new Map<IsolationScenario, IsolationResult[]>();
  const all: IsolationResult[] = [];
  for (let r = 0; r < repeats; r++) {
    for (const scenario of ORDER) {
      const result = await runIsolation(scenario, { commands, initialBacklog: backlog });
      all.push(result);
      const list = groups.get(scenario) ?? [];
      list.push(result);
      groups.set(scenario, list);
    }
  }

  // An unexpected failure invalidates a run. Reporting it in a column while
  // printing the numbers anyway invites those numbers to be quoted: a run in
  // which the projector errored or died did not measure what it claims to.
  const failed = all.filter((r) => r.projectionFailures > 0
    || r.finalCursorReachedBoundary === false);
  if (failed.length > 0) {
    console.log(`\nINVALID: ${failed.length} of ${all.length} runs reported failures or did not `
      + "reach the announced boundary. The figures below describe runs that did not complete "
      + "correctly and must not be quoted.\n");
    process.exitCode = 1;
  }

  console.log("Writer throughput and latency, timed window only (setup excluded)\n");
  writerTable(groups);
  console.log("\nProjection inside the window, and catch-up measured separately\n");
  projectionTable(groups);
  console.log("\nResources, attributed per process\n");
  resourceTable(groups);

  const alone = groups.get("writer-alone") ?? [];
  const withProjector = groups.get("independent-projector") ?? [];
  if (alone.length > 0 && withProjector.length > 0) {
    const a = median(alone.map((r) => r.acceptedPerSecond));
    const b = median(withProjector.map((r) => r.acceptedPerSecond));
    const aLo = Math.min(...alone.map((r) => r.acceptedPerSecond));
    const aHi = Math.max(...alone.map((r) => r.acceptedPerSecond));
    const bLo = Math.min(...withProjector.map((r) => r.acceptedPerSecond));
    const bHi = Math.max(...withProjector.map((r) => r.acceptedPerSecond));
    const overlap = bHi >= aLo && aHi >= bLo;
    console.log(`\n  an INDEPENDENT projector process changes writer throughput by `
      + `${num(((b - a) / a) * 100, 1)}% at the median (${num(a)} -> ${num(b)} accepted/s).`);
    console.log(`  observed ranges ${num(aLo)}-${num(aHi)} and ${num(bLo)}-${num(bHi)}: `
      + `${overlap ? "THEY OVERLAP, so this measurement does not establish an effect"
        : "they do not overlap, so the effect is real"}.`);
    console.log("  the processes still share two vCPUs and one disk; zero interference is not claimed.");
  }

  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `isolation-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "G", measurement: "independent projector process",
    environment: env, wallClockSeconds: (Date.now() - started) / 1000,
    repeats, commands, backlog, results: all, warmUpDiscarded: warm,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\nraw results: ${file}`);
}

void main();
