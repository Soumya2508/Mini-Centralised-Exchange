/**
 * An actual PostgreSQL-unavailability experiment.
 *
 * Closing a client pool is not the same thing as the server being down: the
 * pool returns a clean "pool ended" error, while a stopped server produces
 * connection refusals, mid-query disconnections and reconnection attempts.
 * This experiment STOPS the server.
 *
 * It runs against an isolated throwaway instance (the one this project starts
 * under /tmp), never a production or personal database, and restores it
 * afterwards even on failure.
 *
 *   npm run experiment:outage
 */

import { execSync, spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket } from "../src/domain/units.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { Database } from "../src/postgres/db.js";
import { installExactTypeParsers } from "../src/postgres/numeric.js";
import { migrateReadModel, setReadModelMarket } from "../src/readmodel/migrate.js";
import { readCursor } from "../src/readmodel/cursor.js";
import {
  acquireRebuildLock, maintenanceLockHolders,
} from "../src/readmodel/maintenance.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));

const PGDATA = process.env["PGDATA_DIR"] ?? "/tmp/pgdata";
const PGSOCK = process.env["PGHOST"] ?? "/tmp/pgrun";
const PGPORT = process.env["PGPORT"] ?? "5433";
const CTL = "/usr/lib/postgresql/16/bin/pg_ctl";

const say = (line: string): void => { process.stdout.write(`${line}\n`); };

function serverRunning(): boolean {
  try {
    execSync(`pg_isready -h ${PGSOCK} -p ${PGPORT}`, { stdio: "ignore" });
    return true;
  } catch { return false; }
}

function stopServer(): void {
  execSync(`su postgres -c "${CTL} -D ${PGDATA} -m fast stop"`, { stdio: "ignore" });
}

function startServer(): void {
  execSync(
    `su postgres -c "${CTL} -D ${PGDATA} -o '-p ${PGPORT} -c listen_addresses= `
    + `-c unix_socket_directories=${PGSOCK} -c fsync=on' -l /tmp/pg.log start"`,
    { stdio: "ignore" },
  );
  for (let i = 0; i < 100; i++) {
    if (serverRunning()) return;
    execSync("sleep 0.2");
  }
  throw new Error("PostgreSQL did not come back up");
}

