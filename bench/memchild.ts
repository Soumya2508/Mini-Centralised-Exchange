/**
 * Peak-memory probe, run as its own process so the figure is not polluted by
 * the benchmark harness.
 *
 * Reports two DIFFERENT things that are easy to conflate:
 *   - the scanner's buffer, which is bounded by one chunk plus one maximum
 *     frame regardless of log length;
 *   - the reconstructed state, which is NOT bounded: it holds every account
 *     and resting order the history produced.
 *
 * Peak RSS comes from VmHWM in /proc, which is the kernel's high-water mark
 * for this process, not a sampled guess.
 */
import * as fs from "node:fs";

import { DurableExchange } from "../src/wal/DurableExchange.js";
import { DEFAULT_CHUNK_BYTES } from "../src/wal/incremental.js";
import { MAX_PAYLOAD_BYTES, FRAME_OVERHEAD } from "../src/wal/format.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

function peakRssBytes(): number {
  try {
    const status = fs.readFileSync("/proc/self/status", "utf8");
    const line = status.split("\n").find((l) => l.startsWith("VmHWM:"));
    const kb = Number((line ?? "").replace(/[^0-9]/g, ""));
    return Number.isFinite(kb) ? kb * 1024 : 0;
  } catch { return 0; }
}

async function main(): Promise<void> {
  const dir = process.argv[2] as string;
  const x = DurableExchange.open(dir, MARKET_INPUT, {
    durability: "group-commit", idempotencyCapacity: 500_000, queueCapacity: 65_536,
  });
  const r = x.recovery;
  const heap = process.memoryUsage();
  process.stdout.write(JSON.stringify({
    decisionsReplayed: r.decisionsReplayed,
    snapshotUsed: r.snapshotUsed,
    idempotencyKeysRestored: r.idempotencyKeysRestored,
    peakRssBytes: peakRssBytes(),
    heapUsedBytes: heap.heapUsed,
    // Bounded by construction, independent of history length.
    scannerBufferBytes: DEFAULT_CHUNK_BYTES + MAX_PAYLOAD_BYTES + FRAME_OVERHEAD,
    startupMs: r.durationMs,
  }) + "\n");
  await x.shutdown();
}

void main();
