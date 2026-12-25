/**
 * End-to-end HTTP benchmarks.
 *
 * ── What is being measured, and what is not ──────────────────────
 *
 * This measures the RUNNING HTTP APPLICATION: a real server on a real port,
 * with real clients making real requests. It is not engine throughput, and the
 * two must never be presented as the same number - the engine benchmarks
 * measure how fast commands can be decided and made durable, this measures how
 * fast an HTTP client can get an answer, including JSON parsing, validation,
 * decimal conversion, routing and the socket.
 *
 * ── Counting honestly ───────────────────────────────────────────-
 *
 * A cached duplicate response is NOT a newly executed financial transaction.
 * It is counted separately, because treating it as throughput would let a
 * benchmark inflate its own numbers by resending one idempotency key.
 * Business rejections and admission refusals are also counted separately: a
 * 422 is a real answer but not a trade, and a 503 is not work done.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";

import { startApp, type RunningApp } from "../src/http/app.js";
import { summarise } from "./harness.js";

export interface HttpWorkload {
  readonly label: string;
  /** Total requests in the measured window. */
  readonly requests: number;
  /** Simultaneous in-flight client requests. */
  readonly concurrency: number;
  /** Fraction of requests that reuse one idempotency key. */
  readonly duplicateFraction?: number;
  /** Fraction of requests that cannot be funded, producing 422s. */
  readonly rejectFraction?: number;
}

export interface HttpResult {
  readonly workload: string;
  readonly requests: number;
  readonly concurrency: number;
  readonly projectorActive: boolean;
  readonly durability: string;
  readonly elapsedSeconds: number;
  /** Every HTTP response, whatever it said. */
  readonly httpRequestsPerSecond: number;
  /** Newly executed transactions only: duplicates excluded. */
  readonly newTransactionsPerSecond: number;
  readonly durableDecisionsPerSecond: number;
  readonly newlyAccepted: number;
  readonly cachedDuplicates: number;
  readonly businessRejections: number;
  readonly admissionRefusals: number;
  readonly unexpectedFailures: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly latencyP99Ms: number;
  readonly latencyMaxMs: number;
  readonly meanGroupCommitBatch: number;
  readonly maxQueueDepth: number;
}

async function post(
  port: number, route: string, user: string, body: Record<string, unknown>,
): Promise<{ status: number; duplicate: boolean; code: string | null }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-demo-user": user },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON */ }
  const error = parsed["error"] as Record<string, unknown> | undefined;
  return {
    status: response.status,
    duplicate: parsed["duplicate"] === true,
    code: error === undefined ? null : String(error["code"]),
  };
}

/**
 * Run one workload against a freshly started application.
 *
 * Setup - funding, the resting book, warm-up - happens entirely outside the
 * measured interval.
 */