async function main(): Promise<void> {
  installExactTypeParsers();
  if (!serverRunning()) {
    say("PostgreSQL is not running; starting it first.");
    startServer();
  }

  const pg = await import("pg");
  const base = { host: PGSOCK, port: Number(PGPORT), user: "postgres" };
  const dbName = `outage_${process.pid}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "outage-"));
  let projector: ChildProcessByStdio<null, Readable, Readable> | null = null;
  let stopped = false;
  let failures = 0;
  const errorLines: string[] = [];
  let rawStderr = "";
  let shortOutageSurvived = false;
  let shortAccepted = 0;

  try {
    const admin = new pg.default.Client({ ...base, database: "postgres" });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();

    const db = new Database({ ...base, database: dbName, max: 4 });
    await migrateReadModel(db);
    await setReadModelMarket(db, MARKET);

    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
      idempotencyCapacity: 200_000,
    });
    x.announceBoundaryTo(5);
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(100_000_000) } });
    await x.submitAdmin({ command: { kind: "credit", userId: 2, asset: "BTC", amount: btc(10_000) } });
    await x.submit({
      command: { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(5_000) },
    });

    // ── an independent projector process ──
    projector = spawn(process.execPath, [
      path.resolve("build/src/readmodel/main.js"), "--wal", directory,
    ], {
      env: { ...process.env, PGHOST: PGSOCK, PGPORT, PGDATABASE: dbName, PGUSER: "postgres" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    projector.stderr.setEncoding("utf8");
    projector.stderr.on("data", (chunk: string) => {
      // RAW capture. An earlier version counted only JSON markers and kept
      // only lines starting with "{", so a Node crash stack - which is
      // neither - was reported as zero failures while the process had died.
      rawStderr += chunk;
      failures += (chunk.match(/"error"|"fatal"/g) ?? []).length;
      for (const line of chunk.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length > 0 && errorLines.length < 8) errorLines.push(trimmed.slice(0, 150));
      }
    });
    await new Promise<void>((r) => { setTimeout(r, 1_500); });

    const trade = async (n: number): Promise<number> => {
      let accepted = 0;
      const inFlight: Promise<void>[] = [];
      for (let i = 0; i < n; i++) {
        inFlight.push(x.submit({
          command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.0001) },
        }).then((o) => { if (o.status === "accepted") accepted += 1; }));
        if (inFlight.length >= 128) await Promise.all(inFlight.splice(0));
      }
      await Promise.all(inFlight);
      return accepted;
    };

    say("\n=== phase 1: healthy ===");
    const first = await trade(500);
    await new Promise<void>((r) => { setTimeout(r, 1_500); });
    const beforeOutage = await readCursor(db);
    say(`  accepted ${first} decisions; projection at ${String(beforeOutage?.decisionSeq)}`);

    say("\n=== phase 2a: a SHORT outage the projector should ride out ===");
    await db.close();
    stopServer();
    stopped = true;
    shortAccepted = await trade(300);
    say(`  accepted ${shortAccepted} decisions with the server down`);
    await new Promise<void>((r) => { setTimeout(r, 2_000); });
    startServer();
    stopped = false;
    const survivedShort = projector.exitCode === null;
    say(`  server back; projector still running: ${survivedShort ? "yes" : "NO"}`);
    if (survivedShort) {
      const verifyShort = new Database({ ...base, database: dbName, max: 2 });
      const target = x.publishedBoundary().decisionSeq;
      let reached = 0;
      for (let i = 0; i < 300; i++) {
        const c = await readCursor(verifyShort).catch(() => null);
        reached = c?.decisionSeq ?? 0;
        if (reached >= target) break;
        await new Promise<void>((r) => { setTimeout(r, 100); });
      }
      say(`  it caught up to ${reached} of ${target} without being restarted`);
      await verifyShort.close();
      shortOutageSurvived = reached >= target;
    }

    say("\n=== phase 2b: a LONG outage past the retry bound ===");
    stopServer();
    stopped = true;
    say(`  pg_isready: ${serverRunning() ? "reachable" : "NOT reachable"}`);

    const duringStart = Date.now();
    const during = await trade(1_000);
    const duringMs = Date.now() - duringStart;
    say(`  accepted ${during} decisions in ${duringMs} ms with the server down`);
    say(`  invariants: ${JSON.stringify(x.checkInvariants())}`);
    const boundaryDuring = x.publishedBoundary();
    say(`  writer published through decision ${boundaryDuring.decisionSeq}`);

    // Long enough for the worker to exhaust its bounded retries and report,
    // rather than sampling before the diagnostic exists.
    await new Promise<void>((r) => { setTimeout(r, 30_000); });
    say(`  projector reported ${failures} failure(s) while the server was down`);
    for (const line of errorLines) say(`    ${line}`);

    say("\n=== phase 3: PostgreSQL RESTARTED ===");
    startServer();
    stopped = false;
    say(`  pg_isready: ${serverRunning() ? "reachable" : "NOT reachable"}`);

    const after = await trade(500);
    const target = x.publishedBoundary().decisionSeq;
    say(`  accepted ${after} more decisions; writer at ${target}`);

    // The projector may have exited if its retries were exhausted; restart it
    // and record that, rather than pretending it survived.
    const exited = projector.exitCode !== null;
    if (exited) {
      say(`  the projector exited (code ${String(projector.exitCode)}) during the outage; restarting it`);
      projector = spawn(process.execPath, [
        path.resolve("build/src/readmodel/main.js"), "--wal", directory,
      ], {
        env: { ...process.env, PGHOST: PGSOCK, PGPORT, PGDATABASE: dbName, PGUSER: "postgres" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      say("  the projector survived the outage and kept retrying");
    }

    await x.shutdown();               // publishes the final boundary

    const verify = new Database({ ...base, database: dbName, max: 2 });
    const catchStart = Date.now();
    let final = null;
    for (let i = 0; i < 600; i++) {
      final = await readCursor(verify);
      if ((final?.decisionSeq ?? 0) >= target) break;
      await new Promise<void>((r) => { setTimeout(r, 100); });
    }
    const catchMs = Date.now() - catchStart;
    const trades = await verify.query("SELECT count(*)::bigint AS n FROM readmodel.trades");
    const tradeCount = Number((trades.rows[0] as Record<string, unknown>)["n"]);

    // Review 19.1.2. Stopping the server destroys the lease's session, and an
    // advisory lock dies with its session - so after an outage the cursor can
    // be re-verified perfectly while the exclusion guarantee is simply gone.
    // The question is whether anything holds the shared maintenance lock now.
    const holders = await maintenanceLockHolders(verify);
    say(`  maintenance lock holders after recovery: ${holders.shared} shared, `
      + `${holders.exclusive} exclusive`);
    const ownershipHeld = holders.shared >= 1;
    say(`  projector holds maintenance ownership: ${ownershipHeld ? "YES" : "NO"}`);
    // And an exclusive rebuild must still be excluded by it.
    let rebuildExcluded = false;
    try {
      const release = await acquireRebuildLock(verify);
      await release();
      rebuildExcluded = false;   // it was NOT excluded
    } catch {
      rebuildExcluded = true;
    }
    say(`  a rebuild is still excluded by that ownership: ${rebuildExcluded ? "YES" : "NO"}`);
    say(`\n=== result ===`);
    say(`  projection reached decision ${String(final?.decisionSeq)} of ${target} in ${catchMs} ms`);
    say(`  trades projected: ${tradeCount} (expected ${first + shortAccepted + during + after})`);
    const exact = (final?.decisionSeq ?? 0) === target
      && tradeCount === first + shortAccepted + during + after;
    say(`  exact catch-up: ${exact ? "YES" : "NO"}`);
    say(`  ownership reestablished: ${ownershipHeld && rebuildExcluded ? "YES" : "NO"}`);
    await verify.close();

    fs.mkdirSync("bench/results", { recursive: true });
    const commit = execSync("git rev-parse --short HEAD").toString().trim();
    const file = path.join("bench/results",
      `outage-${commit}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({
      experiment: "actual PostgreSQL server stop", commit,
      acceptedBeforeOutage: first, acceptedDuringShortOutage: shortAccepted,
      shortOutageSurvivedWithoutRestart: shortOutageSurvived,
      acceptedDuringOutage: during, acceptedAfterOutage: after,
      durationDuringOutageMs: duringMs,
      projectorFailuresDuringOutage: failures,
      projectorExitedDuringOutage: exited,
      writerBoundaryAtEnd: target,
      projectionFinalDecisionSeq: final?.decisionSeq ?? 0,
      tradesProjected: tradeCount, tradesExpected: first + shortAccepted + during + after,
      catchUpMs: catchMs, exactCatchUp: exact,
      sampleErrors: errorLines,
      projectorStderrBytes: rawStderr.length,
      projectorStderrHead: rawStderr.slice(0, 2_000),
    }, null, 2) + "\n");
    say(`  raw result: ${file}`);
    if (!exact) process.exitCode = 1;
  } finally {
    if (projector !== null) {
      projector.kill("SIGTERM");
      await new Promise<void>((r) => { setTimeout(r, 500); });
      if (projector.exitCode === null) projector.kill("SIGKILL");
    }
    // The server is restored even if the experiment failed part-way.
    if (stopped || !serverRunning()) {
      say("\nrestoring PostgreSQL");
      try { startServer(); } catch { say("  could not restart PostgreSQL"); }
    }
    try {
      const cleanup = new (await import("pg")).default.Client({ ...base, database: "postgres" });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await cleanup.end();
    } catch { /* the server may be unavailable */ }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

void main();
