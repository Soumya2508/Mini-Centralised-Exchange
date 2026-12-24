import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket, MAX_PRICE, MAX_QUANTITY } from "../src/domain/units.js";
import type { Market } from "../src/domain/units.js";
import {
  OrderStore, StagedOrders, StaleStagedOrdersError, OrderStoreError, DEFAULT_ORDER_STORE_LIMITS,
} from "../src/state/OrderStore.js";
import type { OrderRecord, OrderStateAfter, OrderStoreRejectionCode } from "../src/state/OrderStore.js";

const MARKET: Market = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

const PRICE = 50_000_000_000n;
const QTY = 100_000n;             // 10 lots

function fresh(): OrderStore { return new OrderStore(MARKET); }

function openOrder(orderId: number, overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    orderId, userId: 1, side: "buy", price: PRICE,
    originalQty: QTY, executedQty: 0n, openQty: QTY, cancelledQty: 0n,
    status: "OPEN", ...overrides,
  };
}

function create(s: OrderStore, ...records: OrderRecord[]): void {
  const r = s.stage(records, []);
  assert.equal(r.ok, true, r.ok ? "" : `create rejected: ${r.code} ${r.message}`);
  if (r.ok) s.commit(r.staged);
}

function update(s: OrderStore, ...updates: OrderStateAfter[]): void {
  const r = s.stage([], updates);
  assert.equal(r.ok, true, r.ok ? "" : `update rejected: ${r.code} ${r.message}`);
  if (r.ok) s.commit(r.staged);
}

function rejects(s: OrderStore, creations: OrderRecord[], updates: OrderStateAfter[],
                 code: OrderStoreRejectionCode, label: string): void {
  const before = s.fingerprint();
  const r = s.stage(creations, updates);
  assert.equal(r.ok, false, `${label}: expected rejection`);
  if (!r.ok) assert.equal(r.code, code, `${label}: expected ${code}, got ${r.code} - ${r.message}`);
  assert.equal(s.fingerprint(), before, `${label}: staging mutated state`);
}

function assertSound(s: OrderStore): void {
  const f = s.checkInvariants();
  assert.deepEqual(f, [], `invariant failures: ${f.join("; ")}`);
}

// ── creation ───────────────────────────────────────────────────

