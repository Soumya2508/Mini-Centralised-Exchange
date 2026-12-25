/** Stage G projection and isolation benchmark runner. */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { captureEnvironment } from "./harness.js";
import {
  runScenario, explainPlans, freshDb, installExactTypeParsers, MARKET, MARKET_INPUT,
  usdt, btc, type ProjectionResult, type Scenario,
} from "./projection.bench.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { ProjectionWorker } from "../src/readmodel/worker.js";

const num = (n: number, d = 0): string => n.toLocaleString("en-US", { maximumFractionDigits: d });
const pad = (s: string, n: number): string => s.padEnd(n);
const orDash = (v: number | null, d = 0): string => (v === null ? "-" : num(v, d));

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

const LABELS: Record<Scenario, string> = {
  "writer-alone": "1. writer alone",
  "writer-plus-projector": "2. + projector",
  "writer-plus-projector-and-reads": "3. + projector + reads",
  "writer-projector-stopped": "4. projector stopped",
  "writer-during-catchup": "5. during catch-up",
};

function table(groups: ReadonlyMap<Scenario, readonly ProjectionResult[]>): void {
  console.log(pad("scenario", 24) + pad("accepted/s", 13) + pad("spread", 17) + pad("p50", 10)
    + pad("p95", 10) + pad("p99", 11) + pad("batch", 8) + "WAL B/s");
  console.log("-".repeat(104));
  for (const [scenario, runs] of groups) {
    const rates = runs.map((r) => r.acceptedPerSecond);
    console.log(pad(`  ${LABELS[scenario]}`, 24)
      + pad(num(median(rates)), 13)
      + pad(`${num(Math.min(...rates))}-${num(Math.max(...rates))}`, 17)
      + pad(`${num(median(runs.map((r) => r.latencyP50Us)) / 1000, 1)} ms`, 10)
      + pad(`${num(median(runs.map((r) => r.latencyP95Us)) / 1000, 1)} ms`, 10)
      + pad(`${num(median(runs.map((r) => r.latencyP99Us)) / 1000, 1)} ms`, 11)
      + pad(num(median(runs.map((r) => r.meanBatchSize)), 1), 8)
      + num(median(runs.map((r) => r.walBytesPerSecond))));
  }
}

function projectionTable(groups: ReadonlyMap<Scenario, readonly ProjectionResult[]>): void {
  console.log(pad("scenario", 24) + pad("proj dec/s", 12) + pad("batches", 10) + pad("mean batch", 12)
    + pad("txn p50", 11) + pad("txn p99", 11) + pad("lag@end", 10) + pad("catch-up", 11) + "read p50");
  console.log("-".repeat(112));
  for (const [scenario, runs] of groups) {
    if (runs[0]?.projectionDecisionsPerSecond === null && runs[0]?.readQueries === 0) continue;
    console.log(pad(`  ${LABELS[scenario]}`, 24)
      + pad(orDash(median(runs.map((r) => r.projectionDecisionsPerSecond ?? 0)) || null), 12)
      + pad(orDash(median(runs.map((r) => r.projectionBatches ?? 0)) || null), 10)
      + pad(orDash(median(runs.map((r) => r.meanProjectionBatch ?? 0)) || null, 1), 12)
      + pad(`${orDash(median(runs.map((r) => r.projectionTxnLatencyP50Us ?? 0)) / 1000 || null, 1)} ms`, 11)
      + pad(`${orDash(median(runs.map((r) => r.projectionTxnLatencyP99Us ?? 0)) / 1000 || null, 1)} ms`, 11)
      + pad(orDash(median(runs.map((r) => r.lagAtEndDecisions ?? 0))), 10)
      + pad(`${orDash(median(runs.map((r) => r.catchUpMs ?? 0)) || null)} ms`, 11)
      + `${orDash(median(runs.map((r) => r.readQueryP50Us ?? 0)) / 1000 || null, 1)} ms`);
  }
}

