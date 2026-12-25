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
const J = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

interface ChildRun {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly lines: readonly Record<string, unknown>[];
}

function runChild(directory: string, point: CrashPoint | "none", phase: "setup" | "decide" | "observe"): ChildRun {
  const r = spawnSync(process.execPath, [CHILD, directory, point, phase], { encoding: "utf8", timeout: 60_000 });
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  if (r.stderr !== null && r.stderr.length > 0 && r.status !== 0 && r.signal === null) {
    // Surface a genuine child error rather than failing on a confusing assertion.
    assert.fail(`child failed: ${r.stderr.slice(0, 500)}`);
  }
  return { status: r.status, signal: r.signal, lines };
}

/**
 * The documented manual recovery step after an abnormal termination.
 *
 * A SIGKILLed process cannot release its lock, and the design refuses to
 * remove another process's lock on the basis that it looks stale - a pid is
 * not proof of liveness. So startup fails closed and an operator must confirm
 * no exchange process is running and remove the lockfile by hand.
 *
 * Here the parent has positive proof of death: it spawned the child and
 * observed SIGKILL. That is the confirmation the procedure asks for, so
 * performing it in the test is the procedure, not a workaround.
 */
function manualLockRecovery(directory: string): void {
  const lockPath = path.join(directory, LOCK_FILENAME);
  assert.ok(fs.existsSync(lockPath), "a killed process must leave its lock behind, so recovery fails closed");
  const info = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number };
  assert.equal(typeof info.pid, "number", "the lock records who held it, for an operator to check");
  fs.unlinkSync(lockPath);
}

function tmp(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `d3-${name}-`));
}

/** Independently expected state after the crossing buy has been applied. */
const EXPECTED_AFTER_FILL = {
  user1Btc: { available: 100_000_000n, locked: 0n },
  user2Usdt: { available: 100_000_000n, locked: 0n },
  trades: 1,
  transactionSeq: 4,
};

