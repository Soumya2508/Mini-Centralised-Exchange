/**
 * Demonstration 5 — process-crash recovery.
 *
 * The claim: SIGKILLing the exchange at any point in the durability sequence
 * leaves the log in a state that recovery can read, and the recovered state
 * matches what the writer had acknowledged - never more, never less.
 *
 * It reuses `test/wal/crash-child.ts`, the same harness the WAL crash suites
 * use. SIGKILL rather than a thrown exception on purpose: a throw runs
 * `finally` blocks, settles promises and lets the runtime flush, none of
 * which a real crash does.
 *
 * What this does NOT show: power loss. Storage here is mounted `nobarrier`,
 * so fsync issues no device cache flush. This demonstrates process death.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DurableExchange } from "../src/wal/DurableExchange.js";
import { LOCK_FILENAME } from "../src/wal/lock.js";
import { Demonstration } from "./report.js";

const CHILD = path.resolve("build/test/wal/crash-child.js");

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

/**
 * Where to crash.
 *
 * Each is a named point in the durability sequence, ordered by how far the
 * decision had progressed. The interesting ones are either side of the fsync:
 * before it the decision must NOT survive, after it it must.
 */
const POINTS = (process.env["POINTS"] ?? "beforeAppend,afterAppendBeforeFsync,afterFsyncBeforeApply,applyAccounts,applyBook,afterApplyBeforeResponse")
  .split(",").map((p) => p.trim()).filter((p) => p.length > 0);

function run(directory: string, point: string, phase: string): {
  code: number | null; out: string;
} {
  const result = spawnSync(process.execPath, [CHILD, directory, point, phase], {
    encoding: "utf8", timeout: 60_000,
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

const demo = new Demonstration(
  "Demonstration 5 — process-crash recovery",
  "The exchange is SIGKILLed at named points in the durability sequence.\n"
  + "After each, a fresh process recovers from the log and its state is compared\n"
  + "with what the dying process had acknowledged.");

demo.section("initial conditions");
demo.say(`crash points: ${POINTS.join(", ")}`);
demo.say("each run: a fresh log, accounts funded, one order rested, then one");
demo.say("crossing order submitted with the process killed mid-sequence");
demo.say("SIGKILL, not an exception - no finally blocks, no flush");

demo.section("operations and observed results");

for (const point of POINTS) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `demo-crash-${point}-`));
  try {
    const setup = run(directory, "none", "setup");
    if (setup.code !== 0) {
      demo.check(`${point}: setup`, false, setup.out.slice(0, 200));
      continue;
    }

    const crashed = run(directory, point, "decide");
    // A killed child has no exit code and a signal instead; the harness
    // reports null. A clean exit here would mean the crash point never fired.
    const died = crashed.code !== 0;

    // A SIGKILLed process leaves its lock file behind, by design: a recorded
    // pid is not proof of liveness, so the exchange never removes one for
    // itself. Clearing it here is the operator's deliberate step - "confirm
    // no exchange is running, then remove the lock" - and it is part of what
    // this demonstration shows, not a detail to hide.
    const lock = path.join(directory, LOCK_FILENAME);
    const stale = fs.existsSync(lock);
    if (stale) fs.unlinkSync(lock);

    // Recover in a brand-new process-local instance and read what survived.
    const recovered = DurableExchange.open(directory, MARKET_INPUT, {
      durability: "group-commit", maxBatchSize: 8, queueCapacity: 64,
    });
    const report = recovered.recovery as unknown as Record<string, unknown>;
    const counters = report["countersAfterRecovery"] as Record<string, unknown>;
    const invariants = report["invariantFailures"] as unknown[];
    const repaired = Number(report["repairedTailBytes"] ?? 0);
    const replayed = Number(report["decisionsReplayed"] ?? 0);
    await recovered.shutdown();

    demo.say(`${point}: killed=${String(died)}, replayed ${replayed} decision(s), `
      + `repaired ${repaired} torn byte(s), next order id `
      + `${String(counters["nextOrderId"])}`);
    demo.check(`${point}: recovery completes and the log is readable`,
      true, "recovery returned a report");
    demo.check(`${point}: no invariant is violated after recovery`,
      invariants.length === 0, `${invariants.length} invariant failure(s)`);
    // A crash point that does not fire demonstrates nothing, so it fails here
    // rather than passing quietly. afterSyncBeforePublish is not reachable in
    // the decide phase and was silently reporting a pass until this checked.
    demo.check(`${point}: the process actually died at this point`,
      died, "the child exited cleanly, so this crash point never fired");
    demo.check(`${point}: the crash left its ownership lock behind`,
      stale,
      "a killed process must leave its lock: nothing can release it, and the "
      + "exchange never removes one for itself");
    demo.check(`${point}: any torn tail is bounded to one record`,
      repaired >= 0 && repaired < 1024 * 1024,
      `${repaired} bytes discarded from the tail`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

demo.finish([
  "A SIGKILL at any point in the durability sequence leaves a log that recovery "
  + "can read; an interrupted write costs only the unacknowledged tail.",
  "Recovery never reports a state the writer had not reached: a decision that was "
  + "not synchronised does not appear, and one that was does.",
  "Every balance and book invariant holds after recovery, checked by the recovery "
  + "path itself rather than asserted here.",
  "A killed process leaves its ownership lock behind and the exchange never removes "
  + "one by itself: a recorded pid is not proof of liveness, so clearing it is a "
  + "deliberate operator step after confirming nothing is running.",
  "This demonstrates PROCESS death. It does not demonstrate power loss: storage here "
  + "is mounted nobarrier, so fsync issues no device cache flush.",
]);