describe("creation", () => {
  test("1. an unmatched order is created OPEN", () => {
    const s = fresh();
    create(s, openOrder(101));
    const v = s.view(101);
    assert.deepEqual(v, openOrder(101));
    assert.equal(s.size, 1);
    assertSound(s);
  });

  test("2. an order that partially filled on arrival is created PARTIALLY_FILLED", () => {
    const s = fresh();
    create(s, openOrder(102, { executedQty: 40_000n, openQty: 60_000n, status: "PARTIALLY_FILLED" }));
    assert.equal(s.view(102)?.status, "PARTIALLY_FILLED");
    assertSound(s);
  });

  test("3. an order that filled completely on arrival is still stored, as FILLED", () => {
    const s = fresh();
    create(s, openOrder(103, { executedQty: QTY, openQty: 0n, status: "FILLED" }));
    assert.equal(s.view(103)?.status, "FILLED");
    assert.equal(s.size, 1, "a fully filled order that never rested must still be recorded");
    assert.deepEqual([...s.activeOrderIds()], [], "but it is not active");
    assertSound(s);
  });

  test("4. a duplicate order id is refused", () => {
    const s = fresh();
    create(s, openOrder(101));
    rejects(s, [openOrder(101)], [], "DUPLICATE_ORDER_ID", "existing id");
    rejects(s, [openOrder(201), openOrder(201)], [], "DUPLICATE_ORDER_ID", "twice in one batch");
  });

  test("an order cannot be created already CANCELLED", () => {
    const s = fresh();
    rejects(s, [openOrder(101, { openQty: 0n, cancelledQty: QTY, status: "CANCELLED" })], [],
      "INVALID_STATUS", "born cancelled");
  });

  test("5. invalid identity fields are refused", () => {
    const s = fresh();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      rejects(s, [openOrder(bad)], [], "INVALID_ORDER_ID", `orderId ${String(bad)}`);
      rejects(s, [openOrder(101, { userId: bad })], [], "INVALID_USER_ID", `userId ${String(bad)}`);
    }
    rejects(s, [openOrder(101, { side: "BUY" as never })], [], "INVALID_SIDE", "upper-case side");
    rejects(s, [openOrder(101, { side: 1 as never })], [], "INVALID_SIDE", "numeric side");
  });

  test("6. invalid prices and quantities are refused", () => {
    const s = fresh();
    rejects(s, [openOrder(101, { price: 0n })], [], "PRICE_NOT_POSITIVE", "zero price");
    rejects(s, [openOrder(101, { price: -PRICE })], [], "PRICE_NOT_POSITIVE", "negative price");
    rejects(s, [openOrder(101, { price: MAX_PRICE + 10_000n })], [], "PRICE_ABOVE_BOUND", "price over bound");
    rejects(s, [openOrder(101, { price: PRICE + 1n })], [], "TICK_MISALIGNED", "misaligned price");
    rejects(s, [openOrder(101, { originalQty: 0n, openQty: 0n, status: "OPEN" })], [], "QUANTITY_NOT_POSITIVE", "zero qty");
    rejects(s, [openOrder(101, { originalQty: MAX_QUANTITY + 10_000n, openQty: MAX_QUANTITY + 10_000n })], [],
      "QUANTITY_ABOVE_BOUND", "qty over bound");
    rejects(s, [openOrder(101, { originalQty: QTY + 1n, openQty: QTY + 1n })], [], "LOT_MISALIGNED", "misaligned qty");
    rejects(s, [openOrder(101, { price: 50_000 as never })], [], "NOT_A_BIGINT", "Number price");
  });

  test("7. invalid status and quantity combinations are refused", () => {
    const s = fresh();
    // identity broken
    rejects(s, [openOrder(101, { openQty: 50_000n })], [], "QUANTITY_IDENTITY_VIOLATED", "parts do not sum");
    // OPEN with execution
    rejects(s, [openOrder(101, { executedQty: 40_000n, openQty: 60_000n, status: "OPEN" })], [],
      "STATUS_INCONSISTENT", "OPEN with executed");
    // PARTIALLY_FILLED with nothing executed
    rejects(s, [openOrder(101, { status: "PARTIALLY_FILLED" })], [], "STATUS_INCONSISTENT", "PARTIAL with zero executed");
    // FILLED with open remaining
    rejects(s, [openOrder(101, { executedQty: 40_000n, openQty: 60_000n, status: "FILLED" })], [],
      "STATUS_INCONSISTENT", "FILLED with open");
    // unknown status
    rejects(s, [openOrder(101, { status: "WEIRD" as never })], [], "STATUS_INCONSISTENT", "unknown status");
    // negative
    rejects(s, [openOrder(101, { executedQty: -10_000n, openQty: QTY + 10_000n })], [], "NEGATIVE_QUANTITY", "negative executed");
  });
});

// ── REGRESSION: lot alignment of lifecycle quantities (review 08) ──

