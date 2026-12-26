/**
 * The application benchmark — end to end over REST.
 *
 * Separate from the architectural experiments, and secondary to them. It
 * answers a different question: what the deployed application delivers, not
 * what the matching engine is capable of. Mixing the two would produce a
 * speedup figure that belongs to neither.
 *
 * Two rates are reported and they are NOT the same number:
 *
 *   - HTTP requests per second: every request the server answered.
 *   - newly accepted financial transactions per second: requests that
 *     executed a new command. A cached duplicate is an answered request and
 *     not a new transaction.
 *
 * Real demo identities, real HTTP, and the independent projector running, so
 * this measures the complete deployed application rather than the writer
 * alone.
 */
import { execSync, spawn, type ChildProcessByStdio } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";
import type { Readable } from "node:stream";
import pg from "pg";

import { captureEnvironment } from "./harness.js";
import { startApp } from "../src/http/app.js";

/**
 * The real demo identities.
 *
 * There are four, and that is a genuine difference from the internal
 * experiments, which spread across 25 taker accounts. It is stated rather
 * than hidden: fewer accounts means more contention on the same balances,
 * though with one writer that costs ordering, not locking.
 */
const BUYERS = ["alice", "carol"] as const;     // funded in quote
const SELLER = "dave";                           // funded in base

interface Result {
  readonly clients: number;
  readonly httpPerSecond: number;
  readonly newTransactionsPerSecond: number;
  readonly requests: number;
  readonly newlyAccepted: number;
  readonly cachedDuplicates: number;
  readonly businessRejections: number;
  readonly admissionRefusals: number;
  readonly unexpectedFailures: number;
  readonly trades: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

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

async function measure(
  base: string, clients: number, commands: number, warmup: number, tag: string,
): Promise<Result> {
  const order = (user: string, side: "buy" | "sell", price: string, qty: string, key: string) =>
    fetch(`${base}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-demo-user": user },
      body: JSON.stringify({ side, price, quantity: qty, idempotencyKey: key }),
    });

  // Warm-up, excluded.
  let warmIndex = 0;
  await Promise.all(Array.from({ length: clients }, async () => {
    for (;;) {
      const i = warmIndex++;
      if (i >= warmup) return;
      await order(BUYERS[i % BUYERS.length] as string, "buy", "20000.00", "0.00010000",
        `${tag}w${String(i)}`);
    }
  }));

  let requests = 0, accepted = 0, duplicates = 0, rejections = 0, refusals = 0, failures = 0;
  let trades = 0;
  const samples: number[] = [];
  let index = 0;
  const started = hrtime.bigint();
  await Promise.all(Array.from({ length: clients }, async () => {
    for (;;) {
      const i = index++;
      if (i >= commands) return;
      const at = hrtime.bigint();
      const response = await order(
        BUYERS[i % BUYERS.length] as string, "buy", "20000.00", "0.00010000",
        `${tag}t${String(i)}`);
      const body = await response.json() as Record<string, unknown>;
      samples.push(Number(hrtime.bigint() - at));
      requests += 1;
      if (response.status === 201) {
        accepted += 1;
        const result = body["result"] as Record<string, unknown>;
        trades += (result["trades"] as unknown[]).length;
      } else if (response.status === 200) duplicates += 1;
      else if (response.status === 422) rejections += 1;
      else if (response.status === 503) refusals += 1;
      else failures += 1;
    }
  }));
  const seconds = Number(hrtime.bigint() - started) / 1e9;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number): number =>
    (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0) / 1e6;

  return {
    clients,
    httpPerSecond: requests / seconds,
    newTransactionsPerSecond: accepted / seconds,
    requests, newlyAccepted: accepted, cachedDuplicates: duplicates,
    businessRejections: rejections, admissionRefusals: refusals,
    unexpectedFailures: failures, trades,
    meanMs: sorted.reduce((t, x) => t + x, 0) / Math.max(1, sorted.length) / 1e6,
    p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99),
  };
}

async function main(): Promise<void> {
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  const env = captureEnvironment(commit);
  const commands = Number(process.env["COMMANDS"] ?? 6_000);
  const warmup = Number(process.env["WARMUP"] ?? 600);
  const repeats = Math.max(1, Number(process.env["REPEATS"] ?? 3));
  const levels = (process.env["LEVELS"] ?? "1,25,50")
    .split(",").map((x) => Number(x.trim())).filter((x) => x > 0);
  const database = "final_http";

  console.log(`Application benchmark - end to end over REST - commit ${commit}`);
  console.log(`node ${env.nodeVersion}, ${env.cpuCount} vCPU\n`);
  console.log("The complete deployed application: writer, REST API and the independent");
  console.log("projector, with real demo identities over real HTTP.\n");
  console.log("This is SECONDARY to the architectural experiments and is not combined");
  console.log("with them: an engine figure and an HTTP figure measure different things.\n");

  const results: Result[] = [];
  for (const clients of levels) {
    for (let r = 0; r < repeats; r++) {
      await freshDatabase(database);
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "final-http-"));
      let projector: ChildProcessByStdio<null, Readable, Readable> | null = null;
      const app = await startApp({
        walDirectory: directory, port: 0,
        database: {
          host: process.env["PGHOST"] ?? "/tmp/pgrun",
          port: Number(process.env["PGPORT"] ?? 5433),
          database, user: process.env["PGUSER"] ?? "postgres",
        },
        provisionDemoBalances: true, enableAdmin: false,
      });
      try {
        // The independent projector, so this is the deployed application.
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
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { reject(new Error("projector never ready")); }, 60_000);
          let buffer = "";
          projector?.stdout.setEncoding("utf8");
          projector?.stdout.on("data", (chunk: string) => {
            buffer += chunk;
            if (buffer.includes('"ready":true')) { clearTimeout(timer); resolve(); }
          });
          projector?.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`projector exited ${String(code)}`));
          });
        });

        const base = `http://127.0.0.1:${String(app.port)}`;
        // Resting liquidity from the base-funded identity: one large sell,
        // so every buy below crosses and trades and nothing runs out.
        const rest = await fetch(`${base}/api/orders`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-user": SELLER },
          body: JSON.stringify({
            side: "sell", price: "10000.00", quantity: "15.00000000",
            idempotencyKey: `rest-${String(clients)}-${String(r)}`,
          }),
        });
        if (!rest.ok) throw new Error(`resting order: HTTP ${String(rest.status)}`);

        const result = await measure(
          base, clients, commands, warmup, `c${String(clients)}r${String(r)}`);
        results.push(result);
        console.log(`  ${String(clients)} client(s) run ${String(r + 1)}: `
          + `${num(result.httpPerSecond)} HTTP req/s, `
          + `${num(result.newTransactionsPerSecond)} new txn/s`);
      } finally {
        if (projector !== null) {
          projector.kill("SIGTERM");
          await new Promise<void>((r2) => { setTimeout(r2, 1_200); });
          if (projector.exitCode === null) projector.kill("SIGKILL");
        }
        await app.shutdown();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  }

