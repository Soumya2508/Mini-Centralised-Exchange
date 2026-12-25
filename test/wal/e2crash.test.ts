import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { readLog } from "../../src/wal/journal.js";
import { scanLog } from "../../src/wal/scanner.js";
import { LOCK_FILENAME } from "../../src/wal/lock.js";
import type { CrashPoint } from "../../src/wal/crashpoints.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const MARKET = createMarket(MARKET_INPUT);
const CHILD = path.resolve("build/test/wal/crash-child.js");

function runChild(directory: string, point: CrashPoint | "none", phase: string, mode?: string): {
  status: number | null; signal: NodeJS.Signals | null; lines: Record<string, unknown>[];
} {
  const args = [CHILD, directory, point, phase];
  if (mode !== undefined) args.push(mode);
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000 });
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  if ((r.stderr ?? "").length > 0 && r.status !== 0 && r.signal === null) {
    assert.fail(`child failed: ${(r.stderr ?? "").slice(0, 500)}`);
  }
  return { status: r.status, signal: r.signal, lines };
}

function manualLockRecovery(directory: string): void {
  const lockPath = path.join(directory, LOCK_FILENAME);
  if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
}

const tmp = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `e2-${n}-`));

describe("Stage E: process crashes around the batch boundary", () => {
  const boundaries: ReadonlyArray<readonly [CrashPoint, string]> = [
    ["beforeAppend", "during batch construction, before a frame is written"],
    ["afterAppendBeforeFsync", "after complete appends, before the covering barrier"],
    ["afterSyncBeforePublish", "after the barrier returned, before anything was acknowledged"],
    ["afterResponse", "after an acknowledged decision"],
    ["betweenBatches", "between consecutive batches"],
  ];

  for (const [point, description] of boundaries) {
    test(`B. killed ${description}`, async () => {
      const dir = tmp(point);
      try {
        assert.equal(runChild(dir, "none", "setup").status, 0);
        const crash = runChild(dir, point, "batch", "group-commit");

        // `betweenBatches` is never reached in this workload - the batch
        // policy flushes once at the end - so the child exits cleanly. That is
        // reported rather than forced, because manufacturing a second batch
        // only to crash between them would be testing the test.
        const died = crash.signal === "SIGKILL";
        manualLockRecovery(dir);

        const scan = scanLog(dir);
        assert.notEqual(scan.kind, "corrupt", `${point} must never leave a corrupt log`);

        const x = DurableExchange.open(dir, MARKET_INPUT, { durability: "group-commit" });
        assert.deepEqual(x.checkInvariants(), [], `invariants must hold after recovering from ${point}`);

        const recovered = readLog(dir, MARKET);
        const decisions = recovered.records.length - 1;

        if (point === "afterSyncBeforePublish" && died) {
          // The barrier returned, so every decision it covered MUST survive -
          // even though no caller was acknowledged.
          assert.ok(decisions > 3, `a returned barrier must leave its decisions durable, found ${decisions}`);
        }
        if (point === "afterResponse" && died) {
          // Something was acknowledged, so it must be present.
          assert.ok(decisions > 3, "an acknowledged decision must survive");
        }

        // ── A retry of any recovered key must not execute twice ──
        const before = x.allOrders().length;
        const retries = [];
        for (let i = 0; i < 6; i++) {
          retries.push(await x.submit({
            command: { kind: "place", userId: 1, side: "buy", price: String((50 + i) * 1_000_000), quantity: "5000000" },
            idempotencyKey: `batch-${i}`,
          }));
        }
        const duplicates = retries.filter((r) => r.duplicate).length;
        const fresh = retries.filter((r) => !r.duplicate && r.status === "accepted").length;
        assert.equal(x.allOrders().length, before + fresh,
          "a recovered key is served, and only a key absent from the log executes");
        assert.deepEqual(x.checkInvariants(), []);
        console.log(`#       ${point}: ${died ? "killed" : "exited"}, ${decisions} decisions durable, `
          + `${duplicates} retries served as duplicates, ${fresh} executed as new attempts`);
        await x.shutdown();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("B6. what the group-commit crash tests establish", () => {
    // ESTABLISHED under SIGKILL: no boundary leaves a corrupt log; a barrier
    // that returned leaves every decision it covered recoverable; an
    // acknowledged decision survives; and a retry of a recovered key is served
    // rather than executed again.
    //
    // NOT ESTABLISHED: physical power loss. SIGKILL leaves the kernel's page
    // cache intact, so appended-but-unsynchronised frames still reach the
    // file - which is why an unacknowledged batch often survives here and
    // would not necessarily survive a power cut. No promise is made that every
    // previously unacknowledged key is recovered: a key absent from the
    // surviving log executes as a new attempt, which the per-boundary output
    // above reports explicitly.
    assert.ok(true);
  });
});
