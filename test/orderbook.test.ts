import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket } from "../src/domain/units.js";
import type { Market, Side } from "../src/domain/units.js";
import { OrderStore } from "../src/state/OrderStore.js";
import type { OrderId, OrderRecord, OrderStateAfter, StagedOrders } from "../src/state/OrderStore.js";
import {
  OrderBook, StagedBook, StaleStagedBookError, OrderBookError,
} from "../src/state/OrderBook.js";
import type { BookOperation, BookRejectionCode } from "../src/state/OrderBook.js";

const MARKET: Market = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});
const LOT = MARKET.lotSize;

// ═══ An INDEPENDENT reference book ══════════════════════════════
//
// Arrays and sorting only. It shares no linked list, no index, no cached
// totals and no level map with the production implementation - so a bug would
// have to occur identically in two unrelated designs to escape the
// differential comparison.

interface RefOrder { orderId: OrderId; side: Side; price: bigint; openQty: bigint }

class ReferenceBook {
  private orders: RefOrder[] = [];

  insert(o: RefOrder): void { this.orders.push({ ...o }); }
  reduce(orderId: OrderId, openQty: bigint): void {
    const o = this.orders.find((x) => x.orderId === orderId);
    if (o !== undefined) o.openQty = openQty;
  }
  remove(orderId: OrderId): void { this.orders = this.orders.filter((x) => x.orderId !== orderId); }
  has(orderId: OrderId): boolean { return this.orders.some((x) => x.orderId === orderId); }

  private sideSorted(side: Side): RefOrder[] {
    return this.orders
      .filter((o) => o.side === side)
      .slice()
      .sort((a, b) => (a.price === b.price ? a.orderId - b.orderId
        : side === "buy" ? (b.price > a.price ? 1 : -1) : (a.price > b.price ? 1 : -1)));
  }

  bestPrice(side: Side): bigint | null { return this.sideSorted(side)[0]?.price ?? null; }

  levels(side: Side): { price: bigint; orderIds: OrderId[]; totalOpen: bigint }[] {
    const out: { price: bigint; orderIds: OrderId[]; totalOpen: bigint }[] = [];
    for (const o of this.sideSorted(side)) {
      const last = out[out.length - 1];
      if (last !== undefined && last.price === o.price) { last.orderIds.push(o.orderId); last.totalOpen += o.openQty; }
      else out.push({ price: o.price, orderIds: [o.orderId], totalOpen: o.openQty });
    }
    return out;
  }

  activeIds(): OrderId[] { return this.orders.map((o) => o.orderId).sort((a, b) => a - b); }
  openQtyOf(orderId: OrderId): bigint | null {
    return this.orders.find((x) => x.orderId === orderId)?.openQty ?? null;
  }
}

// ═══ Harness ════════════════════════════════════════════════════

interface Harness { store: OrderStore; book: OrderBook; ref: ReferenceBook }

function harness(): Harness {
  const store = new OrderStore(MARKET);
  return { store, book: new OrderBook(MARKET, store), ref: new ReferenceBook() };
}

function record(orderId: number, over: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId, userId: 1, side: "buy", price: 50_000_000_000n,
    originalQty: 10n * LOT, executedQty: 0n, openQty: 10n * LOT, cancelledQty: 0n,
    status: "OPEN", ...over,
  };
}

/**
 * The engine's intended order: stage every component first, THEN commit.
 * The book must be staged while OrderStore still holds the previous values.
 */
function apply(h: Harness, creations: OrderRecord[], updates: OrderStateAfter[], ops: BookOperation[]): void {
  const s = h.store.stage(creations, updates);
  assert.equal(s.ok, true, s.ok ? "" : `store rejected: ${s.code} ${s.message}`);
  if (!s.ok) return;
  const b = h.book.stage(ops, s.staged);
  assert.equal(b.ok, true, b.ok ? "" : `book rejected: ${b.code} ${b.message}`);
  if (!b.ok) return;
  h.store.commit(s.staged);
  h.book.commit(b.staged);
}

function place(h: Harness, orderId: number, side: Side, price: bigint, qty: bigint, userId = 1): void {
  apply(h, [record(orderId, { userId, side, price, originalQty: qty, openQty: qty })], [],
    [{ kind: "insert", orderId, side, price, openQty: qty }]);
  h.ref.insert({ orderId, side, price, openQty: qty });
}