  const median = (xs: readonly number[]): number => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };

  console.log(`\n${pad("clients", 10)}${pad("HTTP req/s", 13)}${pad("new txn/s", 12)}`
    + `${pad("mean", 9)}${pad("p50", 9)}${pad("p95", 9)}${pad("p99", 10)}fail`);
  console.log("-".repeat(82));
  for (const clients of levels) {
    const group = results.filter((r) => r.clients === clients);
    if (group.length === 0) continue;
    const rep = group[Math.floor(group.length / 2)] as Result;
    console.log(pad(String(clients), 10)
      + pad(num(median(group.map((r) => r.httpPerSecond))), 13)
      + pad(num(median(group.map((r) => r.newTransactionsPerSecond))), 12)
      + pad(num(rep.meanMs, 2), 9)
      + pad(num(rep.p50Ms, 2), 9)
      + pad(num(rep.p95Ms, 2), 9)
      + pad(num(rep.p99Ms, 2), 10)
      + String(group.reduce((t, r) => t + r.unexpectedFailures, 0)));
  }

  const all = results.reduce((t, r) => ({
    requests: t.requests + r.requests,
    accepted: t.accepted + r.newlyAccepted,
    duplicates: t.duplicates + r.cachedDuplicates,
    rejections: t.rejections + r.businessRejections,
    refusals: t.refusals + r.admissionRefusals,
    failures: t.failures + r.unexpectedFailures,
    trades: t.trades + r.trades,
  }), { requests: 0, accepted: 0, duplicates: 0, rejections: 0, refusals: 0, failures: 0, trades: 0 });

  console.log(`\nOutcomes across every run`);
  console.log(`  HTTP requests answered           ${num(all.requests)}`);
  console.log(`  newly accepted transactions      ${num(all.accepted)}`);
  console.log(`  cached duplicates                ${num(all.duplicates)}`);
  console.log(`  business rejections              ${num(all.rejections)}`);
  console.log(`  admission refusals               ${num(all.refusals)}`);
  console.log(`  unexpected failures              ${num(all.failures)}`);
  console.log(`  trades executed                  ${num(all.trades)}`);
  console.log(`  match rate                       `
    + `${num(all.accepted === 0 ? 0 : (all.trades / all.accepted) * 100, 2)}%`);
  if (all.failures > 0) process.exitCode = 1;

  fs.mkdirSync("bench/results", { recursive: true });
  const file = `bench/results/final-http-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.writeFileSync(file, JSON.stringify({
    environment: env, commands, warmup, repeats, levels, results,
  }, null, 2));
  console.log(`\nraw results: ${file}`);
}

await main();
