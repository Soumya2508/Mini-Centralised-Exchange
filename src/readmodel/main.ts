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

import { createMarket } from "../domain/units.js";
import { Database } from "../postgres/db.js";
import { installExactTypeParsers } from "../postgres/numeric.js";
import { migrateReadModel, setReadModelMarket, readReadModelMarket } from "./migrate.js";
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
    await migrateReadModel(db);

    // The market: from the command line, or from what the read model already
    // recorded. It is never guessed.
    let marketInput: unknown;
    if (args.market !== null) {
      marketInput = JSON.parse(args.market) as unknown;
    } else {
      const stored = await readReadModelMarket(db);
      if (stored === null) {
        throw new Error("no market recorded in the read model; pass --market on the first run");
      }
      marketInput = {
        base: stored.base, quote: stored.quote,
        baseDecimals: stored.baseDecimals, quoteDecimals: stored.quoteDecimals,
        tickSize: stored.tickSize, lotSize: stored.lotSize,
      };
    }
    const market = createMarket(marketInput);
    await setReadModelMarket(db, market);

    if (args.rebuild) {
      const report = await rebuildReadModel(db, args.wal, market);
      process.stdout.write(`${JSON.stringify({ rebuilt: report })}\n`);
      return;
    }

    const worker = new ProjectionWorker(db, args.wal, market, {
      onBatch: (report) => {
        process.stdout.write(`${JSON.stringify({ batch: report })}\n`);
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

    // A readiness line, so a benchmark harness can start its timed window only
    // once the projector is actually consuming rather than still starting up.
    process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid })}\n`);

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