describe("REGRESSION: every lifecycle quantity must be lot-aligned", () => {
  test("L1. misaligned executed and open quantities at creation are refused", () => {
    const s = fresh();
    // The exact state from the review: identity and status both hold, but the
    // pieces are sub-lot.
    rejects(s, [openOrder(101, { executedQty: 1n, openQty: 99_999n, status: "PARTIALLY_FILLED" })], [],
      "LOT_MISALIGNED", "executed 1 of 100000");
    rejects(s, [openOrder(101, { executedQty: 10_000n, openQty: 90_000n - 1n, cancelledQty: 1n, status: "PARTIALLY_FILLED" })], [],
      "LOT_MISALIGNED", "sub-lot cancelled");
    assert.equal(s.size, 0);
  });

  test("L2. a misaligned partial-fill update is refused", () => {
    const s = fresh();
    create(s, openOrder(101));
    rejects(s, [], [{ orderId: 101, executedQty: 1n, openQty: 99_999n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      "LOT_MISALIGNED", "sub-lot fill");
    assert.equal(s.view(101)?.executedQty, 0n);
  });

  test("L3. an aligned partial-fill update is accepted", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 10_000n, openQty: 90_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    assert.equal(s.view(101)?.executedQty, 10_000n);
    assertSound(s);
  });

  test("L4. whole-remainder cancellation after an aligned partial fill stays aligned", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 0n, cancelledQty: 70_000n, status: "CANCELLED" });
    const v = s.view(101);
    assert.equal(v?.cancelledQty, 70_000n);
    assert.equal((v?.cancelledQty ?? 1n) % MARKET.lotSize, 0n);
    assertSound(s);
  });

  test("L5. one misaligned update rejects the whole batch", () => {
    const s = fresh();
    create(s, openOrder(101), openOrder(102, { userId: 2, side: "sell" }));
    const before = s.fingerprint();
    const r = s.stage([], [
      { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" },
      { orderId: 102, executedQty: 1n,      openQty: 99_999n, cancelledQty: 0n, status: "PARTIALLY_FILLED" },
    ]);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "LOT_MISALIGNED");
    assert.equal(s.fingerprint(), before, "the valid update must not apply");
    assert.equal(s.view(101)?.executedQty, 0n);
  });

  test("L6. checkInvariants covers all four quantity fields, per the market's lotSize", () => {
    // A finer market accepts quantities the reference market would reject,
    // which shows the check reads lotSize from the market rather than
    // assuming one. The corrupted-state branch itself is unreachable from
    // outside the class - #orders is private and stage() now refuses every
    // misaligned value - so it is asserted by L1 and L2 rather than here.
    const fine = new OrderStore(createMarket({
      base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
      // lotSize 1 needs tickSize 10^8 for (tick * lot) % 10^baseDecimals === 0.
      tickSize: 100_000_000n, lotSize: 1n,
    }));
    const r = fine.stage([{ orderId: 1, userId: 1, side: "buy", price: 50_000_000_000n,
      originalQty: 100_000n, executedQty: 1n, openQty: 99_999n, cancelledQty: 0n,
      status: "PARTIALLY_FILLED" }], []);
    assert.equal(r.ok, true, "lot size 1 makes these quantities legal");
    if (r.ok) fine.commit(r.staged);
    assert.deepEqual(fine.checkInvariants(), [], "and the invariant check agrees");

    // The same quantities in the reference market are refused outright.
    rejects(fresh(), [openOrder(1, { executedQty: 1n, openQty: 99_999n, status: "PARTIALLY_FILLED" })], [],
      "LOT_MISALIGNED", "same quantities, coarser market");
  });
});

// ── lifecycle ──────────────────────────────────────────────────

describe("lifecycle", () => {
  test("8. a partial fill moves quantity from open to executed", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    assert.deepEqual(s.view(101), openOrder(101, { executedQty: 30_000n, openQty: 70_000n, status: "PARTIALLY_FILLED" }));
    assertSound(s);
  });

  test("9. successive partial fills accumulate", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    update(s, { orderId: 101, executedQty: 50_000n, openQty: 50_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    update(s, { orderId: 101, executedQty: 90_000n, openQty: 10_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    assert.equal(s.view(101)?.executedQty, 90_000n);
    assert.equal(s.openQtyOf(101), 10_000n);
    assertSound(s);
  });

  test("10. full execution reaches FILLED", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    update(s, { orderId: 101, executedQty: QTY, openQty: 0n, cancelledQty: 0n, status: "FILLED" });
    assert.equal(s.view(101)?.status, "FILLED");
    assert.deepEqual([...s.activeOrderIds()], []);
    assertSound(s);
  });

  test("11. cancellation without prior execution", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 0n, openQty: 0n, cancelledQty: QTY, status: "CANCELLED" });
    assert.deepEqual(s.view(101), openOrder(101, { openQty: 0n, cancelledQty: QTY, status: "CANCELLED" }));
    assertSound(s);
  });

  test("12-13. cancellation after a partial fill retains the executed quantity", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 0n, cancelledQty: 70_000n, status: "CANCELLED" });
    const v = s.view(101);
    assert.equal(v?.executedQty, 30_000n, "executed must be retained through cancellation");
    assert.equal(v?.cancelledQty, 70_000n);
    assert.equal(v?.executedQty !== undefined && v.executedQty + v.cancelledQty, QTY);
    assertSound(s);
  });
});

// ── illegal transitions ────────────────────────────────────────