function fill(h: Harness, orderId: number, amount: bigint): void {
  const cur = h.store.view(orderId);
  assert.ok(cur !== undefined);
  const exec = cur.executedQty + amount, open = cur.openQty - amount;
  const upd: OrderStateAfter = { orderId, executedQty: exec, openQty: open, cancelledQty: cur.cancelledQty,
                                 status: open === 0n ? "FILLED" : "PARTIALLY_FILLED" };
  const op: BookOperation = open === 0n ? { kind: "remove", orderId } : { kind: "reduce", orderId, openQtyAfter: open };
  apply(h, [], [upd], [op]);
  if (open === 0n) h.ref.remove(orderId); else h.ref.reduce(orderId, open);
}

function cancel(h: Harness, orderId: number): void {
  const cur = h.store.view(orderId);
  assert.ok(cur !== undefined);
  apply(h, [], [{ orderId, executedQty: cur.executedQty, openQty: 0n,
                  cancelledQty: cur.cancelledQty + cur.openQty, status: "CANCELLED" }],
    [{ kind: "remove", orderId }]);
  h.ref.remove(orderId);
}

/**
 * A genuine OrderStore token carrying exactly `records`.
 *
 * The book now reads its projected records from the token rather than from a
 * second argument (review 10), so synthetic records are no longer possible -
 * which is the whole point of that change. These tests therefore stage the
 * records they want FOR REAL and use the resulting token.
 *
 * One branch became unreachable as a result: a token whose projected set is
 * empty cannot exist, because OrderStore rejects an empty batch. Tests that
 * previously forged one now pair a valid operation with a deliberately bad
 * one, which reaches the same validation branch through a real token.
 */
let throwawayId = 900_000;
function tokenFor(h: Harness, records: readonly OrderRecord[], updates: readonly OrderStateAfter[] = []): StagedOrders {
  const real = h.store.stage(records, updates);
  assert.equal(real.ok, true, "the harness must be able to stage these records for real");
  if (!real.ok) throw new Error("could not mint a batch token");
  return real.staged;
}
/** A real token plus the insert op its throwaway record requires. */
function spareToken(h: Harness): { token: StagedOrders; op: BookOperation; id: number } {
  const id = throwawayId++;
  return {
    token: tokenFor(h, [record(id, { price: P1 })]),
    op: { kind: "insert", orderId: id, side: "buy", price: P1, openQty: 10n * LOT },
    id,
  };
}

function rejectsBook(h: Harness, creations: OrderRecord[], updates: OrderStateAfter[],
                     ops: BookOperation[], code: BookRejectionCode, label: string): void {
  const before = h.book.fingerprint();
  const s = h.store.stage(creations, updates);
  assert.equal(s.ok, true, s.ok ? "" : `store rejected first: ${s.code}`);
  if (!s.ok) return;
  const b = h.book.stage(ops, s.staged);
  assert.equal(b.ok, false, `${label}: expected book rejection`);
  if (!b.ok) assert.equal(b.code, code, `${label}: expected ${code}, got ${b.code} - ${b.message}`);
  assert.equal(h.book.fingerprint(), before, `${label}: staging mutated the book`);
}

function assertSound(h: Harness): void {
  const sf = h.store.checkInvariants();
  assert.deepEqual(sf, [], `store invariants: ${sf.join("; ")}`);
  const bf = h.book.checkInvariants();
  assert.deepEqual(bf, [], `book invariants: ${bf.join("; ")}`);
}

function assertMatchesReference(h: Harness): void {
  assert.equal(h.book.bestBid(), h.ref.bestPrice("buy"), "best bid");
  assert.equal(h.book.bestAsk(), h.ref.bestPrice("sell"), "best ask");
  for (const side of ["buy", "sell"] as const) {
    const actual = h.book.snapshot(side).map((l) => ({ price: l.price, orderIds: [...l.orderIds], totalOpen: l.totalOpen }));
    assert.deepEqual(actual, h.ref.levels(side), `${side} levels`);
  }
  assert.deepEqual([...h.book.restingOrderIds()], h.ref.activeIds(), "active membership");
  for (const id of h.ref.activeIds()) {
    assert.equal(h.store.openQtyOf(id), h.ref.openQtyOf(id), `open quantity of order ${id}`);
  }
}

const P1 = 50_000_000_000n, P2 = 50_010_000_000n, P3 = 49_990_000_000n;

// ═══ Deterministic tests ════════════════════════════════════════

describe("empty book", () => {
  test("1. reports no best prices and no levels", () => {
    const h = harness();
    assert.equal(h.book.bestBid(), null);
    assert.equal(h.book.bestAsk(), null);
    assert.equal(h.book.size, 0);
    assert.deepEqual(h.book.snapshot("buy"), []);
    assert.deepEqual([...h.book.walk("buy")], []);
    assertSound(h);
  });
});

