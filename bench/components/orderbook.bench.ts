/**
 * OrderBook: insertion, cancellation, lazy traversal, and batch validation.
 *
 * Also measures the O(K^2) -> O(K) validation change against a frozen copy of
 * the pre-fix implementation under an identical protocol.
 */
import { createMarket } from "../../src/domain/units.js";
import { OrderStore } from "../../src/state/OrderStore.js";
import type { OrderId, OrderRecord, StoreAccepted } from "../../src/state/OrderStore.js";
import { OrderBook } from "../../src/state/OrderBook.js";
import type { BookOperation } from "../../src/state/OrderBook.js";
import { BaselineOrderBook } from "../baseline/OrderBook.c59692c.js";
import { runBenchmark, makeRandom, type BenchmarkResult } from "../harness.js";

const MARKET = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});
const QTY = 1_000n * MARKET.lotSize;
const price = (n: number): bigint => BigInt(n) * MARKET.tickSize;

function rec(id: number, p: bigint, openQty = QTY): OrderRecord {
  return {
    orderId: id, userId: 1 + (id % 997), side: "buy", price: p,
    originalQty: QTY, openQty, executedQty: QTY - openQty, cancelledQty: 0n,
    status: openQty === QTY ? "OPEN" : "PARTIALLY_FILLED",
  };
}

/** A book with `levels` distinct prices and `perLevel` resting orders on each. */
function restingBook(levels: number, perLevel: number): {
  store: OrderStore; book: OrderBook; ids: OrderId[]; nextId: number; lonelyPrice: bigint;
} {
  const store = new OrderStore(MARKET);
  const book = new OrderBook(MARKET, store);
  const ids: OrderId[] = [];
  let id = 1;
  const CHUNK = 400;
  let pending: { creations: OrderRecord[]; ops: BookOperation[] } = { creations: [], ops: [] };
  const flush = (): void => {
    if (pending.creations.length === 0) return;
    const s = store.stage(pending.creations, []);
    if (!s.ok) throw new Error(`seed store: ${s.code}`);
    const b = book.stage(pending.ops, s.staged);
    if (!b.ok) throw new Error(`seed book: ${b.code}`);
    store.commit(s.staged);
    book.commit(b.staged);
    pending = { creations: [], ops: [] };
  };
  for (let l = 0; l < levels; l++) {
    // Prices are spread, not contiguous, so a new level lands mid-array.
    const p = price(10_000 + l * 7);
    for (let k = 0; k < perLevel; k++, id++) {
      pending.creations.push(rec(id, p));
      pending.ops.push({ kind: "insert", orderId: id, side: "buy", price: p, openQty: QTY });
      ids.push(id);
      if (pending.creations.length >= CHUNK) flush();
    }
  }
  flush();
  // A level holding exactly one order, so cancelling it empties the level.
  const lonelyPrice = price(10_000 + levels * 7 + 3);
  const s = store.stage([rec(id, lonelyPrice)], []);
  if (!s.ok) throw new Error("lonely store");
  const b = book.stage([{ kind: "insert", orderId: id, side: "buy", price: lonelyPrice, openQty: QTY }], s.staged);
  if (!b.ok) throw new Error("lonely book");
  store.commit(s.staged); book.commit(b.staged);
  ids.push(id);
  return { store, book, ids, nextId: id + 1, lonelyPrice };
}

/** Stage-only: builds a committed store batch, then times the book staging. */
function stagePair(store: OrderStore, creations: readonly OrderRecord[]): StoreAccepted {
  const s = store.stage(creations, []);
  if (!s.ok) throw new Error(`store stage: ${s.code}`);
  return s;
}

