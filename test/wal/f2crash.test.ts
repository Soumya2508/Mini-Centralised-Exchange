import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { listSnapshots, snapshotDirectory } from "../../src/wal/snapshot.js";
import { LOCK_FILENAME } from "../../src/wal/lock.js";
import type { CrashPoint } from "../../src/wal/crashpoints.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
const CHILD = path.resolve("build/test/wal/crash-child.js");
const tmp = (n: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `f2-${n}-`));

function runChild(directory: string, point: CrashPoint | "none", phase: string, mode?: string): {
  signal: NodeJS.Signals | null; status: number | null; lines: Record<string, unknown>[];
} {
  const args = [CHILD, directory, point, phase];
  if (mode !== undefined) args.push(mode);
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000 });
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  if ((r.stderr ?? "").length > 0 && r.status !== 0 && r.signal === null) {
    assert.fail(`child failed: ${(r.stderr ?? "").slice(0, 400)}`);
  }
  return { signal: r.signal, status: r.status, lines };
}

function clearLock(directory: string): void {
  const p = path.join(directory, LOCK_FILENAME);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

describe("Stage F: process crashes around snapshot publication", () => {
  const boundaries: ReadonlyArray<readonly [CrashPoint, string, boolean]> = [
    ["snapshotCaptured", "during capture, before anything is written", false],
    ["snapshotSyncedBeforeRename", "after the temporary file is synchronised, before rename", false],
    ["snapshotRenamedBeforeDirSync", "after rename, before the directory is synchronised", true],
    ["snapshotPublished", "after publication completes", true],
  ];

  for (const [point, description, expectPublished] of boundaries) {
    test(`S. killed ${description}`, async () => {
      const dir = tmp(point);
      try {
        assert.equal(runChild(dir, "none", "setup").status, 0);
        const crash = runChild(dir, point, "snapshot", "group-commit");
        assert.equal(crash.signal, "SIGKILL", `the child must be killed at ${point}`);
        const reported = crash.lines[0] as { acknowledged: number } | undefined;
        assert.notEqual(reported, undefined);
        clearLock(dir);

        const generations = listSnapshots(dir);
        if (expectPublished) {
          assert.equal(generations.length, 1, `${point}: the snapshot must be discoverable`);
        } else {
          assert.equal(generations.length, 0, `${point}: nothing may be published yet`);
          // A temporary file may remain, and must be ignored rather than used.
          const sd = snapshotDirectory(dir);
          if (fs.existsSync(sd)) {
            const temps = fs.readdirSync(sd).filter((f) => f.endsWith(".tmp"));
            assert.ok(temps.length <= 1, "at most one temporary file");
          }
        }

        // Whatever happened to the checkpoint, every acknowledged transaction
        // survives - the WAL is authoritative and the snapshot is optional.
        const x = DurableExchange.open(dir, MARKET_INPUT, { durability: "group-commit" });
        assert.deepEqual(x.checkInvariants(), [], `${point}: invariants after recovery`);
        assert.equal(x.watermarks().publishedSeq, reported?.acknowledged,
          `${point}: every acknowledged decision must be recovered`);
        assert.equal(x.recovery.snapshotsRejected.length, 0, `${point}: no generation should be refused`);
        if (expectPublished) {
          assert.notEqual(x.recovery.snapshotUsed, null, `${point}: the published checkpoint is used`);
        } else {
          assert.equal(x.recovery.snapshotUsed, null, `${point}: recovery falls back to the log`);
        }

        // Decisions after the crash still work, and a further recovery is stable.
        const after = await x.submit({
          command: { kind: "place", userId: 3, side: "buy", price: "60000000", quantity: "5000000" },
        });
        assert.equal(after.status, "accepted");
        const state = x.counters().nextTransactionSeq;
        await x.shutdown();

        const again = DurableExchange.open(dir, MARKET_INPUT, { durability: "group-commit" });
        assert.equal(again.counters().nextTransactionSeq, state, `${point}: a second recovery is stable`);
        assert.deepEqual(again.checkInvariants(), []);
        console.log(`#       ${point}: ${generations.length} generation(s), acknowledged seq ${reported?.acknowledged} recovered`);
        await again.shutdown();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("S5. a crash after later decisions keeps both the checkpoint and the tail", async () => {
    const dir = tmp("tail");
    try {
      assert.equal(runChild(dir, "none", "setup").status, 0);
      // Publish a snapshot cleanly, then crash after further decisions.
      const clean = runChild(dir, "none", "snapshot", "group-commit");
      assert.equal(clean.status, 0);
      assert.equal(listSnapshots(dir).length, 1);

      const crash = runChild(dir, "afterResponse", "decide", "group-commit");
      assert.equal(crash.signal, "SIGKILL");
      clearLock(dir);

      const x = DurableExchange.open(dir, MARKET_INPUT, { durability: "group-commit" });
      assert.notEqual(x.recovery.snapshotUsed, null, "the checkpoint is still used");
      assert.ok(x.recovery.decisionsReplayed > 0, "and the decisions after it are replayed");
      assert.deepEqual(x.checkInvariants(), []);
      console.log(`#       tail: checkpoint at ${String(x.recovery.snapshotUsed)}, ${x.recovery.decisionsReplayed} decision(s) replayed after it`);
      await x.shutdown();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("S6. what these snapshot crash tests establish", () => {
    // ESTABLISHED under SIGKILL: a snapshot is discoverable only once renamed;
    // an unrenamed temporary file is ignored; every acknowledged transaction is
    // recovered whether or not a checkpoint survived; recovery refuses no valid
    // generation; and a second recovery is stable.
    //
    // NOT ESTABLISHED: physical power loss. SIGKILL leaves the page cache
    // intact, so a rename that has not been followed by a directory fsync is
    // still visible here and would not necessarily survive a power cut - which
    // is exactly why the directory fsync is performed rather than assumed
    // unnecessary.
    assert.ok(true);
  });
});
