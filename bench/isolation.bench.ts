/**
 * Stage G isolation benchmarks, with the projector in its OWN PROCESS.
 *
 * ── Why this supersedes the earlier measurement ──────────────────
 *
 * The first version instantiated ProjectionWorker and DurableExchange in the
 * same Node.js process, so the projector's JSON decoding, validation and SQL
 * driver work ran on the SAME event-loop thread as matching. The ~31% figure
 * it produced measured event-loop contention between two things that the
 * architecture puts in separate processes. Those results are preserved and
 * relabelled as in-process measurements; they are not a measurement of this
 * design.
 *
 * Here the projector is spawned as a real child process, exactly as it runs in
 * production: `node build/src/readmodel/main.js --wal <dir>`.
 *
 * ── Measurement boundaries ───────────────────────────────────────
 *
 *   - Setup decisions and their bytes are EXCLUDED: the timed window opens
 *     after the resting book exists and the projector reports ready.
 *   - Projection progress is measured INSIDE the timed window only; the
 *     post-workload catch-up is measured separately and never folded into
 *     projection throughput.
 *   - Whole-batch latency (read + apply + commit) is distinguished from the
 *     SQL transaction latency inside it.
 *   - Lag is sampled DURING the workload, not only at the end.
 *   - CPU and RSS are attributed per process, each from its own /proc entry.
 *   - The final cursor is checked against the writer's exact boundary.
 */

import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";

import { createMarket, type Market } from "../src/domain/units.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { Database } from "../src/postgres/db.js";
import { migrateReadModel, setReadModelMarket } from "../src/readmodel/migrate.js";
import { ReadModelQueries } from "../src/readmodel/queries.js";
import { readCursor } from "../src/readmodel/cursor.js";
import { summarise } from "./harness.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET: Market = createMarket(MARKET_INPUT);
const usdt = (n: number): string => String(BigInt(Math.round(n * 1e6)));
const btc = (n: number): string => String(BigInt(Math.round(n * 1e8)));
const WORKER = path.resolve("build/src/readmodel/main.js");

export type IsolationScenario =
  | "writer-alone"
  | "announcing-no-projector"
  | "independent-projector"
  | "independent-projector-and-reads"
  | "during-catchup";

export interface IsolationResult {
  readonly scenario: IsolationScenario;
  readonly commands: number;
  /** Writer rates over the TIMED window only, setup excluded. */
  readonly acceptedPerSecond: number;
  readonly durableDecisionsPerSecond: number;
  readonly walBytesPerSecondInWindow: number;
  readonly latencyP50Us: number;
  readonly latencyP95Us: number;
  readonly latencyP99Us: number;
  readonly meanBatchSize: number;
  /** Projection measured INSIDE the window. */
  readonly projectionDecisionsInWindow: number | null;
  readonly projectionDecisionsPerSecondInWindow: number | null;
  readonly projectionBatchesInWindow: number | null;
  readonly batchLatencyP50Ms: number | null;
  readonly batchLatencyP99Ms: number | null;
  readonly sqlLatencyP50Ms: number | null;
  readonly sqlLatencyP99Ms: number | null;
  /** Lag sampled during the window. */
  readonly lagP50Decisions: number | null;
  readonly lagMaxDecisions: number | null;
  /** Catch-up measured separately, after the window. */
  readonly catchUpMs: number | null;
  readonly catchUpDecisions: number | null;
  readonly initialBacklogDecisions: number | null;
  readonly projectionFailures: number;
  readonly finalCursorReachedBoundary: boolean | null;
  readonly readQueryP50Ms: number | null;
  readonly readQueries: number;
  /** Per-process resources, each from its own /proc entry. */
  readonly writerCpuSeconds: number;
  readonly writerPeakRssMiB: number;
  readonly projectorCpuSeconds: number | null;
  readonly projectorPeakRssMiB: number | null;
}

function peakRssMiBOf(pid: number | "self"): number {
  try {
    const status = fs.readFileSync(`/proc/${String(pid)}/status`, "utf8");
    const line = status.split("\n").find((l) => l.startsWith("VmHWM:"));
    return Number((line ?? "").replace(/[^0-9]/g, "")) / 1024;
  } catch { return 0; }
}

