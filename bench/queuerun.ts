/** Stage C benchmark runner. Writes raw results beside the Stage A and B ones. */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { captureEnvironment, formatNs } from "./harness.js";
import { runQueueBenchmarks } from "./queue.bench.js";

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const started = Date.now();

  console.log(`Stage C queue benchmarks - commit ${commit}, node ${env.nodeVersion}, ${env.cpuCount} vCPU\n`);
  const repeats = Number(process.env["REPEATS"] ?? 5);
  const { results, paired, limitations } = await runQueueBenchmarks(repeats);

  const pad = (x: string, n: number): string => x.padEnd(n);
  const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });
  console.log(pad("benchmark", 40) + pad("sub", 5) + pad("exec/s (min-max)", 28) + pad("attempt/s", 11) +
    pad("trades/s", 10) + pad("service p50", 12) + pad("qwait p50", 11) + pad("qwait p99", 11) + "highwater");
  console.log("-".repeat(136));
  for (const r of results) {
    const range = `${num(r.medianUniqueExecutionsPerSecond)} (${num(r.minUniqueExecutionsPerSecond)}-${num(r.maxUniqueExecutionsPerSecond)})`;
    console.log(
      pad(r.name, 40) + pad(String(r.submitters), 5) + pad(range, 28) +
      pad(num(r.medianAttemptedPerSecond), 11) + pad(num(r.medianTradesPerSecond), 10) +
      pad(r.medianEngineServiceP50Ns === null ? "-" : formatNs(r.medianEngineServiceP50Ns), 12) +
      pad(r.medianQueueWaitP50Ns === null ? "-" : formatNs(r.medianQueueWaitP50Ns), 11) +
      pad(r.medianQueueWaitP99Ns === null ? "-" : formatNs(r.medianQueueWaitP99Ns), 11) +
      num(r.maxHighWaterQueueDepth),
    );
  }

  console.log(`\npaired direct-vs-bus overhead, alternating arms within one process:`);
  for (const pr of paired) {
    console.log(`  ${pr.submitters} submitter${pr.submitters === 1 ? " " : "s"}: direct ${pr.medianDirectMs.toFixed(1)} ms, bus ${pr.medianBusMs.toFixed(1)} ms,` +
      ` difference ${pr.medianDifferenceMs.toFixed(1)} ms (${pr.medianOverheadPercent.toFixed(1)}%, ${formatNs(pr.medianPerCommandOverheadNs)}/command),` +
      ` bus slower in ${pr.pairsBusSlower}/${pr.pairs} pairs`);
  }

  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `queue-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "C", environment: env, repeats, wallClockSeconds: (Date.now() - started) / 1000, limitations, paired, results,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\n${results.length} benchmarks, ${((Date.now() - started) / 1000).toFixed(1)}s total`);
  console.log(`raw results: ${file}`);
}

void main();