describe("price ordering", () => {
  test("2. the best bid is the highest and the best ask the lowest", () => {
    const h = harness();
    place(h, 1, "buy", P3, 10n * LOT);
    place(h, 2, "buy", P2, 10n * LOT);
    place(h, 3, "buy", P1, 10n * LOT);
    place(h, 4, "sell", P2, 10n * LOT);
    place(h, 5, "sell", P3, 10n * LOT);
    place(h, 6, "sell", P1, 10n * LOT);
    assert.equal(h.book.bestBid(), P2);
    assert.equal(h.book.bestAsk(), P3);
    assert.deepEqual([...h.book.pricesOf("buy")], [P2, P1, P3]);
    assert.deepEqual([...h.book.pricesOf("sell")], [P3, P1, P2]);
    assertSound(h); assertMatchesReference(h);
  });
});

describe("FIFO", () => {
  test("3. equal prices are ordered by ascending order id", () => {
    const h = harness();
    place(h, 7, "buy", P1, 1n * LOT);
    place(h, 8, "buy", P1, 2n * LOT);
    place(h, 9, "buy", P1, 3n * LOT);
    assert.deepEqual([...(h.book.snapshot("buy")[0]?.orderIds ?? [])], [7, 8, 9]);
    assert.equal(h.book.levelTotalOpen("buy", P1), 6n * LOT);
    assertSound(h); assertMatchesReference(h);
  });

  test("4. a partial fill keeps the order's position", () => {
    const h = harness();
    place(h, 7, "buy", P1, 5n * LOT);
    place(h, 8, "buy", P1, 5n * LOT);
    place(h, 9, "buy", P1, 5n * LOT);
    fill(h, 7, 2n * LOT);
    assert.deepEqual([...(h.book.snapshot("buy")[0]?.orderIds ?? [])], [7, 8, 9], "order 7 stays at the head");
    assert.equal(h.book.levelTotalOpen("buy", P1), 13n * LOT);
    assertSound(h); assertMatchesReference(h);
  });

  test("5. appending an older id behind a newer one is refused, not silently reordered", () => {
    const h = harness();
    place(h, 20, "buy", P1, 1n * LOT);
    rejectsBook(h, [record(10, { price: P1, originalQty: LOT, openQty: LOT })], [],
      [{ kind: "insert", orderId: 10, side: "buy", price: P1, openQty: LOT }],
      "FIFO_VIOLATION", "older id after newer");
    assert.deepEqual([...(h.book.snapshot("buy")[0]?.orderIds ?? [])], [20], "the book is untouched");
  });

  test("6. cancellation does not disturb the priority of the rest", () => {
    const h = harness();
    for (const id of [1, 2, 3, 4]) place(h, id, "buy", P1, 2n * LOT);
    cancel(h, 2);
    assert.deepEqual([...(h.book.snapshot("buy")[0]?.orderIds ?? [])], [1, 3, 4]);
    assertSound(h); assertMatchesReference(h);
  });
});

describe("removal positions", () => {
  for (const [label, victim, expected] of [
    ["head", 1, [2, 3]], ["middle", 2, [1, 3]], ["tail", 3, [1, 2]],
  ] as ReadonlyArray<readonly [string, number, number[]]>) {
    test(`7. removing the ${label} node keeps the rest linked`, () => {
      const h = harness();
      for (const id of [1, 2, 3]) place(h, id, "buy", P1, 2n * LOT);
      cancel(h, victim);
      assert.deepEqual([...(h.book.snapshot("buy")[0]?.orderIds ?? [])], expected);
      assert.equal(h.book.levelTotalOpen("buy", P1), 4n * LOT);
      assertSound(h); assertMatchesReference(h);
    });
  }

  test("8. removing the only node deletes the level from map and array", () => {
    const h = harness();
    place(h, 1, "buy", P1, 2n * LOT);
    cancel(h, 1);
    assert.equal(h.book.levelTotalOpen("buy", P1), null);
    assert.deepEqual([...h.book.pricesOf("buy")], []);
    assert.equal(h.book.bestBid(), null);
    assertSound(h); assertMatchesReference(h);
  });

  test("9. a price level can be recreated after being emptied", () => {
    const h = harness();
    place(h, 1, "buy", P1, 2n * LOT);
    cancel(h, 1);
    place(h, 2, "buy", P1, 3n * LOT);
    assert.equal(h.book.levelTotalOpen("buy", P1), 3n * LOT);
    assert.deepEqual([...h.book.pricesOf("buy")], [P1]);
    assertSound(h); assertMatchesReference(h);
  });

  test("10. several levels can be removed in one batch", () => {
    const h = harness();
    place(h, 1, "sell", P1, 2n * LOT);
    place(h, 2, "sell", P2, 2n * LOT);
    place(h, 3, "sell", P3, 2n * LOT);
    const updates: OrderStateAfter[] = [1, 2, 3].map((id) => ({
      orderId: id, executedQty: 2n * LOT, openQty: 0n, cancelledQty: 0n, status: "FILLED" as const,
    }));
    apply(h, [], updates, [1, 2, 3].map((id) => ({ kind: "remove" as const, orderId: id })));
    for (const id of [1, 2, 3]) h.ref.remove(id);
    assert.deepEqual([...h.book.pricesOf("sell")], []);
    assert.equal(h.book.size, 0);
    assertSound(h); assertMatchesReference(h);
  });
});