export function orderBookBenchmarks(): BenchmarkResult[] {
  const results: BenchmarkResult[] = [];

  // ── 1. Insertion: existing level vs new level, across level counts ──
  for (const levels of [10, 100, 1_000, 10_000]) {
    const h = restingBook(levels, 10);
    const existingPrice = price(10_000);
    let id = h.nextId;

    results.push(runBenchmark({
      name: `stage insert into EXISTING level, P=${levels.toLocaleString()}`,
      group: "OrderBook insertion",
      config: { levels, perLevel: 10, resting: h.ids.length },
      innerIterations: 4_000,
      setup: () => {
        const n = id++;
        return { ops: [{ kind: "insert", orderId: n, side: "buy", price: existingPrice, openQty: QTY }] as BookOperation[], batch: stagePair(h.store, [rec(n, existingPrice)]) };
      },
      operation: ({ ops, batch }) => h.book.stage(ops, batch.staged),
      note: "Validation only; never committed, so P stays fixed.",
    }));

    let newId = id + 1_000_000;
    results.push(runBenchmark({
      name: `stage insert creating a NEW level, P=${levels.toLocaleString()}`,
      group: "OrderBook insertion",
      config: { levels, perLevel: 10, resting: h.ids.length },
      innerIterations: 4_000,
      setup: () => {
        const n = newId++;
        const p = price(10_000 + Math.floor((newId % levels)) * 7 + 3);
        return { ops: [{ kind: "insert", orderId: n, side: "buy", price: p, openQty: QTY }] as BookOperation[], batch: stagePair(h.store, [rec(n, p)]) };
      },
      operation: ({ ops, batch }) => h.book.stage(ops, batch.staged),
      note: "Staging cost only. The sorted-array splice is paid at COMMIT, not here.",
    }));
  }

  // ── 2. Commit cost: where the splice actually lives ──
  for (const levels of [100, 10_000]) {
    const h = restingBook(levels, 10);
    let id = h.nextId;
    results.push(runBenchmark({
      name: `commit insert into EXISTING level, P=${levels.toLocaleString()}`,
      group: "OrderBook commit",
      mode: "latency",
      config: { levels, resting: h.ids.length },
      innerIterations: 500,
      setup: () => {
        const n = id++;
        const p = price(10_000);
        const batch = stagePair(h.store, [rec(n, p)]);
        const b = h.book.stage([{ kind: "insert", orderId: n, side: "buy", price: p, openQty: QTY }], batch.staged);
        if (!b.ok) throw new Error(b.code);
        h.store.commit(batch.staged);
        return b.staged;
      },
      operation: (staged) => { h.book.commit(staged); return staged; },
      note: "Map lookup then list append. Expected flat in P.",
    }));
  }

  // ── 2b. Commit where the sorted-array splice is actually paid ──
  //
  // Each sample commits, so P grows as the benchmark runs. The sample count is
  // bounded to keep the drift small, and the drift is reported: a number
  // measured while the thing being measured changes must say so.
  for (const levels of [100, 10_000]) {
    const h = restingBook(levels, 10);
    let id = h.nextId;
    let committed = 0;
    const SAMPLES = 400;
    results.push(runBenchmark({
      name: `commit insert creating a NEW level, P=${levels.toLocaleString()}`,
      group: "OrderBook commit",
      mode: "latency",
      config: { levelsAtStart: levels, levelsAtEnd: levels + SAMPLES, driftPercent: +((SAMPLES / levels) * 100).toFixed(1) },
      innerIterations: SAMPLES,
      setup: () => {
        const n = id++;
        // A price no level holds yet, placed mid-array so the splice is real.
        const p = price(10_000 + levels * 7 + 100 + committed * 3);
        committed++;
        const batch = stagePair(h.store, [rec(n, p)]);
        const b = h.book.stage([{ kind: "insert", orderId: n, side: "buy", price: p, openQty: QTY }], batch.staged);
        if (!b.ok) throw new Error(b.code);
        h.store.commit(batch.staged);
        return b.staged;
      },
      operation: (staged) => { h.book.commit(staged); return staged; },
      note: `Binary search plus an array splice. P grows by ${SAMPLES} over the run.`,
    }));
  }

  // ── 3. Cancellation: level surviving vs level removed ──
  {
    const h = restingBook(1_000, 10);
    const rnd = makeRandom(0x5EED_6);
    results.push(runBenchmark({
      name: "stage remove, level SURVIVES",
      group: "OrderBook cancellation",
      config: { levels: 1_000, perLevel: 10 },
      innerIterations: 4_000,
      setup: () => {
        const target = h.ids[Math.floor(rnd() * (h.ids.length - 1))] as number;
        const r = h.store.view(target);
        if (r === undefined) throw new Error("missing");
        const s = h.store.stage([], [{ orderId: target, executedQty: r.executedQty, openQty: 0n, cancelledQty: r.openQty, status: "CANCELLED" }]);
        if (!s.ok) throw new Error(s.code);
        return { ops: [{ kind: "remove", orderId: target }] as BookOperation[], batch: s };
      },
      operation: ({ ops, batch }) => h.book.stage(ops, batch.staged),
      note: "Nine siblings remain, so the price level is not removed.",
    }));
  }

  // ── 3b. Cancellation that EMPTIES its level, so the array splices ──
  {
    const SAMPLES = 400;
    // One order per level, so every cancellation removes a level.
    const h = restingBook(2_000, 1);
    let i = 0;
    results.push(runBenchmark({
      name: "commit remove, level is REMOVED",
      group: "OrderBook cancellation",
      mode: "latency",
      config: { levelsAtStart: 2_000, levelsAtEnd: 2_000 - SAMPLES, perLevel: 1 },
      innerIterations: SAMPLES,
      setup: () => {
        const target = h.ids[i++] as number;
        const r = h.store.view(target);
        if (r === undefined) throw new Error("missing");
        const s2 = h.store.stage([], [{ orderId: target, executedQty: r.executedQty, openQty: 0n, cancelledQty: r.openQty, status: "CANCELLED" }]);
        if (!s2.ok) throw new Error(s2.code);
        const b = h.book.stage([{ kind: "remove", orderId: target }], s2.staged);
        if (!b.ok) throw new Error(b.code);
        h.store.commit(s2.staged);
        return b.staged;
      },
      operation: (staged) => { h.book.commit(staged); return staged; },
      note: `Unlink, then splice the price out of the sorted array. P falls by ${SAMPLES} over the run.`,
    }));
  }

  // ── 3c. Orders per level, at a fixed level count ──
  for (const perLevel of [1, 10, 100]) {
    const h = restingBook(200, perLevel);
    const existing = price(10_000);
    let id = h.nextId;
    results.push(runBenchmark({
      name: `stage insert, ${perLevel} order(s) already on the level`,
      group: "OrderBook level depth",
      config: { levels: 200, perLevel, resting: h.ids.length },
      innerIterations: 4_000,
      setup: () => {
        const n = id++;
        return { ops: [{ kind: "insert", orderId: n, side: "buy", price: existing, openQty: QTY }] as BookOperation[], batch: stagePair(h.store, [rec(n, existing)]) };
      },
      operation: ({ ops, batch }) => h.book.stage(ops, batch.staged),
      note: "Appending to a FIFO tail must not care how long the queue is.",
    }));
  }

  // ── 4. Lazy traversal of the first K levels ──
  {
    const h = restingBook(10_000, 5);
    for (const k of [1, 10, 100]) {
      results.push(runBenchmark({
        name: `walk first ${k} order(s) of 50,000`,
        group: "OrderBook traversal",
        config: { levels: 10_000, perLevel: 5, take: k },
        innerIterations: k >= 100 ? 500 : 2_000,
        setup: () => k,
        operation: (take) => {
          let seen = 0n;
          let n = 0;
          // Exactly what the planner does: consume best-first until the
          // incoming quantity is exhausted, then stop.
          for (const entry of h.book.walk("buy")) {
            seen += entry.price;
            if (++n >= take) break;
          }
          return seen;
        },
        note: "Must be proportional to K, not to the 50,000 orders present.",
      }));
    }
    results.push(runBenchmark({
      name: "snapshot(buy), 10,000 levels",
      group: "OrderBook traversal",
      mode: "latency",
      config: { levels: 10_000, perLevel: 5 },
      innerIterations: 60,
      setup: () => 0,
      operation: () => h.book.snapshot("buy").length,
      note: "Copies every level. Contrast with walk: this is why walk exists.",
    }));
  }

  // ── 5. Batch validation: corrected vs frozen baseline, identical batches ──
  for (const k of [1, 10, 100, 500, 1_000, 2_000, 4_000]) {
    const store = new OrderStore(MARKET);
    const current = new OrderBook(MARKET, store);
    const baseline = new BaselineOrderBook(MARKET, store);
    let seq = 1;
    const build = (): { ops: BookOperation[]; creations: OrderRecord[] } => {
      const ops: BookOperation[] = [];
      const creations: OrderRecord[] = [];
      for (let i = 0; i < k; i++, seq++) {
        const p = price(10_000 + (i % 50) * 7);
        creations.push(rec(seq, p));
        ops.push({ kind: "insert", orderId: seq, side: "buy", price: p, openQty: QTY });
      }
      return { ops, creations };
    };
    const mode = k >= 100 ? "latency" : "throughput";
    const iters = k >= 1_000 ? 60 : k >= 100 ? 300 : 2_000;

    results.push(runBenchmark({
      name: `validate batch of ${k.toLocaleString()} - CORRECTED (Map)`,
      group: "OrderBook batch validation",
      mode, config: { K: k, variant: "corrected" }, innerIterations: iters,
      setup: () => { const { ops, creations } = build(); return { ops, batch: stagePair(store, creations) }; },
      operation: ({ ops, batch }) => current.stage(ops, batch.staged),
    }));

    results.push(runBenchmark({
      name: `validate batch of ${k.toLocaleString()} - BASELINE (find)`,
      group: "OrderBook batch validation",
      mode, config: { K: k, variant: "baseline c59692c" }, innerIterations: iters,
      setup: () => { const { ops, creations } = build(); return { ops, batch: stagePair(store, creations) }; },
      operation: ({ ops, batch }) => baseline.stage(ops, batch.recordsAfter),
      note: "Frozen pre-fix implementation. Same ops, same projected records.",
    }));
  }

  return results;
}
