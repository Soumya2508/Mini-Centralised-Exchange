/**
 * The projection worker as a standalone process.
 *
 * Started separately from the exchange and killable at any time. It reads the
 * WAL directory, applies to PostgreSQL, and exits cleanly on SIGINT/SIGTERM.
 *
 *   node build/src/readmodel/main.js --wal <dir> [--rebuild] [--once]
 *
 * Connection details come from the standard PG* environment variables, the
 * same ones the Stage B suites use.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { createMarket } from "../domain/units.js";
import { Database } from "../postgres/db.js";
import { installExactTypeParsers } from "../postgres/numeric.js";
import {
  ensureReadModelMarket, migrateReadModel, setReadModelMarket, readReadModelMarket,
} from "./migrate.js";
import { readCursor } from "./cursor.js";
import { genesisMarket } from "./reader.js";
import { ProjectionWorker, projectionStatus } from "./worker.js";
import { rebuildReadModel } from "./rebuild.js";

/** This process's own CPU and peak RSS, read from /proc. */
function ownResources(): { cpuSeconds: number; peakRssMiB: number } {
  let peakRssMiB = 0;
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const line = status.split("\n").find((l) => l.startsWith("VmHWM:"));
    peakRssMiB = Number((line ?? "").replace(/[^0-9]/g, "")) / 1024;
  } catch { /* not fatal */ }
  const cpu = process.cpuUsage();
  return { cpuSeconds: (cpu.user + cpu.system) / 1e6, peakRssMiB };
}

interface Args {
  readonly wal: string;
  readonly rebuild: boolean;
  readonly once: boolean;
  readonly market: string | null;
}

function parseArgs(argv: readonly string[]): Args {
  let wal: string | null = null;
  let market: string | null = null;
  let rebuild = false;
  let once = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--wal") { wal = argv[++i] ?? null; }
    else if (arg === "--market") { market = argv[++i] ?? null; }
    else if (arg === "--rebuild") { rebuild = true; }
    else if (arg === "--once") { once = true; }
  }
  if (wal === null) {
    throw new Error("usage: main.js --wal <directory> [--market <json>] [--rebuild] [--once]");
  }
  return { wal, rebuild, once, market };
}

/**
 * Wait until the WAL directory holds a readable genesis record.
 *
 * A log file that exists but is empty is not ready: the exchange creates the
 * file and then appends genesis, so a projector that accepted mere existence
 * would read a zero-length log and conclude the history was empty.
 */
async function waitForGenesis(directory: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const file = path.join(directory, "wal.log");
  for (;;) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 0) {
        genesisMarket(directory);   // throws until genesis is readable
        return;
      }
    } catch {
      // Not ready yet; fall through to the wait below.
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `no readable write-ahead log appeared at ${directory} within ${timeoutMs} ms. `
        + "The exchange creates it on first start; check that it is running and that both "
        + "processes point at the same directory.",
      );
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, 250); });
  }
}

async function main(): Promise<void> {
  installExactTypeParsers();
  const args = parseArgs(process.argv.slice(2));
  const db = new Database({
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    database: process.env["PGDATABASE"] ?? "postgres",
    user: process.env["PGUSER"] ?? "postgres",
    max: 4,
  });

  try {
    // In a composed deployment the projector may start before the exchange has
    // created its log. Waiting for genesis is bounded and explicit, so an
    // ordering accident becomes a short wait rather than a crash loop - and a
    // log that never appears still fails with a clear reason.
    await waitForGenesis(args.wal, Number(process.env["WAL_WAIT_MS"] ?? 60_000));
    await migrateReadModel(db);

    // The market: from the command line, or from what the read model already
    // recorded. It is never guessed.
    let marketInput: unknown;
    if (args.market !== null) {
      marketInput = JSON.parse(args.market) as unknown;
    } else {
      const stored = await readReadModelMarket(db);
      if (stored === null) {
        // First run against an empty read model. The WAL's genesis record
        // already states the market authoritatively, so it is read from there
        // rather than demanded on the command line: a deployment starting from
        // empty volumes must not need a human to supply metadata that the log
        // itself carries.
        const genesis = genesisMarket(args.wal);
        marketInput = {
          base: genesis.base, quote: genesis.quote,
          baseDecimals: genesis.baseDecimals, quoteDecimals: genesis.quoteDecimals,
          tickSize: genesis.tickSize, lotSize: genesis.lotSize,
        };
      } else {
        marketInput = {
          base: stored.base, quote: stored.quote,
          baseDecimals: stored.baseDecimals, quoteDecimals: stored.quoteDecimals,
          tickSize: stored.tickSize, lotSize: stored.lotSize,
        };
      }
    }
    const market = createMarket(marketInput);
    // The WAL's genesis record is authoritative for what market a history
    // belongs to. Checking the read model's metadata alone would accept a
    // market that merely agrees with a previous run of this same process -
    // including one started with a wrong --market and recorded on its first
    // run. ensureReadModelMarket compares against genesis and then records.
    await ensureReadModelMarket(db, args.wal, market);
    await setReadModelMarket(db, market);

    // "No rows yet" is reported as an initialised, empty projection; a
    // missing cursor row is reported as uninitialised. They are different
    // states and a client that cannot tell them apart cannot tell "nothing
    // has happened" from "nothing is running".
    const existingCursor = await readCursor(db);

    if (args.rebuild) {
      const report = await rebuildReadModel(db, args.wal, market);
      process.stdout.write(`${JSON.stringify({ rebuilt: report })}\n`);
      return;
    }

    const worker = new ProjectionWorker(db, args.wal, market, {
      onBatch: (report) => {
        process.stdout.write(`${JSON.stringify({ batch: report })}\n`);
      },
      onStarted: (state) => {
        // Written from inside the worker, once the lease is held and the
        // cursor verified. Previously this line was written before run() was
        // even called.
        process.stdout.write(`${JSON.stringify({
          ready: true, pid: process.pid,
          cursorInitialised: state.cursorInitialised,
          maintenanceLeaseHeld: state.maintenanceLeaseHeld,
          projectionInitialised: existingCursor !== null,
        })}\n`);
      },
      onOwnershipLost: () => {
        process.stderr.write(`${JSON.stringify({
          event: "maintenance-ownership-lost",
          note: "the lease session died with the database connection; reacquiring before resuming",
        })}\n`);
      },
      onError: (error, consecutive) => {
        process.stderr.write(`${JSON.stringify({
          error: error instanceof Error ? error.message : String(error), consecutive,
        })}\n`);
      },
      ...(args.once ? { stopWhenIdle: true, pollMs: 1 } : {}),
    });

    const stop = (): void => { worker.stop(); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);

    const stats = await worker.run();
    const status = await projectionStatus(db, args.wal);
    process.stdout.write(`${JSON.stringify({
      stopped: stats, status, resources: ownResources(),
    })}\n`);
  } finally {
    await db.close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    fatal: error instanceof Error ? error.message : String(error),
  })}\n`);
  process.exitCode = 1;
});