describe("cached quantities", () => {
  test("11. a reduction lowers the cached total by exactly the fill", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    place(h, 2, "buy", P1, 10n * LOT);
    assert.equal(h.book.levelTotalOpen("buy", P1), 20n * LOT);
    fill(h, 1, 3n * LOT);
    assert.equal(h.book.levelTotalOpen("buy", P1), 17n * LOT);
    fill(h, 1, 2n * LOT);
    assert.equal(h.book.levelTotalOpen("buy", P1), 15n * LOT);
    assertSound(h); assertMatchesReference(h);
  });

  test("12. a full fill subtracts the remaining quantity exactly once", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    place(h, 2, "buy", P1, 10n * LOT);
    fill(h, 1, 4n * LOT);                       // 6 lots left on order 1
    assert.equal(h.book.levelTotalOpen("buy", P1), 16n * LOT);
    fill(h, 1, 6n * LOT);                       // fills it
    assert.equal(h.book.levelTotalOpen("buy", P1), 10n * LOT, "no double subtraction");
    assertSound(h); assertMatchesReference(h);
  });

  test("13. cancelling a partially filled order subtracts only what remained", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    place(h, 2, "buy", P1, 10n * LOT);
    fill(h, 1, 7n * LOT);
    assert.equal(h.book.levelTotalOpen("buy", P1), 13n * LOT);
    cancel(h, 1);
    assert.equal(h.book.levelTotalOpen("buy", P1), 10n * LOT);
    assertSound(h); assertMatchesReference(h);
  });
});

