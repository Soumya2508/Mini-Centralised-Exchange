/**
 * A projection worker in a child process, killable at chosen boundaries.
 *
 * Used to verify that restart from the persistent cursor neither misses nor
 * duplicates historical effects, whatever point the process died at.
 */
import { createMarket } from "../../src/domain/units.js";
import { Database } from "../../src/postgres/db.js";
import { installExactTypeParsers } from "../../src/postgres/numeric.js";
import { ProjectionWorker } from "../../src/readmodel/worker.js";
import { armProjectionCrash, type ProjectionCrashPoint } from "../../src/readmodel/crashpoints.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

const say = (value: unknown): void => { process.stdout.write(`${JSON.stringify(value)}\n`); };

async function main(): Promise<void> {
  installExactTypeParsers();
  const [, , directory, point, database] = process.argv;
  const db = new Database({
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    database: database ?? "postgres",
    user: process.env["PGUSER"] ?? "postgres",
    max: 4,
  });

  if (point !== undefined && point !== "none") {
    armProjectionCrash(point as ProjectionCrashPoint, () => {
      say({ reached: point });
      process.kill(process.pid, "SIGKILL");
      const until = Date.now() + 5_000;
      while (Date.now() < until) { /* spin until the kernel stops us */ }
    });
  }

  const worker = new ProjectionWorker(db, directory as string, createMarket(MARKET_INPUT), {
    pollMs: 1, stopWhenIdle: true, maxDecisionsPerBatch: 4,
  });
  const stats = await worker.run();
  say({ finished: stats });
  await db.close();
}

void main().catch((error: unknown) => {
  say({ fatal: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