describe("illegal transitions", () => {
  function partial(): OrderStore {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    return s;
  }

  test("14. open quantity cannot increase - amendment is unsupported", () => {
    const s = partial();
    rejects(s, [], [{ orderId: 101, executedQty: 20_000n, openQty: 80_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      "EXECUTED_DECREASED", "executed down, open up");
    rejects(s, [], [{ orderId: 101, executedQty: 30_000n, openQty: 80_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      "QUANTITY_IDENTITY_VIOLATED", "open up without a source");
  });

  test("15. executed quantity cannot decrease", () => {
    const s = partial();
    rejects(s, [], [{ orderId: 101, executedQty: 10_000n, openQty: 90_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      "EXECUTED_DECREASED", "executed down");
  });

  test("16. cancelled quantity cannot decrease", () => {
    const s = fresh();
    create(s, openOrder(101));
    // Reaching a positive cancelled quantity makes the order terminal, so a
    // decrease is caught earlier, by the terminal rule.
    update(s, { orderId: 101, executedQty: 0n, openQty: 0n, cancelledQty: QTY, status: "CANCELLED" });
    rejects(s, [], [{ orderId: 101, executedQty: 0n, openQty: 50_000n, cancelledQty: 50_000n, status: "CANCELLED" }],
      "ORDER_IS_TERMINAL", "cancelled down");
  });

  test("17. identity fields cannot be changed - they are not in the update type", () => {
    const s = partial();
    const before = s.view(101);
    // Extra identity-looking properties are simply not read.
    update(s, { orderId: 101, executedQty: 50_000n, openQty: 50_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED",
                userId: 999, side: "sell", price: 1n, originalQty: 1n } as OrderStateAfter);
    const after = s.view(101);
    assert.equal(after?.userId, before?.userId);
    assert.equal(after?.side, before?.side);
    assert.equal(after?.price, before?.price);
    assert.equal(after?.originalQty, before?.originalQty);
    assert.equal(after?.executedQty, 50_000n, "only the lifecycle fields changed");
  });

  test("18. a FILLED order cannot be reopened", () => {
    const s = fresh();
    create(s, openOrder(101, { executedQty: QTY, openQty: 0n, status: "FILLED" }));
    rejects(s, [], [{ orderId: 101, executedQty: 50_000n, openQty: 50_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      "ORDER_IS_TERMINAL", "reopen filled");
  });

  test("19. a CANCELLED order cannot be reopened", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 0n, openQty: 0n, cancelledQty: QTY, status: "CANCELLED" });
    rejects(s, [], [{ orderId: 101, executedQty: 0n, openQty: QTY, cancelledQty: 0n, status: "OPEN" }],
      "ORDER_IS_TERMINAL", "reopen cancelled");
  });

  test("20. a FILLED order cannot be cancelled", () => {
    const s = fresh();
    create(s, openOrder(101, { executedQty: QTY, openQty: 0n, status: "FILLED" }));
    rejects(s, [], [{ orderId: 101, executedQty: QTY, openQty: 0n, cancelledQty: 0n, status: "CANCELLED" }],
      "ORDER_IS_TERMINAL", "cancel filled");
  });

  test("a fill and a cancellation cannot be combined in one update", () => {
    const s = partial();
    rejects(s, [], [{ orderId: 101, executedQty: 50_000n, openQty: 0n, cancelledQty: 50_000n, status: "CANCELLED" }],
      "FILL_AND_CANCEL_COMBINED", "fill plus cancel");
  });

  test("a cancellation must withdraw the whole remainder", () => {
    const s = partial();
    rejects(s, [], [{ orderId: 101, executedQty: 30_000n, openQty: 40_000n, cancelledQty: 30_000n, status: "PARTIALLY_FILLED" }],
      "PARTIAL_CANCELLATION", "partial cancel");
  });

  test("a no-op update is refused", () => {
    const s = partial();
    rejects(s, [], [{ orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
      "NO_CHANGE", "no change");
  });

  test("21. an update to an unknown order is refused", () => {
    const s = fresh();
    rejects(s, [], [{ orderId: 999, executedQty: 1n, openQty: 0n, cancelledQty: 0n, status: "FILLED" }],
      "UNKNOWN_ORDER", "unknown order");
  });

  test("22. duplicate updates in a single batch are refused", () => {
    const s = partial();
    rejects(s, [], [
      { orderId: 101, executedQty: 50_000n, openQty: 50_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" },
      { orderId: 101, executedQty: 60_000n, openQty: 40_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" },
    ], "DUPLICATE_UPDATE", "duplicate update");
  });

  test("a creation and an update for the same id in one batch are refused", () => {
    const s = fresh();
    rejects(s, [openOrder(101)], [{ orderId: 101, executedQty: 1n, openQty: 0n, cancelledQty: 0n, status: "FILLED" }],
      "DUPLICATE_UPDATE", "create and update together");
  });

  test("an empty batch is refused", () => {
    rejects(fresh(), [], [], "EMPTY_TRANSACTION", "empty");
  });
});

// ── batch atomicity ────────────────────────────────────────────

describe("batch atomicity", () => {
  test("23. one invalid entry rejects the whole batch", () => {
    const s = fresh();
    create(s, openOrder(101), openOrder(102, { userId: 2, side: "sell" }));
    const before = s.fingerprint();
    const r = s.stage([openOrder(103)], [
      { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" },
      { orderId: 102, executedQty: -1n,     openQty: QTY + 1n, cancelledQty: 0n, status: "PARTIALLY_FILLED" },
    ]);
    assert.equal(r.ok, false);
    assert.equal(s.fingerprint(), before);
    assert.equal(s.has(103), false, "the valid creation must not apply");
    assert.equal(s.view(101)?.executedQty, 0n, "the valid update must not apply");
  });

  test("a mixed valid batch applies entirely", () => {
    const s = fresh();
    create(s, openOrder(101));
    const r = s.stage(
      [openOrder(102, { userId: 2, side: "sell" })],
      [{ orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" }],
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.recordsAfter.length, 2, "the plan carries both resulting records");
    s.commit(r.staged);
    assert.equal(s.has(102), true);
    assert.equal(s.view(101)?.executedQty, 30_000n);
    assertSound(s);
  });
});

// ── tokens and encapsulation ───────────────────────────────────

describe("tokens and encapsulation", () => {
  test("a successful stage mutates nothing", () => {
    const s = fresh();
    const before = s.fingerprint();
    const r = s.stage([openOrder(101)], []);
    assert.equal(r.ok, true);
    assert.equal(s.fingerprint(), before);
    assert.equal(s.has(101), false);
  });

  test("a token cannot be committed twice", () => {
    const s = fresh();
    const r = s.stage([openOrder(101)], []);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    s.commit(r.staged);
    assert.throws(() => s.commit(r.staged), StaleStagedOrdersError);
  });

  test("a token staged before another commit is stale", () => {
    const s = fresh();
    const first = s.stage([openOrder(101)], []);
    const second = s.stage([openOrder(102)], []);
    assert.equal(first.ok && second.ok, true);
    if (!first.ok || !second.ok) return;
    s.commit(first.staged);
    const after = s.fingerprint();
    assert.throws(() => s.commit(second.staged), StaleStagedOrdersError);
    assert.equal(s.fingerprint(), after);
  });

  test("a token from another instance is refused", () => {
    const a = fresh(), b = fresh();
    const r = a.stage([openOrder(101)], []);
    assert.equal(r.ok, true);
    if (r.ok) assert.throws(() => b.commit(r.staged), StaleStagedOrdersError);
  });

  test("a forged token is refused", () => {
    assert.throws(() => fresh().commit(new StagedOrders()), StaleStagedOrdersError);
  });

  test("mutating the input after staging changes nothing", () => {
    const s = fresh();
    const creations: OrderRecord[] = [openOrder(101)];
    const r = s.stage(creations, []);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    (creations[0] as { price: bigint }).price = 1n;
    creations.push(openOrder(102));
    s.commit(r.staged);
    assert.equal(s.view(101)?.price, PRICE);
    assert.equal(s.has(102), false);
  });

  test("24. returned inspection results cannot be mutated", () => {
    const s = fresh();
    create(s, openOrder(101));
    const v = s.view(101);
    assert.ok(v !== undefined);
    assert.throws(() => { (v as { executedQty: bigint }).executedQty = 1n; }, TypeError);
    assert.equal(s.view(101)?.executedQty, 0n);
    assert.throws(() => (s.all() as OrderRecord[]).push(openOrder(999)), TypeError);
    assert.throws(() => (s.activeOrderIds() as number[]).push(999), TypeError);
  });

  test("view returns a copy, so two reads are independent objects", () => {
    const s = fresh();
    create(s, openOrder(101));
    assert.notEqual(s.view(101), s.view(101), "distinct objects");
    assert.deepEqual(s.view(101), s.view(101), "with equal contents");
  });

  test("openQtyOf returns a primitive and throws for an unknown order", () => {
    const s = fresh();
    create(s, openOrder(101));
    assert.equal(typeof s.openQtyOf(101), "bigint");
    assert.throws(() => s.openQtyOf(999), OrderStoreError);
  });

  test("invalid constructor limits are refused", () => {
    for (const bad of [{ maxRevision: 0 }, { maxRevision: 1.5 }, { maxRevision: -1 }, null, "x"]) {
      assert.throws(() => new OrderStore(MARKET, bad as never), OrderStoreError);
    }
    assert.equal(DEFAULT_ORDER_STORE_LIMITS.maxRevision, Number.MAX_SAFE_INTEGER);
  });

  test("staging is refused once the revision bound is reached", () => {
    const s = new OrderStore(MARKET, { maxRevision: 1 });
    create(s, openOrder(101));
    rejects(s, [openOrder(102)], [], "REVISION_EXHAUSTED", "at bound");
  });
});

// ── fingerprints ───────────────────────────────────────────────

describe("fingerprints", () => {
  test("25. two stores reaching the same state fingerprint identically", () => {
    const a = fresh(), b = fresh();
    for (const s of [a, b]) {
      create(s, openOrder(101), openOrder(102, { userId: 2, side: "sell" }));
      update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    }
    assert.equal(a.fingerprint(), b.fingerprint());
  });

  test("the fingerprint changes when any lifecycle field changes", () => {
    const s = fresh();
    create(s, openOrder(101));
    const before = s.fingerprint();
    update(s, { orderId: 101, executedQty: 30_000n, openQty: 70_000n, cancelledQty: 0n, status: "PARTIALLY_FILLED" });
    assert.notEqual(s.fingerprint(), before);
  });

  test("terminal orders remain in the fingerprint", () => {
    const s = fresh();
    create(s, openOrder(101));
    update(s, { orderId: 101, executedQty: 0n, openQty: 0n, cancelledQty: QTY, status: "CANCELLED" });
    assert.match(s.fingerprint(), /CANCELLED/);
    assert.equal(s.size, 1);
  });
});

// ── randomized lifecycle ───────────────────────────────────────

describe("seeded randomized lifecycle", () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  }

  test("2000 random lifecycle transitions, valid and invalid (seed 7072026)", () => {
    const next = rng(7_072_026);
    const s = fresh();
    let nextId = 1;
    let committed = 0, rejected = 0, fills = 0, cancels = 0, creations = 0;

    for (let i = 0; i < 2000; i++) {
      const before = s.fingerprint();
      const active = s.activeOrderIds();
      const invalid = next() % 5 === 0;
      let r: ReturnType<OrderStore["stage"]>;

      if (invalid) {
        switch (next() % 4) {
          case 0: r = s.stage([], [{ orderId: 999_999, executedQty: 1n, openQty: 0n, cancelledQty: 0n, status: "FILLED" }]); break;
          case 1: r = s.stage([openOrder(nextId, { price: PRICE + 1n })], []); break;
          case 2: r = s.stage([openOrder(nextId, { openQty: 1n })], []); break;
          default: r = s.stage([], []);
        }
      } else if (active.length === 0 || next() % 3 === 0) {
        const id = nextId++;
        creations++;
        r = s.stage([openOrder(id, { userId: (next() % 5) + 1, side: next() % 2 === 0 ? "buy" : "sell" })], []);
      } else {
        const id = active[next() % active.length] as number;
        const cur = s.view(id);
        if (cur === undefined) continue;
        if (next() % 3 === 0) {
          cancels++;
          r = s.stage([], [{ orderId: id, executedQty: cur.executedQty, openQty: 0n,
                             cancelledQty: cur.cancelledQty + cur.openQty, status: "CANCELLED" }]);
        } else {
          const lots = cur.openQty / 10_000n;
          const take = (BigInt(next() % Number(lots)) + 1n) * 10_000n;
          const exec = cur.executedQty + take;
          const open = cur.openQty - take;
          fills++;
          r = s.stage([], [{ orderId: id, executedQty: exec, openQty: open, cancelledQty: cur.cancelledQty,
                             status: open === 0n ? "FILLED" : "PARTIALLY_FILLED" }]);
        }
      }

      if (r.ok) {
        s.commit(r.staged);
        committed++;
        const failures = s.checkInvariants();
        assert.deepEqual(failures, [], `iteration ${i}: ${failures.join("; ")}`);
      } else {
        rejected++;
        assert.equal(s.fingerprint(), before, `iteration ${i}: a rejection mutated state`);
      }
    }

    console.log(`      randomized: committed=${committed} rejected=${rejected} ` +
                `creations=${creations} fills=${fills} cancels=${cancels} stored=${s.size}`);
    assert.ok(rejected > 100, `expected rejection coverage, got ${rejected}`);
    assert.ok(fills > 200 && cancels > 100, `expected real lifecycle activity: fills=${fills} cancels=${cancels}`);
    assertSound(s);
  });
});