describe("validation against projected records", () => {
  test("14. a new order is validated before OrderStore commits", () => {
    const h = harness();
    const s = h.store.stage([record(1, { price: P1 })], []);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    assert.equal(h.store.has(1), false, "the order is not in the store yet");
    const b = h.book.stage([{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 10n * LOT }], s.staged);
    assert.equal(b.ok, true, "the book validates against the projected record");
    h.store.commit(s.staged);
    h.book.commit(b.ok ? b.staged : new StagedBook());
    assertSound(h);
  });

  test("15. an immediately filled incoming order never enters the book", () => {
    const h = harness();
    apply(h, [record(1, { executedQty: 10n * LOT, openQty: 0n, status: "FILLED" })], [], []);
    assert.equal(h.book.size, 0);
    assert.equal(h.store.has(1), true, "but it is recorded");
    assertSound(h);
  });

  test("16. supplying a book operation for a fully filled arrival is refused", () => {
    const h = harness();
    // The terminal check runs before the quantity check, which is the right
    // order: a FILLED order has no business in the book whatever quantity the
    // operation claims.
    rejectsBook(h, [record(1, { executedQty: 10n * LOT, openQty: 0n, status: "FILLED" })], [],
      [{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 10n * LOT }],
      "TERMINAL_ORDER", "insert for a filled arrival");
  });

  test("17. omitting a required insert is refused", () => {
    const h = harness();
    rejectsBook(h, [record(1)], [], [], "MISSING_BOOK_OPERATION", "omitted insert");
  });

  test("18. omitting a required remove is refused", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    rejectsBook(h, [], [{ orderId: 1, executedQty: 10n * LOT, openQty: 0n, cancelledQty: 0n, status: "FILLED" }], [],
      "MISSING_BOOK_OPERATION", "omitted remove");
  });

  test("19. supplying a reduce where a remove is required is refused", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    rejectsBook(h, [], [{ orderId: 1, executedQty: 10n * LOT, openQty: 0n, cancelledQty: 0n, status: "FILLED" }],
      [{ kind: "reduce", orderId: 1, openQtyAfter: 0n }], "TERMINAL_ORDER", "reduce a filled order");
    // A reduce to zero via a real OrderStore update. Note which rule fires:
    // any projected record with openQty 0 is terminal, so TERMINAL_ORDER is
    // reached before the quantity rule. The quantity rule for a reduce-to-zero
    // on a still-LIVE record is therefore unreachable from outside - a live
    // record by definition has openQty > 0. See test 25.
    place(h, 2, "buy", P1, 10n * LOT);
    const b = h.book.stage(
      [{ kind: "reduce", orderId: 2, openQtyAfter: 0n }],
      tokenFor(h, [], [{ orderId: 2, executedQty: 10n * LOT, openQty: 0n, cancelledQty: 0n, status: "FILLED" }]),
    );
    assert.equal(b.ok, false);
    if (!b.ok) assert.equal(b.code, "TERMINAL_ORDER");
  });

  test("20. an operation with no projected record is refused", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    place(h, 2, "buy", P1, 10n * LOT);
    rejectsBook(h, [], [{ orderId: 1, executedQty: 2n * LOT, openQty: 8n * LOT, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      [{ kind: "reduce", orderId: 1, openQtyAfter: 8n * LOT }, { kind: "remove", orderId: 2 }],
      "NO_PROJECTED_RECORD", "invented operation");
  });

  test("21. a side or price mismatch is refused", () => {
    const h = harness();
    rejectsBook(h, [record(1, { side: "buy", price: P1 })], [],
      [{ kind: "insert", orderId: 1, side: "sell", price: P1, openQty: 10n * LOT }], "SIDE_MISMATCH", "wrong side");
    rejectsBook(h, [record(1, { side: "buy", price: P1 })], [],
      [{ kind: "insert", orderId: 1, side: "buy", price: P2, openQty: 10n * LOT }], "PRICE_MISMATCH", "wrong price");
  });

  test("22. a quantity mismatch is refused", () => {
    const h = harness();
    rejectsBook(h, [record(1, { price: P1 })], [],
      [{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 9n * LOT }], "QUANTITY_MISMATCH", "wrong quantity");
  });

  test("23. inserting an order that is already resting is refused", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    rejectsBook(h, [], [{ orderId: 1, executedQty: 2n * LOT, openQty: 8n * LOT, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      [{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 8n * LOT }], "ALREADY_RESTING", "duplicate insert");
  });

  test("24. removing or reducing an order that is not resting is refused", () => {
    const h = harness();
    apply(h, [record(1, { executedQty: 10n * LOT, openQty: 0n, status: "FILLED" })], [], []);

    // No projected record at all.
    const spare = spareToken(h);
    const a = h.book.stage([spare.op, { kind: "remove", orderId: 1 }], spare.token);
    assert.equal(a.ok, false);
    if (!a.ok) assert.equal(a.code, "NO_PROJECTED_RECORD");

    // A projected record exists, but the order was never in the book: a fresh
    // order created already FILLED, exactly as an immediately-filled incoming
    // order is recorded.
    const b = h.book.stage([{ kind: "remove", orderId: 2 }], tokenFor(h, [{ ...record(2, { price: P1 }), executedQty: 10n * LOT, openQty: 0n, status: "FILLED" }]));
    assert.equal(b.ok, false);
    if (!b.ok) assert.equal(b.code, "NOT_RESTING");

    const c = h.book.stage([{ kind: "reduce", orderId: 999, openQtyAfter: LOT }], tokenFor(h, [{ ...record(999, { price: P1 }), openQty: LOT, originalQty: LOT }]));
    assert.equal(c.ok, false);
    if (!c.ok) assert.equal(c.code, "NOT_RESTING");
  });

  test("25. QUANTITY_DID_NOT_DECREASE is now UNREACHABLE, and here is the proof", () => {
    // Before review 10 the book took projected records as a second argument,
    // so a test could hand it a record the store would never have produced.
    // Now the records come from the token, and reaching this branch would
    // require a committed batch whose projected record leaves openQty exactly
    // as it is. Every route to that is closed:
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);

    //   (a) an update that changes nothing - OrderStore refuses it.
    const noop = h.store.stage([], [{ orderId: 1, executedQty: 0n, openQty: 10n * LOT, cancelledQty: 0n, status: "OPEN" }]);
    assert.equal(noop.ok, false);
    if (!noop.ok) assert.equal(noop.code, "NO_CHANGE");

    //   (b) an update that keeps openQty while moving the other quantities -
    //       it breaks original = executed + cancelled + open.
    const identity = h.store.stage([], [{ orderId: 1, executedQty: 2n * LOT, openQty: 10n * LOT, cancelledQty: 0n, status: "PARTIALLY_FILLED" }]);
    assert.equal(identity.ok, false);
    if (!identity.ok) assert.equal(identity.code, "QUANTITY_IDENTITY_VIOLATED");

    //   (c) re-creating the order to supply a fresh record - it already exists.
    const dup = h.store.stage([record(1, { price: P1 })], []);
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.code, "DUPLICATE_ORDER_ID");

    // So the branch survives as defence in depth, not as reachable behaviour.
    // That is a real consequence of binding records to the token: it removed a
    // test seam along with the defect, and this test records the trade rather
    // than quietly dropping the coverage.
  });

  test("26. duplicate operations for one order are refused", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    rejectsBook(h, [], [{ orderId: 1, executedQty: 2n * LOT, openQty: 8n * LOT, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      [{ kind: "reduce", orderId: 1, openQtyAfter: 8n * LOT }, { kind: "reduce", orderId: 1, openQtyAfter: 8n * LOT }],
      "DUPLICATE_OPERATION", "duplicate op");
  });

  test("27. rejection leaves the book completely unchanged", () => {
    const h = harness();
    place(h, 1, "buy", P1, 10n * LOT);
    place(h, 2, "buy", P1, 10n * LOT);
    const before = h.book.fingerprint();
    const s = h.store.stage([record(3, { price: P1 })], []);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    const b = h.book.stage([
      { kind: "insert", orderId: 3, side: "buy", price: P1, openQty: 10n * LOT },
      { kind: "remove", orderId: 99 },
    ], s.staged);
    assert.equal(b.ok, false);
    assert.equal(h.book.fingerprint(), before, "the valid insert must not apply either");
  });
});