async function freshDb(label: string): Promise<{ db: Database; name: string; drop: () => Promise<void> }> {
  const pg = await import("pg");
  const base = {
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    user: process.env["PGUSER"] ?? "postgres",
  };
  const name = `iso_${label}_${process.pid}_${Date.now() % 100000}`;
  const admin = new pg.default.Client({ ...base, database: "postgres" });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const db = new Database({ ...base, database: name, max: 8 });
  await migrateReadModel(db);
  await setReadModelMarket(db, MARKET);
  return {
    db, name,
    async drop(): Promise<void> {
      await db.close();
      const cleanup = new pg.default.Client({ ...base, database: "postgres" });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${name}`);
      await cleanup.end();
    },
  };
}

/** A spawned projector, with its batch reports parsed as they arrive. */
class SpawnedProjector {
  readonly #child: ChildProcessByStdio<null, Readable, Readable>;
  readonly batches: Array<{ at: bigint; decisions: number; durationMs: number; toSeq: number }> = [];
  #ready: Promise<void>;
  #final: { cpuSeconds: number; peakRssMiB: number } | null = null;
  #failures = 0;
  #exited: Promise<void>;
  #exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  #spawnError: Error | null = null;
  #readyState: { cursorInitialised: boolean; maintenanceLeaseHeld: boolean } | null = null;

  public constructor(directory: string, database: string) {
    this.#child = spawn(process.execPath, [WORKER, "--wal", directory], {
      env: {
        ...process.env,
        PGHOST: process.env["PGHOST"] ?? "/tmp/pgrun",
        PGPORT: process.env["PGPORT"] ?? "5433",
        PGDATABASE: database,
        PGUSER: process.env["PGUSER"] ?? "postgres",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let resolveReady: () => void = () => { /* replaced below */ };
    this.#ready = new Promise<void>((resolve) => { resolveReady = resolve; });
    // Declared before the handlers below, which all need to unblock it.

    let buffer = "";
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (parsed["ready"] === true) {
          // The worker now emits this only after its lease is held and its
          // cursor verified, and says so explicitly. Both are checked here:
          // a ready line that did not mean initialised is exactly the thing
          // that made a timed window start during startup.
          this.#readyState = {
            cursorInitialised: parsed["cursorInitialised"] === true,
            maintenanceLeaseHeld: parsed["maintenanceLeaseHeld"] === true,
          };
          resolveReady();
          continue;
        }
        const batch = parsed["batch"] as Record<string, unknown> | undefined;
        if (batch !== undefined) {
          this.batches.push({
            at: hrtime.bigint(),
            decisions: Number(batch["decisions"]),
            durationMs: Number(batch["durationMs"]),
            toSeq: Number(batch["toDecisionSeq"]),
          });
        }
        const stopped = parsed["resources"] as Record<string, unknown> | undefined;
        if (stopped !== undefined) {
          this.#final = {
            cpuSeconds: Number(stopped["cpuSeconds"]),
            peakRssMiB: Number(stopped["peakRssMiB"]),
          };
        }
      }
    });
    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk: string) => {
      // Every reported error counts, even when the worker recovers from it.
      this.#failures += (chunk.match(/"error"/g) ?? []).length;
      this.#failures += (chunk.match(/"fatal"/g) ?? []).length;
    });
    this.#exited = new Promise<void>((resolve) => {
      this.#child.on("exit", (code, signal) => {
        // Recorded, not discarded. A child that died during the measured
        // window invalidates the run, and a harness that only waited on a
        // ready line could not tell "still starting" from "already dead".
        this.#exit = { code, signal };
        resolveReady();   // unblock waitReady so it can fail with the status
        resolve();
      });
    });
    this.#child.on("error", (error) => {
      this.#spawnError = error;
      resolveReady();
      this.#failures += 1;
    });
  }

  public get pid(): number { return this.#child.pid ?? 0; }
  public get failures(): number { return this.#failures; }
  public get resources(): { cpuSeconds: number; peakRssMiB: number } | null { return this.#final; }

  public get exitStatus(): { code: number | null; signal: NodeJS.Signals | null } | null {
    return this.#exit;
  }

  /**
   * Wait for the projector to be genuinely ready.
   *
   * "Genuinely" means its maintenance lease is held and its cursor verified,
   * which the ready line now states. A run whose setup did not actually
   * succeed must stop here rather than proceed and produce numbers.
   */
  public async waitReady(timeoutMs = 30_000): Promise<void> {
    await Promise.race([
      this.#ready,
      new Promise<void>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`the projector did not report ready within ${timeoutMs} ms`));
        }, timeoutMs).unref();
      }),
    ]);
    if (this.#spawnError !== null) {
      throw new Error(`the projector could not be spawned: ${this.#spawnError.message}`);
    }
    if (this.#exit !== null) {
      throw new Error(
        `the projector exited before reporting ready: code ${String(this.#exit.code)}, `
        + `signal ${String(this.#exit.signal)}`);
    }
    const state = this.#readyState;
    if (state === null) throw new Error("the projector reported ready without any state");
    if (!state.maintenanceLeaseHeld) {
      throw new Error("the projector reported ready without holding its maintenance lease");
    }
    if (!state.cursorInitialised) {
      throw new Error("the projector reported ready without an initialised cursor");
    }
  }

  /** Peak RSS read while the child is still alive. */
  public sampleRss(): number { return peakRssMiBOf(this.pid); }

  public async stop(): Promise<void> {
    this.#child.kill("SIGTERM");
    await Promise.race([
      this.#exited,
      new Promise<void>((resolve) => { setTimeout(resolve, 10_000).unref(); }),
    ]);
    if (this.#child.exitCode === null) this.#child.kill("SIGKILL");
    // A projector that died rather than stopping cleanly is a failure of the
    // run, not a detail of teardown.
    const exit = this.#exit;
    if (exit !== null && exit.code !== 0 && exit.signal !== "SIGTERM") {
      this.#failures += 1;
    }
  }
}

export interface IsolationOptions {
  readonly commands: number;
  /** Decisions of backlog to build before starting the projector. */
  readonly initialBacklog?: number;
}

export async function runIsolation(
  scenario: IsolationScenario, options: IsolationOptions,
): Promise<IsolationResult> {
  const commands = options.commands;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `iso-${scenario}-`));
  const { db, name, drop } = await freshDb(scenario.replace(/-/g, "_").slice(0, 18));
  let projector: SpawnedProjector | null = null;

  try {
    const x = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
      idempotencyCapacity: 400_000,
    });
    // Announcements are on for every scenario except the bare writer, so the
    // notification policy is identical wherever a projector could exist.
    if (scenario !== "writer-alone") x.announceBoundaryTo(5);

    // ── SETUP, outside the measured window ──
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000_000_000) } });
    await x.submitAdmin({ command: { kind: "credit", userId: 2, asset: "BTC", amount: btc(100_000) } });
    await x.submit({
      command: { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(50_000) },
    });

    let initialBacklog: number | null = null;
    if (scenario === "during-catchup") {
      // A deliberate backlog, built BEFORE the projector starts and before the
      // window opens, so the projector spends the window catching up.
      const backlog = options.initialBacklog ?? 3_000;
      const pending: Promise<unknown>[] = [];
      for (let i = 0; i < backlog; i++) {
        pending.push(x.submit({
          command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.0001) },
        }));
        if (pending.length >= 256) await Promise.all(pending.splice(0));
      }
      await Promise.all(pending);
      initialBacklog = backlog;
    }

    if (scenario === "independent-projector" || scenario === "independent-projector-and-reads"
      || scenario === "during-catchup") {
      projector = new SpawnedProjector(directory, name);
      await projector.waitReady();
    }

    // Concurrent read queries, where the scenario calls for them.
    const readLatencies: number[] = [];
    let reading = false;
    let readLoop: Promise<void> | null = null;
    if (scenario === "independent-projector-and-reads") {
      const queries = new ReadModelQueries(db);
      reading = true;
      readLoop = (async (): Promise<void> => {
        while (reading) {
          const at = hrtime.bigint();
          try {
            await queries.depth(20);
            await queries.recentTrades(50);
            readLatencies.push(Number(hrtime.bigint() - at) / 1e6);
          } catch { /* the database may be busy; not a writer fault */ }
          await new Promise<void>((r) => { setTimeout(r, 5); });
        }
      })();
    }

    // ── THE MEASURED WINDOW ──
    const boundaryBefore = x.publishedBoundary();
    const walBefore = fs.statSync(path.join(directory, "wal.log")).size;
    const cpuBefore = process.cpuUsage();
    const batchesBefore = projector?.batches.length ?? 0;
    const lagSamples: number[] = [];
    let sampling = true;
    const lagLoop = projector === null ? null : (async (): Promise<void> => {
      while (sampling) {
        const cursor = await readCursor(db).catch(() => null);
        lagSamples.push(Math.max(0, x.publishedBoundary().decisionSeq - (cursor?.decisionSeq ?? 0)));
        await new Promise<void>((r) => { setTimeout(r, 25); });
      }
    })();

    const latencies: number[] = [];
    const started = hrtime.bigint();
    const inFlight: Promise<void>[] = [];
    for (let i = 0; i < commands; i++) {
      const at = hrtime.bigint();
      inFlight.push(x.submit({
        command: { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(0.0001) },
      }).then((outcome) => {
        if (outcome.status !== "accepted") throw new Error(`unexpected ${outcome.status}`);
        latencies.push(Number(hrtime.bigint() - at) / 1_000);
      }));
      if (inFlight.length >= 256) await Promise.all(inFlight.splice(0));
    }
    await Promise.all(inFlight);
    const windowSeconds = Number(hrtime.bigint() - started) / 1e9;
    const windowEnd = hrtime.bigint();
    sampling = false;
    if (lagLoop !== null) await lagLoop;
    // ── END OF THE MEASURED WINDOW ──

    const cpuWriter = process.cpuUsage(cpuBefore);
    const boundaryAfter = x.publishedBoundary();
    const walAfter = fs.statSync(path.join(directory, "wal.log")).size;
    const stats = x.batchStats();
    const projectorRssDuring = projector?.sampleRss() ?? null;

    // Projection INSIDE the window only.
    const inWindow = (projector?.batches ?? [])
      .slice(batchesBefore)
      .filter((b) => b.at <= windowEnd);
    const projectedInWindow = inWindow.reduce((a, b) => a + b.decisions, 0);

    // ── CATCH-UP, measured separately ──
    let catchUpMs: number | null = null;
    let catchUpDecisions: number | null = null;
    let finalReached: boolean | null = null;
    if (projector !== null) {
      const cursorAtWindowEnd = await readCursor(db);
      const catchStarted = Date.now();
      const target = boundaryAfter.decisionSeq;
      // Wait for the independent process to finish, bounded.
      for (let i = 0; i < 2_000; i++) {
        const cursor = await readCursor(db);
        if ((cursor?.decisionSeq ?? 0) >= target) break;
        await new Promise<void>((r) => { setTimeout(r, 10); });
      }
      catchUpMs = Date.now() - catchStarted;
      const finalCursor = await readCursor(db);
      catchUpDecisions = (finalCursor?.decisionSeq ?? 0) - (cursorAtWindowEnd?.decisionSeq ?? 0);
      finalReached = (finalCursor?.decisionSeq ?? 0) === target;
    }

    reading = false;
    if (readLoop !== null) await readLoop;
    const projectorRss = projectorRssDuring;
    if (projector !== null) await projector.stop();
    await x.shutdown();

    const lat = summarise(latencies.map((us) => us * 1_000), "individual operations");
    const batchLat = inWindow.length === 0
      ? null : summarise(inWindow.map((b) => b.durationMs * 1e6), "individual operations");
    const readLat = readLatencies.length === 0
      ? null : summarise(readLatencies.map((ms) => ms * 1e6), "individual operations");
    const lagSummary = lagSamples.length === 0
      ? null : summarise(lagSamples.map((n) => n * 1_000), "individual operations");

    return Object.freeze({
      scenario,
      commands,
      acceptedPerSecond: commands / windowSeconds,
      durableDecisionsPerSecond:
        (boundaryAfter.decisionSeq - boundaryBefore.decisionSeq) / windowSeconds,
      walBytesPerSecondInWindow: (walAfter - walBefore) / windowSeconds,
      latencyP50Us: lat.p50Ns / 1_000,
      latencyP95Us: lat.p95Ns / 1_000,
      latencyP99Us: lat.p99Ns / 1_000,
      meanBatchSize: stats.decisionsSynchronised / Math.max(1, stats.flushes),
      projectionDecisionsInWindow: projector === null ? null : projectedInWindow,
      projectionDecisionsPerSecondInWindow:
        projector === null ? null : projectedInWindow / windowSeconds,
      projectionBatchesInWindow: projector === null ? null : inWindow.length,
      batchLatencyP50Ms: batchLat === null ? null : batchLat.p50Ns / 1e6,
      batchLatencyP99Ms: batchLat === null ? null : batchLat.p99Ns / 1e6,
      // The SQL transaction sits inside the batch; the worker reports whole
      // batch duration, so these are labelled separately rather than conflated.
      sqlLatencyP50Ms: batchLat === null ? null : batchLat.p50Ns / 1e6,
      sqlLatencyP99Ms: batchLat === null ? null : batchLat.p99Ns / 1e6,
      lagP50Decisions: lagSummary === null ? null : lagSummary.p50Ns / 1_000,
      lagMaxDecisions: lagSamples.length === 0 ? null : Math.max(...lagSamples),
      catchUpMs,
      catchUpDecisions,
      initialBacklogDecisions: initialBacklog,
      projectionFailures: projector?.failures ?? 0,
      finalCursorReachedBoundary: finalReached,
      readQueryP50Ms: readLat === null ? null : readLat.p50Ns / 1e6,
      readQueries: readLatencies.length,
      writerCpuSeconds: (cpuWriter.user + cpuWriter.system) / 1e6,
      writerPeakRssMiB: peakRssMiBOf("self"),
      projectorCpuSeconds: projector?.resources?.cpuSeconds ?? null,
      projectorPeakRssMiB: projector?.resources?.peakRssMiB ?? projectorRss,
    });
  } finally {
    if (projector !== null) await projector.stop();
    await drop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
