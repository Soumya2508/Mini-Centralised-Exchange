/**
 * Experiments 1 and 2 — PostgreSQL contention, and the cost of durability.
 */
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import pg from "pg";

import { captureEnvironment } from "./harness.js";
import {
  PRIMARY, buildTakers, liquidityCheck, runBus, runPostgresBaseline,
  type Run, type Workload, type WaitProfile,
} from "./final.bench.js";

const pad = (s: string, n: number): string => s.padEnd(n);
const num = (v: number, d = 0): string =>
  v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const median = (xs: readonly number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/**
 * The run that produced the median throughput.
 *
 * Latency must be quoted from THIS run, not from whichever happened to finish
 * last. Reporting a median rate beside another run's latency describes a
 * configuration that was never observed: the non-durable row published a p95
 * of 1.08 ms taken from a 32,876/s run while its median run, at 28,100/s, had
 * a p95 of 2.55 ms - more than double.
 */
const representative = (runs: readonly Run[]): Run | undefined => {
  if (runs.length === 0) return undefined;
  const target = median(runs.map((r) => r.acceptedPerSecond));
  return runs.find((r) => r.acceptedPerSecond === target) ?? runs[0];
};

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

function runRow(r: Run, rates: readonly number[]): string {
  return pad(`  ${r.configuration}`, 54)
    + pad(num(r.acceptedPerSecond), 14)
    + pad(rates.length < 2 ? "-" : `${num(Math.min(...rates))}-${num(Math.max(...rates))}`, 15)
    + pad(num(r.latency.meanMs, 2), 8)
    + pad(num(r.latency.p50Ms, 2), 8)
    + pad(num(r.latency.p95Ms, 2), 8)
    + pad(num(r.latency.p99Ms, 2), 8)
    + (r.unexpectedFailures === 0 ? "0" : `${String(r.unexpectedFailures)} <-- INVALID`);
}

// Latency columns come from the median-throughput run, so every row describes
// one observed run rather than a rate from one and a latency from another.
const HEADER = pad("configuration", 54) + pad("median acc/s", 14) + pad("range", 15)
  + pad("mean", 8) + pad("p50", 8) + pad("p95", 8) + pad("p99", 8) + "fail";

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const repeats = Math.max(1, Number(process.env["REPEATS"] ?? 5));
  const sweepRepeats = Math.max(1, Number(process.env["SWEEP_REPEATS"] ?? 3));

  const primary: Workload = {
    ...PRIMARY,
    commands: Number(process.env["COMMANDS"] ?? PRIMARY.commands),
    warmup: Number(process.env["WARMUP"] ?? PRIMARY.warmup),
  };
  const sweep: Workload = {
    ...primary,
    commands: Number(process.env["SWEEP_COMMANDS"] ?? 1_200),
    warmup: Number(process.env["SWEEP_WARMUP"] ?? 150),
  };
  const levels = (process.env["LEVELS"] ?? "1,5,10,25,50")
    .split(",").map((x) => Number(x.trim())).filter((x) => x > 0);

  const liquidity = liquidityCheck(primary);
  console.log(`Final performance verification - commit ${commit}`);
  console.log(`node ${env.nodeVersion}, ${env.cpuCount} vCPU, PostgreSQL fsync=on\n`);
  console.log("Shared contract");
  console.log("---------------");
  console.log(`  market            BTC/USDT, 8/6 decimals, tick 0.01, lot 0.0001`);
  console.log(`  accounts          ${primary.takers} takers + 1 maker, all funded`);
  console.log(`  resting book      ${primary.restingOrders} sells x `
    + `${num(Number(primary.lotsPerResting))} lots = ${num(Number(liquidity.supplied))} lots of depth`);
  console.log(`  workload          every command is a UNIQUE funded buy of 1 lot priced`);
  console.log(`                    above the whole book, so all of them cross and trade`);
  console.log(`  demand            ${num(Number(liquidity.demanded))} lots against `
    + `${num(Number(liquidity.supplied))} supplied `
    + `(${num(Number(liquidity.supplied) / Number(liquidity.demanded), 1)}x headroom)`);
  console.log(`  timed commands    ${num(primary.commands)} (primary), ${num(sweep.commands)} (sweep)`);
  console.log(`  warm-up           ${num(primary.warmup)} commands, discarded`);
  console.log(`  boundary          submission -> acknowledgement, per command`);
  console.log(`  throughput        NEWLY ACCEPTED orders per second`);
  console.log(`  repeats           ${repeats} (primary), ${sweepRepeats} (sweep)\n`);

  const record: Record<string, Run[]> = {};
  const keep = (key: string, r: Run): void => {
    (record[key] ??= []).push(r);
  };

  // ── Experiment 1: PostgreSQL saturation ──
  console.log("=".repeat(110));
  console.log("Experiment 1 - PostgreSQL contention under concurrency");
  console.log("=".repeat(110));
  console.log("\nThe baseline serialises every command on a single `counters` row taken FOR UPDATE");
  console.log("before any mutable state is read. Clients queue on that gate.\n");

  const pgRows: Array<{ clients: number; rates: number[]; representative: Run }> = [];
  for (const clients of levels) {
    const group: Run[] = [];
    for (let i = 0; i < sweepRepeats; i++) {
      await freshDatabase("final_pg");
      const takers = buildTakers(sweep, `pg${String(clients)}r${String(i)}`);
      const { run } = await runPostgresBaseline(sweep, takers, clients, "final_pg", false);
      group.push(run);
      keep(`pg@${String(clients)}`, run);
    }
    const rep = representative(group);
    if (rep !== undefined) {
      pgRows.push({ clients, rates: group.map((r) => r.acceptedPerSecond), representative: rep });
      console.log(`  ${String(clients)} client(s): median ${num(rep.acceptedPerSecond)} acc/s, `
        + `p50 ${num(rep.latency.p50Ms, 2)} ms, p99 ${num(rep.latency.p99Ms, 2)} ms`);
    }
  }

  console.log(`\n${pad("clients", 10)}${pad("median acc/s", 15)}${pad("range", 17)}`
    + `${pad("mean", 9)}${pad("p50", 9)}${pad("p95", 9)}${pad("p99", 9)}match%`);
  console.log("-".repeat(88));
  for (const row of pgRows) {
    console.log(pad(String(row.clients), 10)
      + pad(num(median(row.rates)), 15)
      + pad(row.rates.length < 2 ? "-" : `${num(Math.min(...row.rates))}-${num(Math.max(...row.rates))}`, 17)
      + pad(num(row.representative.latency.meanMs, 2), 9)
      + pad(num(row.representative.latency.p50Ms, 2), 9)
      + pad(num(row.representative.latency.p95Ms, 2), 9)
      + pad(num(row.representative.latency.p99Ms, 2), 9)
      + num(row.representative.matchRatePercent, 2));
  }

  // Wait-event profile at the primary concurrency.
  console.log("\nBackend wait-event SAMPLES at 25 clients (not a time integral)\n");
  await freshDatabase("final_pg_prof");
  const profiled = await runPostgresBaseline(
    sweep, buildTakers(sweep, "pgprof"), primary.clients, "final_pg_prof", true);
  let waits: WaitProfile | null = profiled.waits;
  if (waits !== null && waits.samples > 0) {
    const groups: Record<string, number> = {
      "lock waits": 0, "I/O waits": 0, "WAL synchronisation": 0,
      "other waits": 0, "actively executing": 0, "idle in transaction": 0, idle: 0,
    };
    const add = (name: string, count: number): void => {
      groups[name] = (groups[name] ?? 0) + count;
    };
    for (const [key, count] of Object.entries(waits.byState)) {
      const lower = key.toLowerCase();
      if (lower.startsWith("idle in transaction")) add("idle in transaction", count);
      else if (lower.startsWith("idle")) add("idle", count);
      else if (lower.includes("lock|")) add("lock waits", count);
      else if (lower.includes("io|walsync") || lower.includes("io|walwrite")) {
        add("WAL synchronisation", count);
      } else if (lower.includes("io|")) add("I/O waits", count);
      else if (lower.includes("|none")) add("actively executing", count);
      else add("other waits", count);
    }
    const active = Object.entries(groups)
      .filter(([k]) => k !== "idle" && k !== "idle in transaction")
      .reduce((t, [, v]) => t + v, 0);
    console.log(`  ${num(waits.samples)} samples over the timed window, `
      + `${num(active)} of them from backends not idle\n`);
    for (const [name, count] of Object.entries(groups)) {
      if (count === 0) continue;
      const share = active === 0 ? 0 : (count / active) * 100;
      const note = name === "idle" || name === "idle in transaction"
        ? "(excluded from the share)" : `${num(share, 1)}% of non-idle samples`;
      console.log(`  ${pad(name, 24)}${pad(num(count), 9)}${note}`);
    }
    console.log("\n  Top raw states:");
    const top = Object.entries(waits.byState).sort((a, b) => b[1] - a[1]).slice(0, 8);
    for (const [key, count] of top) console.log(`    ${pad(key, 44)}${num(count)}`);
  } else {
    console.log("  no samples were collected");
  }
  console.log(`\n  Client-side elapsed time inside submissions: `
    + `${num(profiled.gateSeconds, 1)} s of client-time across `
    + `${String(primary.clients)} clients, which includes waiting for the gate. `
    + `\n  This is NOT comparable with the backend sample shares above and is not `
    + `converted into one.`);

  // ── Experiment 1c: against non-durable single-writer ──
  console.log(`\nAgainst non-durable single-writer execution, same workload, `
    + `same ${String(primary.clients)} clients\n`);
  console.log(HEADER);
  console.log("-".repeat(110));

  const pgGroup: Run[] = [];
  for (let i = 0; i < repeats; i++) {
    await freshDatabase("final_pg_primary");
    const { run } = await runPostgresBaseline(
      primary, buildTakers(primary, `pgp${String(i)}`), primary.clients,
      "final_pg_primary", false);
    pgGroup.push(run);
    keep("pg@primary", run);
  }
  const pgPrimary = pgGroup.map((r) => r.acceptedPerSecond);
  const pgPrimaryRun = representative(pgGroup);
  if (pgPrimaryRun !== undefined) console.log(runRow(pgPrimaryRun, pgPrimary));

  const modeRates: Record<string, number[]> = {};
  const modeLast: Record<string, Run> = {};
  for (const mode of ["non-durable", "per-decision", "group-commit"] as const) {
    const group: Run[] = [];
    for (let i = 0; i < repeats; i++) {
      group.push(await runBus(
        mode, primary, buildTakers(primary, `${mode}${String(i)}`), primary.clients));
      keep(`${mode}@primary`, group[group.length - 1] as Run);
    }
    modeRates[mode] = group.map((r) => r.acceptedPerSecond);
    const rep = representative(group);
    // Named `modeLast` historically; it now holds the median-throughput run.
    if (rep !== undefined) {
      modeLast[mode] = rep;
      console.log(runRow(rep, modeRates[mode] ?? []));
    }
  }

  // ── Experiment 2: durability ──
  console.log(`\n${"=".repeat(110)}`);
  console.log("Experiment 2 - the cost of durability, and what group commit recovers");
  console.log("=".repeat(110));
  console.log(`\nAll three through ONE submission interface (CommandBus), same workload,`);
  console.log(`same ${String(primary.clients)} clients. Only the journal differs.\n`);

  console.log(pad("configuration", 54) + pad("acc/s", 10) + pad("fsyncs", 10)
    + pad("batch", 9) + pad("WAL MiB", 10) + pad("p95", 9) + "match%");
  console.log("-".repeat(110));
  for (const mode of ["non-durable", "per-decision", "group-commit"] as const) {
    const r = modeLast[mode];
    if (r === undefined) continue;
    console.log(pad(`  ${r.configuration}`, 54)
      + pad(num(median(modeRates[mode] ?? [])), 10)
      + pad(r.fsyncs === null ? "-" : num(r.fsyncs), 10)
      + pad(r.meanBatchSize === null ? "-" : num(r.meanBatchSize, 1), 9)
      + pad(r.walBytes === null ? "-" : num(r.walBytes / 1024 / 1024, 2), 10)
      + pad(num(r.latency.p95Ms, 2), 9)
      + num(r.matchRatePercent, 2));
  }

  const A = median(modeRates["non-durable"] ?? []);
  const B = median(modeRates["per-decision"] ?? []);
  const C = median(modeRates["group-commit"] ?? []);
  console.log("\nDerived figures (medians above)\n");
  if (A > 0 && B > 0 && C > 0) {
    const loss = ((A - B) / A) * 100;
    const improvement = C / B;
    const recovered = A - B === 0 ? Number.NaN : ((C - B) / (A - B)) * 100;
    const relative = (C / A) * 100;
    console.log(`  per-decision durability throughput loss   (A-B)/A  = ${num(loss, 1)}%`);
    console.log(`  group commit over per-decision fsync      C/B      = ${num(improvement, 2)}x`);
    console.log(`  fraction of lost throughput recovered     (C-B)/(A-B) = `
      + `${Number.isNaN(recovered) ? "undefined" : `${num(recovered, 1)}%`}`);
    console.log(`  group commit relative to non-durable      C/A      = ${num(relative, 1)}%`);
    if (C > A) {
      console.log("\n  NOTE: C exceeds A, which cannot be a real effect - durability cannot");
      console.log("  make the system faster. Treat the recovered fraction as unresolved and");
      console.log("  read the ranges above.");
    }
  }

  // ── one client ──
  console.log("\nOne client, same workload - where batching has nothing to amortise\n");
  console.log(HEADER);
  console.log("-".repeat(110));
  for (const mode of ["non-durable", "per-decision", "group-commit"] as const) {
    const group: Run[] = [];
    for (let i = 0; i < Math.min(3, repeats); i++) {
      group.push(await runBus(mode, sweep, buildTakers(sweep, `${mode}1c${String(i)}`), 1));
      keep(`${mode}@1`, group[group.length - 1] as Run);
    }
    const rep = representative(group);
    if (rep !== undefined) console.log(runRow(rep, group.map((r) => r.acceptedPerSecond)));
  }

  // ── batching across concurrency ──
  console.log("\nGroup commit across concurrency - batch size is the mechanism\n");
  console.log(pad("clients", 10) + pad("acc/s", 12) + pad("fsyncs", 10)
    + pad("mean batch", 13) + pad("p95", 9) + "match%");
  console.log("-".repeat(70));
  for (const clients of levels) {
    const run = await runBus(
      "group-commit", sweep, buildTakers(sweep, `gc${String(clients)}`), clients);
    keep(`group-commit@${String(clients)}`, run);
    console.log(pad(String(clients), 10)
      + pad(num(run.acceptedPerSecond), 12)
      + pad(num(run.fsyncs ?? 0), 10)
      + pad(num(run.meanBatchSize ?? 0, 2), 13)
      + pad(num(run.latency.p95Ms, 2), 9)
      + num(run.matchRatePercent, 2));
  }

  const failures = Object.values(record).flat()
    .reduce((t, r) => t + r.unexpectedFailures, 0);
  const duplicates = Object.values(record).flat()
    .reduce((t, r) => t + r.cachedDuplicates, 0);
  const rejections = Object.values(record).flat()
    .reduce((t, r) => t + r.businessRejections, 0);
  console.log(`\nAcross every run: ${num(failures)} unexpected failures, `
    + `${num(duplicates)} cached duplicates, ${num(rejections)} business rejections, `
    + `\n${num(Object.values(record).flat().reduce((t, r) => t + r.admissionRefusals, 0))}`
    + " admission refusals. All four should be zero: the workload is unique, funded"
    + "\nand always crossing, so anything else means something other than matching was"
    + " measured.");
  if (failures > 0) process.exitCode = 1;

  fs.mkdirSync("bench/results", { recursive: true });
  const file = `bench/results/final-e12-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  // BigInt is not JSON-serialisable; the workload carries lot counts as one.
  fs.writeFileSync(file, JSON.stringify({
    environment: env, primary, sweep, levels, repeats, sweepRepeats,
    runs: record, waits, gateSeconds: profiled.gateSeconds,
  }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(`\nraw results: ${file}`);
}

await main();