async function plans(): Promise<Record<string, string>> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gplans-"));
  const { db, drop } = await freshDb("plans");
  try {
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
      idempotencyCapacity: 200_000,
    });
    x.announceBoundaryTo(5);
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000_000) } });
    await x.submitAdmin({ command: { kind: "credit", userId: 2, asset: "BTC", amount: btc(100_000) } });
    // A populated fixture: a deep book plus a long trade history.
    const resting: Promise<unknown>[] = [];
    for (let i = 0; i < 4_000; i++) {
      resting.push(x.submit({
        command: { kind: "place", userId: 2, side: "sell", price: usdt(200 + (i % 2_000)), quantity: btc(0.01) },
      }));
      if (resting.length >= 256) await Promise.all(resting.splice(0));
    }
    await Promise.all(resting);
    await x.submit({ command: { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(1_000) } });
    const buys: Promise<unknown>[] = [];
    for (let i = 0; i < 4_000; i++) {
      buys.push(x.submit({ command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.0001) } }));
      if (buys.length >= 256) await Promise.all(buys.splice(0));
    }
    await Promise.all(buys);
    const worker = new ProjectionWorker(db, directory, MARKET, {
      pollMs: 1, stopWhenIdle: true, maxDecisionsPerBatch: 400,
    });
    await worker.run();
    await db.query("ANALYZE readmodel.orders");
    await db.query("ANALYZE readmodel.trades");
    const counts = await db.query(
      `SELECT (SELECT count(*) FROM readmodel.orders) AS orders,
              (SELECT count(*) FROM readmodel.trades) AS trades`);
    const c = counts.rows[0] as Record<string, unknown>;
    console.log(`\nQuery plans on a populated fixture (${String(c["orders"])} orders, ${String(c["trades"])} trades)\n`);
    const result = await explainPlans(db);
    await x.shutdown();
    return result;
  } finally {
    await drop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  installExactTypeParsers();
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const started = Date.now();
  const repeats = Number(process.env["REPEATS"] ?? 3);
  const commands = Number(process.env["COMMANDS"] ?? 8_000);

  console.log(`Stage G projection benchmarks - commit ${commit}, node ${env.nodeVersion}, ${env.cpuCount} vCPU`);
  console.log(`${repeats} repeats of ${num(commands)} commands, interleaved\n`);

  const order: Scenario[] = [
    "writer-alone", "writer-plus-projector", "writer-plus-projector-and-reads",
    "writer-projector-stopped", "writer-during-catchup",
  ];
  const groups = new Map<Scenario, ProjectionResult[]>();
  const all: ProjectionResult[] = [];
  const warmUp: ProjectionResult[] = [];

  // One WARM-UP pass over every scenario, discarded. The first run of a
  // scenario pays JIT compilation, page-cache population and PostgreSQL plan
  // caching, and in an earlier version of this benchmark that cost landed
  // entirely on whichever scenario ran first - widening its range enough to
  // overlap every other scenario and make the comparison say nothing.
  for (const scenario of order) {
    warmUp.push(await runScenario(scenario, Math.min(commands, 2_000)));
  }
  console.log(`warm-up discarded: ${warmUp.map((w) => num(w.acceptedPerSecond)).join(", ")} accepted/s\n`);

  // Interleaved, so a drift in machine speed does not land on one scenario.
  for (let r = 0; r < repeats; r++) {
    for (const scenario of order) {
      const result = await runScenario(scenario, commands);
      all.push(result);
      const list = groups.get(scenario) ?? [];
      list.push(result);
      groups.set(scenario, list);
    }
  }

  console.log("Writer throughput and latency\n");
  table(groups);
  console.log("\nProjection progress, lag and read queries\n");
  projectionTable(groups);

  const alone = groups.get("writer-alone") ?? [];
  const withProjector = groups.get("writer-plus-projector") ?? [];
  if (alone.length > 0 && withProjector.length > 0) {
    const a = median(alone.map((r) => r.acceptedPerSecond));
    const b = median(withProjector.map((r) => r.acceptedPerSecond));
    const aLo = Math.min(...alone.map((r) => r.acceptedPerSecond));
    const aHi = Math.max(...alone.map((r) => r.acceptedPerSecond));
    const bLo = Math.min(...withProjector.map((r) => r.acceptedPerSecond));
    const bHi = Math.max(...withProjector.map((r) => r.acceptedPerSecond));
    const overlap = bHi >= aLo && aHi >= bLo;
    console.log(`\n  an active projector changes writer throughput by `
      + `${num(((b - a) / a) * 100, 1)}% at the median `
      + `(${num(a)} -> ${num(b)} accepted/s).`);
    console.log(`  observed ranges ${num(aLo)}-${num(aHi)} and ${num(bLo)}-${num(bHi)}: `
      + `${overlap ? "THEY OVERLAP, so this measurement does not establish an effect" : "they do not overlap, so the effect is real"}.`);
  }

  const plansResult = await plans();
  for (const [name, plan] of Object.entries(plansResult)) {
    const first = plan.split("\n")[0] ?? "";
    const timing = plan.split("\n").find((l) => l.includes("Execution Time")) ?? "";
    console.log(`  ${pad(name, 20)} ${first.trim().slice(0, 78)}`);
    if (timing !== "") console.log(`  ${pad("", 20)} ${timing.trim()}`);
  }

  fs.mkdirSync("bench/results", { recursive: true });
  const file = path.join("bench/results", `projection-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    stage: "G", environment: env, wallClockSeconds: (Date.now() - started) / 1000,
    repeats, commands, results: all, warmUpDiscarded: warmUp, plans: plansResult,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  console.log(`\nraw results: ${file}`);
}

void main();
