/**
 * A child process that performs one durable decision and is SIGKILLed at a
 * named boundary.
 *
 * SIGKILL rather than an exception on purpose: a throw runs `finally` blocks,
 * settles promises and lets the runtime flush, none of which a real crash
 * does. The parent compares what the log holds afterwards against what the
 * child reported before dying.
 *
 * Usage: node crash-child.js <directory> <crashPoint|none> <phase>
 *   phase "setup"  - fund accounts and rest an order, then exit cleanly
 *   phase "decide" - submit the command that crosses, crashing at the point
 */

import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { armCrash, type CrashPoint } from "../../src/wal/crashpoints.js";

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

const [directory, point, phase, mode] = process.argv.slice(2);
if (directory === undefined || point === undefined || phase === undefined) {
  process.stderr.write("usage: crash-child <dir> <point|none> <setup|decide|observe|batch> [mode]\n");
  process.exit(2);
}

const say = (o: unknown): void => {
  process.stdout.write(`${JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);
};

async function main(): Promise<void> {
  const grouped = mode === "group-commit";
  const x = DurableExchange.open(directory as string, MARKET_INPUT, grouped
    ? { durability: "group-commit", maxBatchSize: 32, maxBatchAgeMs: 10_000, queueCapacity: 256 }
    : {});

  if (phase === "setup") {
    await x.submitAdmin({ command: { kind: "credit", userId: 1, asset: "USDT", amount: "100000000000" } });
    await x.submitAdmin({ command: { kind: "credit", userId: 2, asset: "BTC", amount: "10000000000" } });
    await x.submit({ command: { kind: "place", userId: 2, side: "sell", price: "100000000", quantity: "100000000" } });
    say({ phase: "setup", decisions: x.nextDecisionSeq - 1, orders: x.allOrders().length });
    await x.shutdown();
    return;
  }

  if (phase === "snapshot") {
    await x.submitAdmin({ command: { kind: "credit", userId: 3, asset: "USDT", amount: "50000000000" } });
    await x.submit({ command: { kind: "place", userId: 3, side: "buy", price: "70000000", quantity: "5000000" } });
    const acknowledged = x.watermarks().publishedSeq;
    if (point !== "none") {
      armCrash(point as CrashPoint, () => {
        say({ reached: point, acknowledged });
        process.kill(process.pid, "SIGKILL");
        const until = Date.now() + 5_000;
        while (Date.now() < until) { /* spin until the kernel stops us */ }
      });
    }
    const snap = await x.snapshot();
    // Reached only when the crash point was never hit.
    say({ phase: "snapshot", snapshot: snap, acknowledged, published: x.watermarks().publishedSeq });
    await x.shutdown();
    return;
  }

  if (phase === "batch") {
    // Several decisions in one batch, so a crash can land mid-construction,
    // after several complete appends, or around the barrier.
    if (point !== "none") {
      armCrash(point as CrashPoint, () => {
        say({ reached: point });
        process.kill(process.pid, "SIGKILL");
        const until = Date.now() + 5_000;
        while (Date.now() < until) { /* spin until the kernel stops us */ }
      });
    }
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, (_u, i) => x.submit({
        command: { kind: "place", userId: 1, side: "buy", price: String((50 + i) * 1_000_000), quantity: "5000000" },
        idempotencyKey: `batch-${i}`,
      })),
    );
    say({
      phase: "batch",
      statuses: outcomes.map((o) => o.status),
      accepted: outcomes.filter((o) => o.status === "accepted").length,
      watermarks: x.watermarks(),
    });
    await x.shutdown();
    return;
  }

  // The decision under test: a buy that crosses the resting sell, so it moves
  // balances, creates a trade and changes two orders - the richest record the
  // engine can produce for a single command.
  if (point !== "none") {
    armCrash(point as CrashPoint, () => {
      say({ reached: point });
      // Kill without unwinding. No flush, no finally, no promise settlement.
      process.kill(process.pid, "SIGKILL");
      // If the signal has not landed yet, block so nothing further runs.
      const until = Date.now() + 5_000;
      while (Date.now() < until) { /* spin until the kernel stops us */ }
    });
  }

  const outcome = await x.submit({
    command: { kind: "place", userId: 1, side: "buy", price: "100000000", quantity: "100000000" },
    idempotencyKey: "crash-key",
  });

  // "observe": the caller has the successful outcome in hand and has written
  // it out, so the parent can see what was promised before the process dies.
  // This is stronger than a hook immediately after settlement: there the
  // result existed but nobody had received it, so nothing had been promised.
  if (phase === "observe") {
    say({
      observed: outcome.status,
      transactionSeq: outcome.status === "accepted" ? outcome.transaction.transactionSeq : null,
      trades: outcome.status === "accepted" ? outcome.transaction.trades.length : 0,
      buyerBtc: x.balanceOf(1, "BTC"),
    });
    process.kill(process.pid, "SIGKILL");
    const until = Date.now() + 5_000;
    while (Date.now() < until) { /* spin until the kernel stops us */ }
  }

  say({
    phase: "decide", status: outcome.status,
    transactionSeq: outcome.status === "accepted" ? outcome.transaction.transactionSeq : null,
    trades: outcome.status === "accepted" ? outcome.transaction.trades.length : 0,
    decisions: x.nextDecisionSeq - 1,
    balance1: x.balanceOf(1, "BTC"), balance2: x.balanceOf(2, "USDT"),
  });
  await x.shutdown();
}

void main().catch((error: unknown) => {
  say({ error: error instanceof Error ? error.message : String(error) });
  process.exit(3);
});