export async function runHttpWorkload(
  workload: HttpWorkload, options: { projectorActive?: boolean } = {},
): Promise<HttpResult> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `httpbench-${workload.label}-`));
  let app: RunningApp | null = null;
  try {
    app = await startApp({
      walDirectory: directory, port: 0, database: undefined,
      provisionDemoBalances: false, enableAdmin: true,
      announceBoundaryIntervalMs: options.projectorActive === true ? 25 : 1_000_000,
    });
    const port = app.port;

    // ── SETUP, outside the window ──
    await post(port, "/api/admin/credit", "alice", { userId: 1, asset: "USDT", amount: "100000000.00" });
    await post(port, "/api/admin/credit", "alice", { userId: 2, asset: "BTC", amount: "1000.00000000" });
    // A deep resting sell, so takers always have something to hit.
    await post(port, "/api/orders", "bob", { side: "sell", price: "100.00", quantity: "900.00000000" });
    // Warm-up requests, discarded: the first requests pay JIT and connection
    // setup, and including them would understate steady-state throughput.
    for (let i = 0; i < 200; i++) {
      await post(port, "/api/orders", "alice", { side: "buy", price: "100.00", quantity: "0.00010000" });
    }
    const marksBefore = app.exchange.watermarks();
    const batchesBefore = app.exchange.batchStats();

    // ── THE MEASURED WINDOW ──
    const latencies: number[] = [];
    let newlyAccepted = 0;
    let cachedDuplicates = 0;
    let businessRejections = 0;
    let admissionRefusals = 0;
    let unexpectedFailures = 0;
    let maxQueueDepth = 0;
    const duplicateFraction = workload.duplicateFraction ?? 0;
    const rejectFraction = workload.rejectFraction ?? 0;

    let issued = 0;
    const started = hrtime.bigint();
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = issued;
        if (index >= workload.requests) return;
        issued += 1;
        // Deterministic mix, so repeats are comparable.
        const isDuplicate = duplicateFraction > 0 && (index % Math.round(1 / duplicateFraction)) === 0;
        const isReject = !isDuplicate && rejectFraction > 0
          && (index % Math.round(1 / rejectFraction)) === 1;
        const user = isReject ? "carol" : "alice";       // carol is unfunded
        const body: Record<string, unknown> = {
          side: "buy", price: "100.00", quantity: "0.00010000",
          ...(isDuplicate ? { idempotencyKey: "bench-duplicate" } : {}),
        };
        const at = hrtime.bigint();
        try {
          const response = await post(port, "/api/orders", user, body);
          latencies.push(Number(hrtime.bigint() - at) / 1e6);
          if (response.status === 201) newlyAccepted += 1;
          else if (response.status === 200 && response.duplicate) cachedDuplicates += 1;
          else if (response.status === 422) businessRejections += 1;
          else if (response.status === 503) admissionRefusals += 1;
          else unexpectedFailures += 1;
        } catch {
          unexpectedFailures += 1;
        }
        const depth = app?.exchange.stats.queueDepth ?? 0;
        if (depth > maxQueueDepth) maxQueueDepth = depth;
      }
    };
    await Promise.all(Array.from({ length: workload.concurrency }, async () => worker()));
    const elapsedSeconds = Number(hrtime.bigint() - started) / 1e9;
    // ── END OF THE WINDOW ──

    const marksAfter = app.exchange.watermarks();
    const batchesAfter = app.exchange.batchStats();
    const flushes = batchesAfter.flushes - batchesBefore.flushes;
    const synchronised = batchesAfter.decisionsSynchronised - batchesBefore.decisionsSynchronised;
    const lat = summarise(latencies.map((ms) => ms * 1e6), "individual operations");

    return Object.freeze({
      workload: workload.label,
      requests: workload.requests,
      concurrency: workload.concurrency,
      projectorActive: options.projectorActive === true,
      durability: "group-commit, fsync=on, ext4 nobarrier (no device cache flush)",
      elapsedSeconds,
      httpRequestsPerSecond: workload.requests / elapsedSeconds,
      // Duplicates deliberately excluded: a cached response executed nothing.
      newTransactionsPerSecond: newlyAccepted / elapsedSeconds,
      durableDecisionsPerSecond: (marksAfter.durableSeq - marksBefore.durableSeq) / elapsedSeconds,
      newlyAccepted, cachedDuplicates, businessRejections, admissionRefusals, unexpectedFailures,
      latencyP50Ms: lat.p50Ns / 1e6,
      latencyP95Ms: lat.p95Ns / 1e6,
      latencyP99Ms: lat.p99Ns / 1e6,
      latencyMaxMs: lat.maxNs / 1e6,
      meanGroupCommitBatch: synchronised / Math.max(1, flushes),
      maxQueueDepth,
    });
  } finally {
    if (app !== null) await app.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function environmentNote(): Record<string, string> {
  const out: Record<string, string> = {};
  try { out["kernel"] = execSync("uname -r").toString().trim(); } catch { /* ignore */ }
  out["cpus"] = String(os.cpus().length);
  out["node"] = process.version;
  return out;
}
