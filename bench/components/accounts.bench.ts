/** Accounts: lookup, stage and commit, against a populated account set. */
import { createMarket } from "../../src/domain/units.js";
import { Accounts } from "../../src/state/Accounts.js";
import type { BalanceUpdate } from "../../src/state/Accounts.js";
import { runBenchmark, makeRandom, type BenchmarkResult } from "../harness.js";

const CREDIT = 10n ** 15n;

const MARKET = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

/** An Accounts with `n` funded accounts. Built once per configuration. */
function populated(n: number): { accounts: Accounts; ids: number[] } {
  const accounts = new Accounts(MARKET);
  const ids: number[] = [];
  for (let i = 1; i <= n; i++) {
    const r = accounts.stageCredit({ userId: i, asset: MARKET.quote, amount: CREDIT });
    if (!r.ok) throw new Error(`credit ${i}: ${r.code}`);
    accounts.commit(r.staged);
    ids.push(i);
  }
  return { accounts, ids };
}

function tradeUpdates(ids: readonly number[], count: number, rnd: () => number): BalanceUpdate[] {
  const ups: BalanceUpdate[] = [];
  const used = new Set<number>();
  while (ups.length < count) {
    const id = ids[Math.floor(rnd() * ids.length)] as number;
    if (used.has(id)) continue;
    used.add(id);
    // Absolute post-transaction values, so committing the same batch twice
    // is idempotent and the state cannot drift across repeated samples.
    ups.push({ userId: id, asset: MARKET.quote, availableAfter: CREDIT - 1000n, lockedAfter: 1000n });
  }
  return ups;
}

export function accountsBenchmarks(): BenchmarkResult[] {
  const results: BenchmarkResult[] = [];

  // ── Lookup against account-set size ──
  for (const n of [100, 10_000, 100_000]) {
    const { accounts, ids } = populated(n);
    const rnd = makeRandom(0x5EED_2);
    const probe: number[] = [];
    for (let i = 0; i < 4096; i++) probe.push(ids[Math.floor(rnd() * ids.length)] as number);
    let k = 0;
    results.push(runBenchmark({
      name: `balanceOf, ${n.toLocaleString()} accounts`,
      group: "Accounts lookup",
      config: { accounts: n },
      setup: () => (k = (k + 1) & 4095),
      operation: (i) => accounts.balanceOf(probe[i] as number, MARKET.quote),
      note: "Expected flat: a Map lookup is independent of account count.",
    }));
  }

  // ── Control: is the lookup growth algorithmic, or is it the cache? ──
  //
  // balanceOf is a Map.get, which should not care how large the Map is. If the
  // cost nevertheless grows with account count, the explanation is memory, not
  // algorithm - and the way to tell is to keep the Map large while shrinking
  // the WORKING SET. A hot subset that stays fast exonerates the algorithm.
  {
    const { accounts, ids } = populated(100_000);
    for (const working of [100, 1_000, 100_000]) {
      const rnd = makeRandom(0x5EED_C);
      const hot = ids.slice(0, working);
      const probe: number[] = [];
      for (let i = 0; i < 4096; i++) probe.push(hot[Math.floor(rnd() * hot.length)] as number);
      let k = 0;
      results.push(runBenchmark({
        name: `balanceOf, 100,000 accounts, ${working.toLocaleString()} hot`,
        group: "Accounts lookup (working-set control)",
        config: { accounts: 100_000, workingSet: working },
        innerIterations: 50_000,
        setup: () => (k = (k + 1) & 4095),
        operation: (i) => accounts.balanceOf(probe[i] as number, MARKET.quote),
        note: "Map size fixed at 100,000; only the touched subset varies.",
      }));
    }
  }

  // ── Stage against batch size, at a fixed account-set size ──
  const big = populated(100_000);
  for (const affected of [1, 10, 100, 1_000]) {
    const rnd = makeRandom(0x5EED_3 + affected);
    const batches: BalanceUpdate[][] = [];
    for (let i = 0; i < 64; i++) batches.push(tradeUpdates(big.ids, affected, rnd));
    let k = 0;
    results.push(runBenchmark({
      name: `stageTrade, ${affected} account(s) affected`,
      group: "Accounts staging",
      mode: affected >= 100 ? "latency" : "throughput",
      config: { accounts: 100_000, affected },
      innerIterations: affected >= 1_000 ? 120 : affected >= 100 ? 300 : 2_000,
      setup: () => (k = (k + 1) & 63),
      operation: (i) => big.accounts.stageTrade(batches[i] as BalanceUpdate[]),
      note: "Staged batches are never committed, so the state does not drift.",
    }));
  }

  // ── Commit, measured individually because each one mutates ──
  for (const affected of [1, 100, 1_000]) {
    const rnd = makeRandom(0x5EED_4 + affected);
    results.push(runBenchmark({
      name: `commit, ${affected} account(s) affected`,
      group: "Accounts commit",
      mode: "latency",
      config: { accounts: 100_000, affected },
      innerIterations: affected >= 1_000 ? 120 : 400,
      setup: () => {
        const r = big.accounts.stageTrade(tradeUpdates(big.ids, affected, rnd));
        if (!r.ok) throw new Error(`stage: ${r.code}`);
        return r.staged;
      },
      operation: (staged) => { big.accounts.commit(staged); return staged; },
      note: "Setup cost (staging) is excluded from the timing.",
    }));
  }

  return results;
}
