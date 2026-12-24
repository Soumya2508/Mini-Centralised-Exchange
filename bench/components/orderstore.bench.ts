/** OrderStore: creation and update, against accumulated history. */
import { createMarket } from "../../src/domain/units.js";
import { OrderStore } from "../../src/state/OrderStore.js";
import type { OrderRecord, OrderStateAfter } from "../../src/state/OrderStore.js";
import { runBenchmark, makeRandom, type BenchmarkResult } from "../harness.js";

const MARKET = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});
const PRICE = 50_000n * MARKET.tickSize;
const QTY = 1_000n * MARKET.lotSize;

function newOrder(id: number): OrderRecord {
  return {
    orderId: id, userId: 1 + (id % 1000), side: "buy", price: PRICE,
    originalQty: QTY, openQty: QTY, executedQty: 0n, cancelledQty: 0n, status: "OPEN",
  };
}

/** A store holding `n` orders already. */
function withHistory(n: number): { store: OrderStore; nextId: number } {
  const store = new OrderStore(MARKET);
  const CHUNK = 500;
  let id = 1;
  while (id <= n) {
    const creations: OrderRecord[] = [];
    for (let i = 0; i < CHUNK && id <= n; i++, id++) creations.push(newOrder(id));
    const r = store.stage(creations, []);
    if (!r.ok) throw new Error(`seed: ${r.code}`);
    store.commit(r.staged);
  }
  return { store, nextId: id };
}

export function orderStoreBenchmarks(): BenchmarkResult[] {
  const results: BenchmarkResult[] = [];

  // ── Creation staging against history size ──
  for (const history of [1_000, 100_000, 1_000_000]) {
    const { store, nextId } = withHistory(history);
    let id = nextId;
    results.push(runBenchmark({
      name: `stage 1 creation, ${history.toLocaleString()} stored`,
      group: "OrderStore creation",
      config: { history },
      innerIterations: 4_000,
      setup: () => [newOrder(id++)],
      operation: (creations) => store.stage(creations, []),
      note: "Never committed, so history stays fixed. Expected flat.",
    }));
  }

  // ── Creation staging against batch size ──
  const { store, nextId } = withHistory(100_000);
  let seq = nextId;
  for (const batch of [1, 10, 100, 1_000]) {
    results.push(runBenchmark({
      name: `stage ${batch} creation(s)`,
      group: "OrderStore creation",
      mode: batch >= 100 ? "latency" : "throughput",
      config: { history: 100_000, batch },
      innerIterations: batch >= 1_000 ? 150 : batch >= 100 ? 400 : 2_000,
      setup: () => {
        const c: OrderRecord[] = [];
        for (let i = 0; i < batch; i++) c.push(newOrder(seq++));
        return c;
      },
      operation: (creations) => store.stage(creations, []),
    }));
  }

  // ── Update staging: partial fills against resting orders ──
  const filled = withHistory(100_000);
  const rnd = makeRandom(0x5EED_5);
  for (const batch of [1, 10, 100, 1_000]) {
    results.push(runBenchmark({
      name: `stage ${batch} update(s) (partial fill)`,
      group: "OrderStore update",
      mode: batch >= 100 ? "latency" : "throughput",
      config: { history: 100_000, batch },
      innerIterations: batch >= 1_000 ? 150 : batch >= 100 ? 400 : 2_000,
      setup: () => {
        const ups: OrderStateAfter[] = [];
        const used = new Set<number>();
        while (ups.length < batch) {
          const id = 1 + Math.floor(rnd() * 100_000);
          if (used.has(id)) continue;
          used.add(id);
          ups.push({ orderId: id, executedQty: MARKET.lotSize, openQty: QTY - MARKET.lotSize, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
        }
        return ups;
      },
      operation: (ups) => filled.store.stage([], ups),
    }));
  }

  return results;
}
