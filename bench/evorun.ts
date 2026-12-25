/**
 * Run the evolution comparison and print it.
 *
 * Every configuration, one session, one workload. Ratios are computed only
 * between rows measured here.
 */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import pg from "pg";

import { captureEnvironment } from "./harness.js";
import {
  DEFAULT_WORKLOAD, buildCommands, runHttp, runMemory, runPostgres, runDurable,
  runWithProjector, type Measurement, type Workload,
} from "./evolution.bench.js";

const pad = (s: string, n: number): string => s.padEnd(n);
const num = (v: number, d = 0): string =>
  v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

async function freshDatabase(name: string): Promise<void> {
  const admin = new pg.Client({
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    user: process.env["PGUSER"] ?? "postgres",
    database: "postgres",
  });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const workload: Workload = {
    ...DEFAULT_WORKLOAD,
    commands: Number(process.env["COMMANDS"] ?? DEFAULT_WORKLOAD.commands),
    restingOrders: Number(process.env["RESTING"] ?? DEFAULT_WORKLOAD.restingOrders),
  };
  const commands = buildCommands(workload);

  const intents = { rest: 0, cross: 0, duplicate: 0, reject: 0 };
  for (const c of commands) intents[c.intent] += 1;

  console.log(`Architectural evolution - one session, one workload - commit ${commit}`);
  console.log(`node ${env.nodeVersion}, ${env.cpuCount} vCPU`);
  console.log(`workload: ${num(workload.commands)} commands over `
    + `${num(workload.restingOrders)} resting orders, ${workload.users} accounts, `
    + `seed ${workload.seed}`);
  console.log(`  intended: ${intents.rest} resting, ${intents.cross} crossing, `
    + `${intents.duplicate} duplicate, ${intents.reject} unfundable`);
  console.log("setup (funding and the resting book) is excluded from every timed window\n");

  // Repeats, because a single run on a shared two-vCPU container is noisy
  // enough to reorder adjacent configurations. An early single-run comparison
  // put the projector row ABOVE group commit alone, which is not a thing that
  // can be true - it was variation, and reporting it as a result would have
  // been reporting noise.
  const repeats = Math.max(1, Number(process.env["REPEATS"] ?? 3));
  const runs = new Map<string, Measurement[]>();
  const record = (m: Measurement): void => {
    const list = runs.get(m.configuration) ?? [];
    list.push(m);
    runs.set(m.configuration, list);
  };
  const catchUps: number[] = [];
  let projectorFailures = 0;

  for (let r = 1; r <= repeats; r++) {
    console.log(`run ${String(r)} of ${String(repeats)}`);

    console.log("  PostgreSQL ACID baseline ...");
    await freshDatabase("evo_pg");
    record(await runPostgres(workload, commands, "evo_pg"));

    console.log("  in-memory, no durability ...");
    record(runMemory(workload, commands));

    console.log("  WAL, one fsync per decision ...");
    record(await runDurable(workload, commands, "per-decision"));

    console.log("  WAL, group commit ...");
    record(await runDurable(workload, commands, "group-commit"));

    console.log("  group commit + independent projector ...");
    await freshDatabase("evo_proj");
    const withProjector = await runWithProjector(workload, commands, "evo_proj");
    record(withProjector.measurement);
    catchUps.push(withProjector.catchUpMs);
    projectorFailures += withProjector.projectorFailures;

    console.log("  end to end over HTTP ...");
    record(await runHttp(workload, commands));
  }

  const ORDER = [
    "PostgreSQL, fully transactional",
    "in-memory, no durability",
    "WAL, one fsync per decision",
    "WAL, group commit",
    "WAL, group commit + independent projector",
    "end to end over HTTP",
  ];
  const median = (xs: readonly number[]): number => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  const representative = (name: string): Measurement | undefined => {
    const list = runs.get(name);
    if (list === undefined || list.length === 0) return undefined;
    const target = median(list.map((m) => m.newlyAcceptedPerSecond));
    return list.find((m) => m.newlyAcceptedPerSecond === target) ?? list[0];
  };
  const results: Measurement[] = ORDER
    .map(representative)
    .filter((m): m is Measurement => m !== undefined);
  const catchUpMs = catchUps.length === 0 ? null : median(catchUps);

  // ── outcomes ──
  console.log("\nOutcomes, separated. Only `new` represents first-time work.\n");
  console.log(pad("configuration", 44) + pad("new", 8) + pad("cached", 8)
    + pad("rejects", 9) + pad("refused", 9) + pad("trades", 8) + "unexpected");
  console.log("-".repeat(94));
  for (const r of results) {
    const o = r.outcomes;
    console.log(pad(`  ${r.configuration}`, 44)
      + pad(num(o.newlyAccepted), 8) + pad(num(o.cachedDuplicates), 8)
      + pad(num(o.businessRejections), 9) + pad(num(o.admissionRefusals), 9)
      + pad(num(o.trades), 8)
      + (o.unexpectedFailures === 0 ? "0" : `${num(o.unexpectedFailures)}  <-- INVALIDATES`));
  }

  // ── throughput ──
  console.log(`\nThroughput over newly accepted commands only. Median of `
    + `${String(repeats)} run(s), with the full range.\n`);
  console.log(pad("configuration", 44) + pad("median/s", 11) + pad("range", 17)
    + pad("p50", 10) + pad("p99", 10) + "batch");
  console.log("-".repeat(100));
  for (const r of results) {
    const list = runs.get(r.configuration) ?? [];
    const rates = list.map((m) => m.newlyAcceptedPerSecond);
    const lo = Math.min(...rates);
    const hi = Math.max(...rates);
    console.log(pad(`  ${r.configuration}`, 44)
      + pad(num(median(rates)), 11)
      + pad(repeats === 1 ? "-" : `${num(lo)}-${num(hi)}`, 17)
      + pad(`${num(r.latencyP50Ms, 2)} ms`, 10)
      + pad(`${num(r.latencyP99Ms, 2)} ms`, 10)
      + (r.meanBatchSize === null ? "-" : num(r.meanBatchSize, 1)));
  }

  // Overlapping ranges mean the ordering of two rows is not established.
  const overlaps: string[] = [];
  for (let i = 0; i < results.length; i++) {
    for (let j = i + 1; j < results.length; j++) {
      const a = runs.get(results[i]?.configuration ?? "") ?? [];
      const b = runs.get(results[j]?.configuration ?? "") ?? [];
      if (a.length < 2 || b.length < 2) continue;
      const ar = a.map((m) => m.newlyAcceptedPerSecond);
      const br = b.map((m) => m.newlyAcceptedPerSecond);
      if (Math.min(...ar) <= Math.max(...br) && Math.min(...br) <= Math.max(...ar)) {
        overlaps.push(`${results[i]?.configuration ?? ""} and ${results[j]?.configuration ?? ""}`);
      }
    }
  }
  if (overlaps.length > 0) {
    console.log("\n  Ranges OVERLAP for these pairs, so their relative order is not");
    console.log("  established by this run and no ratio between them should be quoted:");
    for (const pair of overlaps) console.log(`    - ${pair}`);
  }

  // ── ratios, only between rows measured here ──
  const find = (name: string): Measurement | undefined =>
    results.find((r) => r.configuration === name);
  const acid = find("PostgreSQL, fully transactional");
  const memory = find("in-memory, no durability");
  const perDecision = find("WAL, one fsync per decision");
  const group = find("WAL, group commit");

  console.log("\nRatios. Every one of these compares two rows measured above,");
  console.log("in the same session, under the same workload.\n");
  const ratio = (a: Measurement | undefined, b: Measurement | undefined, label: string): void => {
    if (a === undefined || b === undefined) return;
    console.log(`  ${label}: ${num(a.newlyAcceptedPerSecond / b.newlyAcceptedPerSecond, 1)}x`);
  };
  ratio(memory, acid, "in-memory over PostgreSQL ACID          ");
  ratio(perDecision, acid, "per-decision WAL over PostgreSQL ACID  ");
  ratio(group, acid, "group commit over PostgreSQL ACID      ");
  ratio(group, perDecision, "group commit over per-decision WAL     ");
  ratio(memory, group, "in-memory over group commit (durability cost)");

  if (catchUpMs !== null) {
    console.log(`\nProjection catch-up after the write window: ${num(catchUpMs)} ms (median)`);
    console.log(`Projector errors during the run: ${num(projectorFailures)}`);
  }

  const unexpected = [...runs.values()].flat()
    .reduce((t, r) => t + r.outcomes.unexpectedFailures, 0);
  if (unexpected > 0) {
    console.log(`\nINVALID: ${num(unexpected)} unexpected failure(s). These figures `
      + "describe a run that did not complete correctly and must not be quoted.");
    process.exitCode = 1;
  }

  console.log("\nThis machine: " + `${env.cpuCount} vCPU, storage mounted nobarrier, so fsync `
    + "issues no device cache flush.\nNo figure here demonstrates power-loss durability. "
    + "Absolute numbers are not predictive\nof other hardware; the ratios between these rows are "
    + "what this comparison establishes.");

  fs.mkdirSync("bench/results", { recursive: true });
  const file = `bench/results/evolution-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.writeFileSync(file, JSON.stringify({
    environment: env, workload, repeats,
    representative: results,
    allRuns: Object.fromEntries(runs),
    catchUpMs, catchUps, projectorFailures,
  }, null, 2));
  console.log(`\nraw results: ${file}`);
}

await main();
