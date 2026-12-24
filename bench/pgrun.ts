/**
 * PostgreSQL benchmark runner.
 *
 * Separate from bench/run.ts because these are asynchronous and need a
 * database. Raw results, including every timing sample, go to
 * bench/results/pg-<commit>-<timestamp>.json.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import pg from "pg";
import { postgresBenchmarks, reportPgScenario, environment } from "./postgres.bench.js";
import { installExactTypeParsers } from "../src/postgres/numeric.js";

function currentCommit(): string {
  try {
    const sha = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
    const dirty = execSync("git status --porcelain", { encoding: "utf8" }).trim() !== "";
    return dirty ? `${sha}-dirty` : sha;
  } catch { return "unknown"; }
}

async function serverInfo(): Promise<Record<string, string>> {
  installExactTypeParsers();
  const c = new pg.Client({
    host: process.env["PGEX_HOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGEX_PORT"] ?? 5433),
    user: process.env["PGEX_USER"] ?? "postgres",
    database: "postgres",
  });
  await c.connect();
  try {
    const v = await c.query<{ version: string }>("SELECT version()");
    const s = await c.query<{ name: string; setting: string; unit: string | null }>(
      `SELECT name, setting, unit FROM pg_settings
        WHERE name IN ('fsync','wal_level','full_page_writes','wal_sync_method','shared_buffers','max_connections','data_directory','synchronous_commit')`);
    return {
      version: v.rows[0]?.version ?? "unknown",
      ...Object.fromEntries(s.rows.map((x) => [x.name, x.setting + (x.unit === null ? "" : ` ${x.unit}`)])),
    };
  } finally { await c.end(); }
}

async function main(): Promise<void> {
  const commit = currentCommit();
  const server = await serverInfo();
  const env = environment();

  console.log("PostgreSQL baseline benchmarks");
  console.log(`  commit ${commit}`);
  console.log(`  ${server["version"]}`);
  console.log(`  fsync=${server["fsync"]} wal_level=${server["wal_level"]} full_page_writes=${server["full_page_writes"]} wal_sync_method=${server["wal_sync_method"]}`);
  console.log(`  shared_buffers=${server["shared_buffers"]} data_directory=${server["data_directory"]}`);
  console.log(`  ${env["cpuModel"]} x${env["cpuCount"]}, ${env["totalMemoryGiB"]} GiB, node ${env["nodeVersion"]}`);
  if (commit.endsWith("-dirty")) console.log("  WARNING: working tree is dirty; results are not attributable to a commit");
  console.log("");

  const started = Date.now();
  const results = await postgresBenchmarks(process.argv.includes("--representative"));
  for (const r of results) for (const line of reportPgScenario(r)) console.log(line);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(import.meta.dirname, "..", "..", "bench", "results");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `pg-${commit}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify({
    commit, server, environment: env,
    wallClockSeconds: (Date.now() - started) / 1000,
    limitations: [
      "fsync stays ON in every configuration. Only synchronous_commit varies.",
      "synchronous_commit = off still writes WAL and still manages persistent state; it does not wait for the flush before acknowledging. Recent acknowledged commits can be lost after a crash. This is NOT equivalent to an in-memory engine.",
      "synchronous_commit = on is not 'one physical fsync per transaction': PostgreSQL shares flush work across concurrent committers, so the per-transaction cost falls as concurrency rises.",
      "Latency is bucketed by what each command ACTUALLY did, not by the scenario's name. In a sweep scenario the sweeping command is one in makersPerSweep+1.",
      "An internal failure, an unknown commit outcome or any unexpected database error invalidates the affected run and throws.",
      "Setup is verified: every setup command must succeed, and the resting-order count, distinct level count, historical order count and funding are asserted before timing begins.",
      "Fixture construction, workload generation and invariant scans are all outside the timed section.",
      "This is a serialized database-authoritative exchange accepting concurrent submissions, NOT parallel matching. Clients queue on the global gate and the waiting is reported as gateWait.",
      "These figures are specific to this schema, this gate design, this hardware and this PostgreSQL configuration. They do not generalize to all PostgreSQL architectures.",
      "The historical implementation's 181 ord/s figure is NOT comparable and is not compared.",
      "Stage A's in-memory figures are useful computational reference points, not an equivalent durable architecture.",
    ],
    scenarios: results,
  }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");

  console.log(`\n${results.length} scenarios, ${((Date.now() - started) / 1000).toFixed(1)}s total`);
  console.log(`raw results: bench/results/${path.basename(file)}`);
}

await main();
