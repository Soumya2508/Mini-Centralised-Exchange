/**
 * Experiment 3 — run the projection comparison, then the live-writer case.
 */
import { execSync, spawn, type ChildProcessByStdio } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable } from "node:stream";
import pg from "pg";

import { captureEnvironment } from "./harness.js";
import { buildHistory, projectHistory, type ProjectionResult } from "./projection.final.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { MARKET_INPUT } from "./final.bench.js";

const QUOTE = 10n ** 6n;
const LOT = 10n ** 4n;
const MAKER = 100;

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

/**
 * The live case: an active writer with the independent projector alongside.
 *
 * Separate from the batching comparison above, and reported separately,
 * because it answers a different question: not "how fast can the projection
 * go" but "does it keep up".
 */
async function liveWriterAndProjector(orders: number, database: string): Promise<{
  writerPerSecond: number;
  projectionPerSecond: number;
  maxLagDecisions: number;
  finalLagDecisions: number;
  catchUpMs: number;
  projectedDecisions: number;
  targetDecisions: number;
}> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "proj-live-"));
  let projector: ChildProcessByStdio<null, Readable, Readable> | null = null;
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
    idempotencyCapacity: 400_000,
  });
  try {
    for (let u = 1; u <= 25; u++) {
      await exchange.submitAdmin({
        command: { kind: "credit", userId: u, asset: "USDT", amount: (10n ** 15n).toString() },
        idempotencyKey: `f${String(u)}`,
      });
    }
    await exchange.submitAdmin({
      command: { kind: "credit", userId: MAKER, asset: "BTC", amount: (10n ** 15n).toString() },
      idempotencyKey: "fm",
    });
    for (let i = 0; i < 60; i++) {
      await exchange.submit({
        command: {
          kind: "place", userId: MAKER, side: "sell",
          price: ((10_000n + BigInt(i)) * QUOTE).toString(),
          quantity: (5_000n * LOT).toString(),
        },
        idempotencyKey: `r${String(i)}`,
      });
    }
    exchange.announceBoundaryTo(25);

    projector = spawn(process.execPath, [
      path.resolve("build/src/readmodel/main.js"), "--wal", directory,
    ], {
      env: {
        ...process.env,
        PGHOST: process.env["PGHOST"] ?? "/tmp/pgrun",
        PGPORT: process.env["PGPORT"] ?? "5433",
        PGDATABASE: database,
        PGUSER: process.env["PGUSER"] ?? "postgres",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }) as ChildProcessByStdio<null, Readable, Readable>;

    let projected = 0;
    let buffer = "";
    const lagSamples: number[] = [];
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("projector never ready")); }, 60_000);
      projector?.stdout.setEncoding("utf8");
      projector?.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim().startsWith("{")) continue;
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          if (parsed["ready"] === true) { clearTimeout(timer); resolve(); }
          const batch = parsed["batch"] as Record<string, unknown> | undefined;
          if (batch !== undefined) {
            projected = Number(batch["toDecisionSeq"] ?? projected);
          }
        }
      });
      projector?.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`projector exited ${String(code)}`));
      });
    });
    await ready;

    // Sample the lag while the writer runs.
    let sampling = true;
    const sampler = (async (): Promise<void> => {
      while (sampling) {
        lagSamples.push(exchange.publishedBoundary().decisionSeq - projected);
        await new Promise<void>((r) => { setTimeout(r, 20); });
      }
    })();

    let index = 0;
    let accepted = 0;
    const started = process.hrtime.bigint();
    await Promise.all(Array.from({ length: 25 }, async () => {
      for (;;) {
        const i = index++;
        if (i >= orders) return;
        const r = await exchange.submit({
          command: {
            kind: "place", userId: 1 + (i % 25), side: "buy",
            price: (20_000n * QUOTE).toString(), quantity: LOT.toString(),
          },
          idempotencyKey: `t${String(i)}`,
        });
        if (r.status === "accepted" && !r.duplicate) accepted += 1;
      }
    }));
    const writeSeconds = Number(process.hrtime.bigint() - started) / 1e9;
    sampling = false;
    await sampler;

    const target = exchange.publishedBoundary().decisionSeq;
    const finalLag = target - projected;
    const catchStart = Date.now();
    while (projected < target && Date.now() - catchStart < 180_000) {
      await new Promise<void>((r) => { setTimeout(r, 20); });
    }
    const catchUpMs = Date.now() - catchStart;
    const totalSeconds = writeSeconds + catchUpMs / 1000;

    return {
      writerPerSecond: accepted / writeSeconds,
      projectionPerSecond: projected / totalSeconds,
      maxLagDecisions: lagSamples.length === 0 ? 0 : Math.max(...lagSamples),
      finalLagDecisions: finalLag,
      catchUpMs,
      projectedDecisions: projected,
      targetDecisions: target,
    };
  } finally {
    if (projector !== null) {
      projector.kill("SIGTERM");
      await new Promise<void>((r) => { setTimeout(r, 1_500); });
      if (projector.exitCode === null) projector.kill("SIGKILL");
    }
    await exchange.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const orders = Number(process.env["ORDERS"] ?? 6_000);
  const repeats = Math.max(1, Number(process.env["REPEATS"] ?? 3));

  console.log(`Experiment 3 - CQRS projection batching - commit ${commit}`);
  console.log(`node ${env.nodeVersion}, ${env.cpuCount} vCPU\n`);

  console.log("Building one committed history with the real exchange ...");
  const history = await buildHistory(25, orders, 60);
  console.log(`  ${num(history.decisions)} decisions, ${num(history.trades)} trades, `
    + `${num(history.bytes / 1024 / 1024, 2)} MiB of log\n`);

  console.log("Projecting that IDENTICAL history into two fresh isolated read models.");
  console.log("Both use the same Projector and the same applyBatch; only the batch");
  console.log("bound differs.\n");

  const results: ProjectionResult[] = [];
  const unbatched: ProjectionResult[] = [];
  const batched: ProjectionResult[] = [];
  for (let i = 0; i < repeats; i++) {
    await freshDatabase("final_proj_a");
    const a = await projectHistory(history, "final_proj_a", 1,
      "A. unbatched - one decision per transaction");
    unbatched.push(a);
    await freshDatabase("final_proj_b");
    const b = await projectHistory(history, "final_proj_b", 500,
      "B. batched - up to 500 decisions per transaction");
    batched.push(b);
    console.log(`  run ${String(i + 1)}: A ${num(a.decisionsPerSecond)} dec/s, `
      + `B ${num(b.decisionsPerSecond)} dec/s`);
  }
  const med = (xs: readonly ProjectionResult[], f: (r: ProjectionResult) => number): number => {
    const sorted = xs.map(f).sort((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };
  const pick = (xs: readonly ProjectionResult[]): ProjectionResult => {
    const target = med(xs, (r) => r.decisionsPerSecond);
    return xs.find((r) => r.decisionsPerSecond === target) ?? (xs[0] as ProjectionResult);
  };
  results.push(pick(unbatched), pick(batched));

  console.log(`\n${pad("configuration", 48)}${pad("dec/s", 11)}${pad("trades/s", 11)}`
    + `${pad("catch-up", 11)}${pad("batches", 10)}${pad("mean batch", 12)}txns`);
  console.log("-".repeat(112));
  for (const [i, r] of results.entries()) {
    const list = i === 0 ? unbatched : batched;
    console.log(pad(`  ${r.label}`, 48)
      + pad(num(med(list, (x) => x.decisionsPerSecond)), 11)
      + pad(num(med(list, (x) => x.tradesPerSecond)), 11)
      + pad(`${num(r.catchUpSeconds, 2)} s`, 11)
      + pad(num(r.batches), 10)
      + pad(num(r.meanBatchSize, 1), 12)
      + num(r.sqlTransactions));
  }

  console.log(`\n${pad("configuration", 48)}${pad("statements", 13)}`
    + `${pad("row writes", 12)}cursor`);
  console.log("-".repeat(100));
  for (const r of results) {
    console.log(pad(`  ${r.label}`, 48)
      + pad(r.sqlStatements === null ? "not measured" : num(r.sqlStatements), 13)
      + pad(num(r.rowWrites), 12)
      + `decision ${num(r.finalCursorDecisionSeq)} @ byte ${num(r.finalCursorWalOffset)}`);
  }

  const a = results[0];
  const b = results[1];
  if (a !== undefined && b !== undefined) {
    const aRate = med(unbatched, (x) => x.decisionsPerSecond);
    const bRate = med(batched, (x) => x.decisionsPerSecond);
    console.log(`\n  batched over unbatched: ${num(bRate / aRate, 2)}x`);
    console.log(`  transactions: ${num(a.sqlTransactions)} -> ${num(b.sqlTransactions)}`
      + ` (${num(a.sqlTransactions / Math.max(1, b.sqlTransactions), 1)}x fewer)`);
    if (a.sqlStatements !== null && b.sqlStatements !== null) {
      console.log(`  statements:   ${num(a.sqlStatements)} -> ${num(b.sqlStatements)}`
        + ` (${num(a.sqlStatements / Math.max(1, b.sqlStatements), 1)}x fewer)`);
    }
    console.log(`  row writes:   ${num(a.rowWrites)} -> ${num(b.rowWrites)}`
      + ` (${num(a.rowWrites / Math.max(1, b.rowWrites), 1)}x fewer - this is`
      + " coalescing, not statement batching)");

    // ── equivalence ──
    console.log("\n  Equivalent projected state:");
    const keys = Object.keys(a.state);
    let identical = true;
    for (const key of keys) {
      const left = a.state[key] ?? 0;
      const right = b.state[key] ?? 0;
      if (left !== right) {
        identical = false;
        console.log(`    DIFFER  ${pad(key, 20)}A=${num(left)}  B=${num(right)}`);
      }
    }
    const cursorSame = a.finalCursorDecisionSeq === b.finalCursorDecisionSeq
      && a.finalCursorWalOffset === b.finalCursorWalOffset;
    if (identical && cursorSame) {
      console.log(`    IDENTICAL across ${String(keys.length)} measures and the cursor:`);
      console.log(`      orders ${num(a.state["orders"] ?? 0)}, trades `
        + `${num(a.state["trades"] ?? 0)}, balances ${num(a.state["balances"] ?? 0)}`);
      console.log(`      traded quantity ${num(a.state["sumTradedQty"] ?? 0)}, `
        + `traded value ${num(a.state["sumTradedValue"] ?? 0)}`);
      console.log(`      available ${num(a.state["sumAvailable"] ?? 0)}, `
        + `locked ${num(a.state["sumLocked"] ?? 0)}`);
    } else if (!cursorSame) {
      console.log(`    DIFFER  cursor  A=${num(a.finalCursorDecisionSeq)}  `
        + `B=${num(b.finalCursorDecisionSeq)}`);
      process.exitCode = 1;
    }
    if (!identical) process.exitCode = 1;
  }

  // ── the live case ──
  console.log("\nSeparately: the independent projector alongside an ACTIVE writer.");
  console.log("This answers whether the read model keeps up, not how fast it can go.\n");
  await freshDatabase("final_proj_live");
  const live = await liveWriterAndProjector(orders, "final_proj_live");
  console.log(`  writer, 25 clients            ${num(live.writerPerSecond)} accepted/s`);
  console.log(`  projection, over the whole window  ${num(live.projectionPerSecond)} decisions/s`);
  console.log(`  maximum lag during the write  ${num(live.maxLagDecisions)} decisions`);
  console.log(`  lag when the writer stopped   ${num(live.finalLagDecisions)} decisions`);
  console.log(`  catch-up after that           ${num(live.catchUpMs)} ms`);
  console.log(`  projected / target            ${num(live.projectedDecisions)} / `
    + `${num(live.targetDecisions)}`);
  const keptUp = live.projectionPerSecond >= live.writerPerSecond;
  console.log(`\n  Does the read model keep up with this sustained writer? `
    + `${keptUp ? "YES" : "NO"}`);
  console.log(`  ${keptUp
    ? "Projection throughput over the whole window is at or above the writer's rate,"
      + "\n  so the backlog is bounded and converges."
    : `Not at this write rate: the writer sustained ${num(live.writerPerSecond)}/s while`
      + `\n  the projection managed ${num(live.projectionPerSecond)}/s, so lag grows while the`
      + "\n  burst lasts and is worked off afterwards."}`);
  console.log("\n  Both processes share two vCPUs and one storage device. Running the");
  console.log("  projector separately isolates FAILURES, not resources: nothing here");
  console.log("  removes CPU or storage contention, and no such claim is made.");

  fs.mkdirSync("bench/results", { recursive: true });
  const file = `bench/results/final-e3-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.writeFileSync(file, JSON.stringify({
    environment: env, history: { ...history, directory: undefined },
    orders, repeats, unbatched, batched, live,
  }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(`\nraw results: ${file}`);

  fs.rmSync(history.directory, { recursive: true, force: true });
}

await main();