describe("tokens", () => {
  test("28. a token survives the OrderStore commit that happens in between", () => {
    const h = harness();
    const s = h.store.stage([record(1, { price: P1 })], []);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    const b = h.book.stage([{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 10n * LOT }], s.staged);
    assert.equal(b.ok, true);
    if (!b.ok) return;
    h.store.commit(s.staged);            // the book's token must NOT be invalidated by this
    h.book.commit(b.staged);
    assert.equal(h.book.size, 1);
    assertSound(h);
  });

  test("29. reused, stale, forged and foreign tokens are refused", () => {
    const h = harness(), other = harness();
    place(h, 1, "buy", P1, 10n * LOT);

    const s1 = h.store.stage([], [{ orderId: 1, executedQty: LOT, openQty: 9n * LOT, cancelledQty: 0n, status: "PARTIALLY_FILLED" }]);
    assert.equal(s1.ok, true);
    if (!s1.ok) return;
    const b1 = h.book.stage([{ kind: "reduce", orderId: 1, openQtyAfter: 9n * LOT }], s1.staged);
    const b2 = h.book.stage([{ kind: "reduce", orderId: 1, openQtyAfter: 9n * LOT }], s1.staged);
    assert.equal(b1.ok && b2.ok, true);
    if (!b1.ok || !b2.ok) return;

    h.store.commit(s1.staged);
    h.book.commit(b1.staged);
    assert.throws(() => h.book.commit(b1.staged), StaleStagedBookError);     // reused
    assert.throws(() => h.book.commit(b2.staged), StaleStagedBookError);     // stale
    assert.throws(() => h.book.commit(new StagedBook()), StaleStagedBookError); // forged
    assert.throws(() => other.book.commit(b1.staged), StaleStagedBookError);    // foreign
  });

  test("invalid constructor limits are refused, and the bound is enforced", () => {
    const store = new OrderStore(MARKET);
    for (const bad of [{ maxRevision: 0 }, { maxRevision: 1.5 }, null, "x"]) {
      assert.throws(() => new OrderBook(MARKET, store, bad as never), OrderBookError);
    }
    const h = { store, book: new OrderBook(MARKET, store, { maxRevision: 1 }), ref: new ReferenceBook() };
    place(h, 1, "buy", P1, 10n * LOT);
    const s = h.store.stage([record(2, { price: P1 })], []);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    const b = h.book.stage([{ kind: "insert", orderId: 2, side: "buy", price: P1, openQty: 10n * LOT }], s.staged);
    assert.equal(b.ok, false);
    if (!b.ok) assert.equal(b.code, "REVISION_EXHAUSTED");
  });
});