describe("D3: process-crash recovery at every pipeline boundary", () => {
  const boundaries: readonly CrashPoint[] = [
    "beforeAppend",
    "afterAppendBeforeFsync",
    "afterFsyncBeforeApply",
    "applyAccounts",
    "applyStore",
    "applyBook",
    "afterApplyBeforeResponse",
    "afterResponse",
  ];

  for (const point of boundaries) {
    test(`X. killed at ${point}: the log and the recovered state agree`, async () => {
      const dir = tmp(point);
      try {
        const setup = runChild(dir, "none", "setup");
        assert.equal(setup.status, 0, "setup must exit cleanly");
        assert.equal((setup.lines[0] as { decisions: number }).decisions, 3);

        const crash = runChild(dir, point, "decide");
        assert.equal(crash.signal, "SIGKILL", `the child must be killed at ${point}, not exit normally`);
        assert.deepEqual(crash.lines, [{ reached: point }], "the child reported reaching the boundary and nothing after it");

        // The killed child could not release its lock; recovery fails closed
        // until an operator confirms death and clears it.
        assert.throws(() => DurableExchange.open(dir, MARKET_INPUT), /already owned/);
        manualLockRecovery(dir);

        // ── What the log holds ──
        const scan = scanLog(dir);
        assert.notEqual(scan.kind, "corrupt", `a crash at ${point} must never leave a corrupt log: ${J(scan)}`);

        // ── Recovery ──
        const x = DurableExchange.open(dir, MARKET_INPUT);
        assert.deepEqual(x.checkInvariants(), [], `invariants must hold after recovering from ${point}`);

        const applied = x.allOrders().some((o) => o.status === "FILLED");
        const recovered = readLog(dir, MARKET);
        const decisionRecorded = recovered.records.length === 5;

        // The decision is either absent or complete. There is no state in
        // which it is half-recorded, because a frame is only valid whole.
        assert.equal(
          applied, decisionRecorded,
          `recovered state must reflect the log exactly: applied=${applied} recorded=${decisionRecorded}`,
        );

        // ── What each boundary REQUIRES, not merely what it permits ──
        //
        // Asserting only "state agrees with the log" is necessary but not
        // sufficient: at a boundary past the barrier it would also be
        // satisfied by the decision having vanished entirely, which would be
        // a durability failure. Each boundary therefore states its own
        // requirement.
        if (point === "beforeAppend") {
          assert.equal(decisionRecorded, false, "nothing may be recorded before the append begins");
        } else if (point === "afterAppendBeforeFsync") {
          // Either is correct: the bytes were with the kernel but no barrier
          // had returned, and no caller had been acknowledged.
          assert.ok(true, "absent or complete are both permitted here");
        } else {
          // afterFsyncBeforeApply, the three application boundaries, and
          // everything after them are all PAST a returned fsync.
          assert.equal(decisionRecorded, true,
            `a decision whose fsync had already returned must survive a crash at ${point}`);
        }

        if (decisionRecorded) {
          // Everything the record promised is now in memory, including the
          // trade and both sides of the settlement.
          assert.equal(J(x.balanceOf(1, "BTC")), J(EXPECTED_AFTER_FILL.user1Btc), "the buyer received base");
          assert.equal(J(x.balanceOf(2, "USDT")), J(EXPECTED_AFTER_FILL.user2Usdt), "the seller received quote");
          assert.equal(x.counters().nextTransactionSeq, EXPECTED_AFTER_FILL.transactionSeq + 1);
          assert.equal(x.counters().nextTradeId, 2, "one trade was allocated");
          assert.equal(x.allOrders().filter((o) => o.status === "FILLED").length, 2, "both orders are filled");
          assert.equal(x.bestBid(), null);
          assert.equal(x.bestAsk(), null, "the book is empty and uncrossed");
        } else {
          // Nothing happened: the resting sell is untouched and the buyer's
          // quote is still entirely available.
          assert.equal(x.allOrders().length, 1);
          assert.equal(x.orderOf(1)?.status, "OPEN");
          assert.equal(x.balanceOf(1, "BTC").available, 0n);
          assert.equal(x.counters().nextTransactionSeq, 4);
        }

        // ── A retry under the same key must never execute twice ──
        const before = J({ c: x.counters(), o: x.allOrders(), b: x.balanceOf(1, "BTC") });
        const retry = await x.submit({
          command: { kind: "place", userId: 1, side: "buy", price: "100000000", quantity: "100000000" },
          idempotencyKey: "crash-key",
        });

        if (decisionRecorded) {
          // The decision was durable, so the key is known even though the
          // original caller was never acknowledged.
          assert.equal(retry.duplicate, true, "a recovered decision must be served, not re-executed");
          assert.equal(retry.status, "accepted");
          if (retry.status === "accepted") {
            assert.equal(retry.transaction.transactionSeq, EXPECTED_AFTER_FILL.transactionSeq);
          }
          assert.equal(J({ c: x.counters(), o: x.allOrders(), b: x.balanceOf(1, "BTC") }), before,
            "serving a recovered decision changes nothing");
        } else {
          // The decision was never recorded, so this is a first attempt. It
          // executes, and executes exactly once.
          assert.equal(retry.duplicate, false);
          assert.equal(retry.status, "accepted");
          const again = await x.submit({
            command: { kind: "place", userId: 1, side: "buy", price: "100000000", quantity: "100000000" },
            idempotencyKey: "crash-key",
          });
          assert.equal(again.duplicate, true, "and the retry after it is a duplicate");
          assert.equal(x.allOrders().filter((o) => o.userId === 1).length, 1, "exactly one order for the buyer");
        }

        assert.deepEqual(x.checkInvariants(), []);
        await x.shutdown();

        // ── Reopening again is stable ──
        const y = DurableExchange.open(dir, MARKET_INPUT);
        assert.deepEqual(y.checkInvariants(), []);
        await y.shutdown();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("X8. a result the caller actually observed survives", () => {
    // The strongest case: the child awaited the outcome, printed it, and only
    // then died. Something was genuinely promised to someone, so losing it
    // would be a durability failure rather than an unacknowledged decision.
    const dir = tmp("observed");
    try {
      assert.equal(runChild(dir, "none", "setup").status, 0);
      const crash = runChild(dir, "none", "observe");
      assert.equal(crash.signal, "SIGKILL", "the child must die after reporting, not exit");
      const reported = crash.lines.find((l) => "observed" in l) as
        { observed: string; transactionSeq: number; trades: number; buyerBtc: { available: string } } | undefined;
      assert.notEqual(reported, undefined, "the child must have reported an observed outcome");
      if (reported === undefined) return;
      assert.equal(reported.observed, "accepted");
      assert.equal(reported.trades, 1);

      manualLockRecovery(dir);
      const x = DurableExchange.open(dir, MARKET_INPUT);
      assert.deepEqual(x.checkInvariants(), []);
      assert.equal(x.counters().nextTransactionSeq, reported.transactionSeq + 1,
        "the observed transaction is present after recovery");
      assert.equal(J(x.balanceOf(1, "BTC")), J({ available: BigInt(reported.buyerBtc.available), locked: 0n }),
        "and the balance the caller was shown is the balance that survived");
      assert.equal(x.allOrders().filter((o) => o.status === "FILLED").length, 2);
      void x.shutdown();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("X9. a crash leaves at most one incomplete frame, and never a corrupt one", () => {
    // Across every boundary, the log must always scan as clean or torn-tail.
    // This is the property that makes the permitted tail repair safe.
    const results: string[] = [];
    for (const point of ["beforeAppend", "afterAppendBeforeFsync", "afterFsyncBeforeApply", "applyStore", "afterResponse"] as const) {
      const dir = tmp(`scan-${point}`);
      try {
        runChild(dir, "none", "setup");
        runChild(dir, point, "decide");
        manualLockRecovery(dir);
        const scan = scanLog(dir);
        assert.notEqual(scan.kind, "corrupt", `${point} produced a corrupt log`);
        const frames = scan.kind === "corrupt" ? scan.framesBefore.length : scan.frames.length;
        const torn = scan.kind === "torn-tail" ? scan.discardableBytes : 0;
        results.push(`${point}: ${scan.kind}, ${frames} frames, ${torn} torn bytes`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    for (const r of results) console.log(`#       ${r}`);
  });

  test("X10. what these tests do and do not establish", () => {
    // Recorded as an assertion so the claim travels with the code.
    //
    // ESTABLISHED: a decision that reached fsync before the process was
    // SIGKILLed is recovered completely; a decision that did not is either
    // absent or complete, never half-applied; a retry under the same key never
    // executes twice; and no crash boundary produces a corrupt log.
    //
    // NOT ESTABLISHED: power-loss durability. SIGKILL destroys the process but
    // leaves the kernel's page cache intact, so bytes that were written but
    // not yet fsynced still reach the file. A power cut does not behave that
    // way, and whether fsync's barrier is honoured depends on the device and
    // the filesystem - neither of which any test here exercises.
    const dir = tmp("claims");
    try {
      runChild(dir, "none", "setup");
      // Demonstrating the gap concretely: an appended-but-unsynced frame
      // survives a process kill, which is exactly why this is not a
      // power-loss test.
      const crash = runChild(dir, "afterAppendBeforeFsync", "decide");
      assert.equal(crash.signal, "SIGKILL");
      manualLockRecovery(dir);
      const recovered = readLog(dir, MARKET);
      assert.equal(recovered.records.length, 5,
        "the unsynced frame survived the process death - the page cache did not die with it");
      console.log("#       X10: an appended-but-unsynced frame survived SIGKILL, which is why this is not a power-loss test");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