describe("traversal and inspection", () => {
  test("30. walk yields price-then-FIFO order lazily, one id at a time", () => {
    const h = harness();
    place(h, 1, "sell", P2, LOT);
    place(h, 2, "sell", P3, LOT);
    place(h, 3, "sell", P3, LOT);
    place(h, 4, "sell", P1, LOT);
    const seen = [...h.book.walk("sell")];
    assert.deepEqual(seen.map((x) => x.orderId), [2, 3, 4, 1], "lowest ask first, then FIFO");
    assert.deepEqual(seen.map((x) => x.price), [P3, P3, P1, P2]);
    for (const y of seen) assert.equal(Object.isFrozen(y), true);
  });

  test("31. walk is lazy - taking one yield does not visit the rest", () => {
    const h = harness();
    for (let i = 1; i <= 50; i++) place(h, i, "buy", P1, LOT);
    const it = h.book.walk("buy");
    const first = it.next();
    assert.equal(first.done, false);
    assert.equal(first.value?.orderId, 1);
    it.return?.(undefined);   // abandon without consuming the other 49
  });

  test("32. inspection results are immutable copies", () => {
    const h = harness();
    place(h, 1, "buy", P1, LOT);
    const snap = h.book.snapshot("buy");
    assert.throws(() => (snap as unknown[]).push({}), TypeError);
    assert.throws(() => (snap[0]?.orderIds as number[]).push(99), TypeError);
    assert.throws(() => (h.book.pricesOf("buy") as bigint[]).push(1n), TypeError);
    assert.throws(() => (h.book.restingOrderIds() as number[]).push(1), TypeError);
    assert.equal(h.book.size, 1);
  });

  test("33. two books reaching the same state fingerprint identically", () => {
    const a = harness(), b = harness();
    for (const h of [a, b]) {
      place(h, 1, "buy", P1, 5n * LOT);
      place(h, 2, "buy", P2, 5n * LOT);
      place(h, 3, "sell", P3, 5n * LOT);
      fill(h, 1, 2n * LOT);
    }
    assert.equal(a.book.fingerprint(), b.book.fingerprint());
  });

  test("34. cross-component checks can be switched off for an isolated book", () => {
    const store = new OrderStore(MARKET);
    const book = new OrderBook(MARKET, store);
    assert.deepEqual(book.checkInvariants({ crossComponent: false }), []);
    assert.deepEqual(book.checkInvariants(), []);
  });
});

// ═══ Randomized differential testing ════════════════════════════

describe("randomized differential testing against the reference model", () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  }

  test("1500 operations, book vs independent reference (seed 24122026)", () => {
    const SEED = 24_122_026;
    const next = rng(SEED);
    const h = harness();
    const prices = [P3, P1, P2, 50_020_000_000n, 49_980_000_000n];
    let nextId = 1;
    let placed = 0, fills = 0, fullFills = 0, cancels = 0, invalidRejected = 0;

    for (let i = 0; i < 1500; i++) {
      const resting = h.book.restingOrderIds();
      const roll = next() % 10;

      if (roll === 0) {
        // Deliberately invalid: assert rejection AND no mutation.
        const before = h.book.fingerprint();
        const id = nextId;
        const variants: Array<() => ReturnType<OrderBook["stage"]>> = [
          () => { const sp = spareToken(h); return h.book.stage([sp.op, { kind: "remove", orderId: 999_999 }], sp.token); },
          () => { const sp = spareToken(h); return h.book.stage([sp.op, { kind: "insert", orderId: id, side: "buy", price: P1, openQty: LOT }], sp.token); },
          () => { const sp = spareToken(h); return h.book.stage([sp.op, { kind: "reduce", orderId: 999_999, openQtyAfter: LOT }], sp.token); },
        ];
        const pick = variants[next() % variants.length];
        const r = pick === undefined ? null : pick();
        if (r !== null) {
          assert.equal(r.ok, false, `iteration ${i}: invalid operation was accepted`);
          invalidRejected++;
        }
        assert.equal(h.book.fingerprint(), before, `iteration ${i}: a rejected operation mutated the book`);
        continue;
      }

      if (resting.length === 0 || roll <= 4) {
        const id = nextId++;
        const side: Side = next() % 2 === 0 ? "buy" : "sell";
        const price = prices[next() % prices.length] as bigint;
        const qty = (BigInt(next() % 10) + 1n) * LOT;
        place(h, id, side, price, qty, (next() % 5) + 1);
        placed++;
      } else if (roll <= 7) {
        const id = resting[next() % resting.length] as number;
        const open = h.store.openQtyOf(id);
        const lots = open / LOT;
        const take = (BigInt(next() % Number(lots)) + 1n) * LOT;
        fill(h, id, take);
        fills++;
        if (take === open) fullFills++;
      } else {
        const id = resting[next() % resting.length] as number;
        cancel(h, id);
        cancels++;
      }

      assertSound(h);
      assertMatchesReference(h);
    }

    console.log(`      differential (seed ${SEED}): placed=${placed} fills=${fills} fullFills=${fullFills} ` +
                `cancels=${cancels} invalidRejected=${invalidRejected} resting=${h.book.size}`);
    assert.ok(placed > 300, `expected many placements, got ${placed}`);
    assert.ok(fills > 150 && cancels > 80, `expected real activity: fills=${fills} cancels=${cancels}`);
    assert.ok(fullFills > 20, `expected full fills, got ${fullFills}`);
    assert.ok(invalidRejected > 50, `expected invalid-operation coverage, got ${invalidRejected}`);
    assertMatchesReference(h);
  });
});

// ═══ REGRESSION: cross-component staging integrity (review 09) ══

describe("REGRESSION: the book cannot commit out of step with OrderStore", () => {
  function staged(h: Harness, id: number): { s: ReturnType<OrderStore["stage"]>; b: ReturnType<OrderBook["stage"]> } {
    const s = h.store.stage([record(id, { price: P1 })], []);
    assert.equal(s.ok, true);
    const b = s.ok
      ? h.book.stage([{ kind: "insert", orderId: id, side: "buy", price: P1, openQty: 10n * LOT }], s.staged)
      : h.book.stage([], tokenFor(h, [record(999_000, { price: P1 })]));
    return { s, b };
  }

  test("X1. committing the book BEFORE the store is refused", () => {
    const h = harness();
    const { b } = staged(h, 1);
    assert.equal(b.ok, true);
    if (!b.ok) return;
    assert.throws(() => h.book.commit(b.staged), StaleStagedBookError);
    assert.equal(h.book.size, 0, "nothing may rest that the store has never heard of");
    assert.equal(h.store.has(1), false);
  });

  test("X2. committing after a DIFFERENT store batch is refused", () => {
    const h = harness();
    const { b } = staged(h, 1);
    const other = h.store.stage([record(2, { price: P1 })], []);
    assert.equal(other.ok, true);
    if (!other.ok || !b.ok) return;
    h.store.commit(other.staged);                      // the wrong batch goes through
    assert.throws(() => h.book.commit(b.staged), StaleStagedBookError);
    assert.equal(h.book.size, 0);
    assert.equal(h.store.has(1), false);
    assert.equal(h.store.has(2), true);
  });

  test("X3. an extra intervening store mutation is refused", () => {
    const h = harness();
    const { s, b } = staged(h, 1);
    assert.equal(s.ok && b.ok, true);
    if (!s.ok || !b.ok) return;
    h.store.commit(s.staged);                          // the right batch
    const extra = h.store.stage([], [{ orderId: 1, executedQty: 10n * LOT, openQty: 0n, cancelledQty: 0n, status: "FILLED" }]);
    assert.equal(extra.ok, true);
    if (!extra.ok) return;
    h.store.commit(extra.staged);                      // ... and then one too many
    assert.throws(() => h.book.commit(b.staged), StaleStagedBookError);
    assert.equal(h.book.size, 0, "a FILLED order must never reach the book");
  });

  test("X4. a batch from another OrderStore instance is refused at staging", () => {
    const h = harness();
    const foreignStore = new OrderStore(MARKET);
    const foreign = foreignStore.stage([record(1, { price: P1 })], []);
    assert.equal(foreign.ok, true);
    if (!foreign.ok) return;
    const b = h.book.stage([{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 10n * LOT }], foreign.staged);
    assert.equal(b.ok, false, "the book indexes one store and must reject another's batch");
    if (!b.ok) assert.equal(b.code, "FOREIGN_STORE_BATCH");
    assert.equal(h.book.size, 0);
  });

  test("X4b. a foreign batch is rejected even once the foreign store commits it", () => {
    const h = harness();
    const foreignStore = new OrderStore(MARKET);
    const foreign = foreignStore.stage([record(1, { price: P1 })], []);
    assert.equal(foreign.ok, true);
    if (!foreign.ok) return;
    foreignStore.commit(foreign.staged);
    const b = h.book.stage([{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 10n * LOT }], foreign.staged);
    assert.equal(b.ok, false, "a committed foreign batch is still foreign");
    if (!b.ok) assert.equal(b.code, "FOREIGN_STORE_BATCH");
    assert.equal(h.book.size, 0);
    assert.equal(h.store.has(1), false);
  });

  test("X5. the correct sequence still works", () => {
    const h = harness();
    const { s, b } = staged(h, 1);
    assert.equal(s.ok && b.ok, true);
    if (!s.ok || !b.ok) return;
    h.store.commit(s.staged);
    h.book.commit(b.staged);
    assert.equal(h.book.size, 1);
    assert.equal(h.store.has(1), true);
    assertSound(h);
  });

  test("X6. staging against an already-committed store batch is refused", () => {
    const h = harness();
    const s = h.store.stage([record(1, { price: P1 })], []);
    assert.equal(s.ok, true);
    if (!s.ok) return;
    h.store.commit(s.staged);
    const b = h.book.stage([{ kind: "insert", orderId: 1, side: "buy", price: P1, openQty: 10n * LOT }], s.staged);
    assert.equal(b.ok, false);
    if (!b.ok) assert.equal(b.code, "STORE_BATCH_ALREADY_COMMITTED");
  });
});
