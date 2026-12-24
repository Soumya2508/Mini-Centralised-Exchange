import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { ExchangeEngine } from "../src/engine/ExchangeEngine.js";
import { ReferenceExchange, type RefMarket, type Side } from "./reference/ReferenceExchange.js";

// ═══ The two implementations, configured identically ════════════

const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

const REF_MARKET: RefMarket = {
  base: "BTC", quote: "USDT", baseDecimals: 8,
  tickSize: 10_000n, lotSize: 10_000n,
  maxBalance: 10n ** 30n,
  maxSupply: 10n ** 30n,
  maxPrice: 10n ** 18n,
  maxQuantity: 10n ** 18n,
  maxCreditAmount: 10n ** 18n,
};

type Command =
  | { kind: "credit"; userId: number; asset: string; amount: bigint }
  | { kind: "place"; userId: number; side: Side; price: bigint; quantity: bigint }
  | { kind: "cancel"; userId: number; orderId: number };

interface Divergence { readonly what: string; readonly engine: string; readonly reference: string }

/** Everything the two implementations must agree on, as comparable strings. */
function compare(e: ExchangeEngine, r: ReferenceExchange, users: readonly number[]): Divergence[] {
  const out: Divergence[] = [];
  const diff = (what: string, a: unknown, b: unknown): void => {
    const sa = JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const sb = JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    if (sa !== sb) out.push({ what, engine: sa ?? "undefined", reference: sb ?? "undefined" });
  };

  // Balances, for everyone either side has heard of.
  const everyone = [...new Set([...e.knownAccounts(), ...r.knownAccounts(), ...users])].sort((a, b) => a - b);
  diff("knownAccounts", e.knownAccounts(), r.knownAccounts());
  for (const u of everyone) {
    for (const asset of ["BTC", "USDT"]) {
      const a = e.balanceOf(u, asset);
      const b = r.balance(u, asset);
      diff(`balance ${u}/${asset}`, { available: a.available, locked: a.locked }, { available: b.available, locked: b.locked });
    }
  }

  // Credited supply.
  for (const asset of ["BTC", "USDT"]) diff(`supply ${asset}`, e.supplyOf(asset), r.supplyOf(asset));

  // Order lifecycle, every order either side holds.
  const engineOrders = e.allOrders().slice().sort((a, b) => a.orderId - b.orderId);
  const refOrders = r.allOrders().sort((a, b) => a.orderId - b.orderId);
  diff("order ids", engineOrders.map((o) => o.orderId), refOrders.map((o) => o.orderId));
  for (const eo of engineOrders) {
    const ro = refOrders.find((x) => x.orderId === eo.orderId);
    diff(`order ${eo.orderId}`,
      { userId: eo.userId, side: eo.side, price: eo.price, originalQty: eo.originalQty, openQty: eo.openQty, executedQty: eo.executedQty, cancelledQty: eo.cancelledQty, status: eo.status },
      ro === undefined ? undefined : { userId: ro.userId, side: ro.side, price: ro.price, originalQty: ro.originalQty, openQty: ro.openQty, executedQty: ro.executedQty, cancelledQty: ro.cancelledQty, status: ro.status });
  }

  // Best prices and the full book, level by level, in order.
  diff("bestBid", e.bestBid(), r.bestBid());
  diff("bestAsk", e.bestAsk(), r.bestAsk());
  for (const side of ["buy", "sell"] as const) {
    diff(`book ${side}`,
      e.bookSnapshot(side).map((l) => ({ price: l.price, orderIds: [...l.orderIds], totalOpen: l.totalOpen })),
      r.bookLevels(side).map((l) => ({ price: l.price, orderIds: l.orderIds, totalOpen: l.totalOpen })));
  }

  // Counters.
  diff("counters", e.counters, { nextTransactionSeq: r.nextSeq, nextOrderId: r.nextOrderId, nextTradeId: r.nextTradeId });

  return out;
}

interface RunStats {
  commands: number; accepted: number; rejected: number;
  fills: number; sweeps: number; cancellations: number;
  selfTrades: number; invalid: number; refunds: number;
  rejectionCodes: Record<string, number>;
}

/** Runs one workload against both and compares after every command. */
function runWorkload(commands: readonly Command[], users: readonly number[], label: string): RunStats {
  const e = new ExchangeEngine(MARKET_INPUT);
  const r = new ReferenceExchange(REF_MARKET);
  const stats: RunStats = {
    commands: 0, accepted: 0, rejected: 0, fills: 0, sweeps: 0,
    cancellations: 0, selfTrades: 0, invalid: 0, refunds: 0, rejectionCodes: {},
  };

  for (let i = 0; i < commands.length; i++) {
    const c = commands[i] as Command;
    stats.commands++;

    const raw = c.kind === "credit"
      ? { kind: "credit", userId: c.userId, asset: c.asset, amount: c.amount.toString() }
      : c.kind === "place"
        ? { kind: "place", userId: c.userId, side: c.side, price: c.price.toString(), quantity: c.quantity.toString() }
        : { kind: "cancel", userId: c.userId, orderId: c.orderId };

    const eo = c.kind === "credit" ? e.executeAdmin(raw) : e.execute(raw);
    const ro = c.kind === "credit" ? r.credit(c.userId, c.asset, c.amount)
      : c.kind === "place" ? r.place(c.userId, c.side, c.price, c.quantity)
      : r.cancel(c.userId, c.orderId);

    const context = `${label} command ${i} ${JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`;

    // 1. Acceptance or rejection must agree.
    assert.equal(eo.ok, ro.ok,
      `${context}: engine ${eo.ok ? "accepted" : `rejected (${eo.code})`}, reference ${ro.ok ? "accepted" : `rejected (${ro.code})`}`);

    if (!eo.ok) {
      stats.rejected++;
      if (!ro.ok) {
        stats.rejectionCodes[ro.code] = (stats.rejectionCodes[ro.code] ?? 0) + 1;
        stats.invalid++;
      }
    } else if (ro.ok) {
      stats.accepted++;
      const t = eo.transaction;

      // 2. Trades and their execution order.
      assert.deepEqual(
        t.trades.map((x) => ({ tradeId: x.tradeId, makerOrderId: x.makerOrderId, takerOrderId: x.takerOrderId, buyerUserId: x.buyerUserId, sellerUserId: x.sellerUserId, price: x.price.toString(), quantity: x.quantity.toString(), quoteAmount: x.quoteAmount.toString() })),
        ro.trades.map((x) => ({ tradeId: x.tradeId, makerOrderId: x.makerOrderId, takerOrderId: x.takerOrderId, buyerUserId: x.buyerUserId, sellerUserId: x.sellerUserId, price: x.price.toString(), quantity: x.quantity.toString(), quoteAmount: x.quoteAmount.toString() })),
        `${context}: trades differ`);

      assert.equal(t.transactionSeq, ro.transactionSeq, `${context}: transaction sequence`);
      assert.equal(t.acceptedOrder?.orderId ?? null, ro.orderId, `${context}: accepted order id`);
      assert.equal(t.executedQty, ro.executedQty, `${context}: executed quantity`);
      assert.equal(t.restingQty, ro.restingQty, `${context}: resting quantity`);
      assert.equal(t.overReservationRefund, ro.refund, `${context}: refund`);
      assert.deepEqual([...t.createdAccounts], ro.createdAccount === null ? [] : [ro.createdAccount], `${context}: created accounts`);

      stats.fills += t.trades.length;
      if (t.trades.length > 1) stats.sweeps++;
      if (t.kind === "cancel") stats.cancellations++;
      if (t.overReservationRefund > 0n) stats.refunds++;
      if (t.trades.some((x) => x.buyerUserId === x.sellerUserId)) stats.selfTrades++;
    }

    // 3. Full state, after every single command.
    const divergences = compare(e, r, users);
    if (divergences.length > 0) {
      assert.fail(`${context}: ${divergences.length} divergence(s)\n` +
        divergences.slice(0, 5).map((d) => `  ${d.what}\n    engine:    ${d.engine}\n    reference: ${d.reference}`).join("\n"));
    }

    // The engine's own invariants must also hold - a weaker check than the
    // comparison, but it localises a failure to one side.
    assert.deepEqual(e.checkInvariants(), [], `${context}: engine invariants`);
  }

  return stats;
}

// ═══ Workload generation ════════════════════════════════════════
//
// Two kinds. The generators below build every command up front, which is
// reproducible from a seed alone but blind: a cancellation can only name an
// ATTEMPTED placement, and a rejected placement consumes no order id, so some
// targets never existed. That is deliberate - it drives UNKNOWN_ORDER and
// NOT_ORDER_OWNER hard - but it means genuine cancellations are incidental.
// The feedback-driven driver at the end of this file fixes that by deciding
// each command from the reference's own view of what is active.


function xorshift(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
}

interface WorkloadShape {
  readonly users: number;
  readonly commands: number;
  /** Narrow prices cross often; wide prices rest. */
  readonly priceSpread: number;
  readonly cancelRate: number;
  readonly invalidRate: number;
  /** Small funding forces INSUFFICIENT_BALANCE; large funding lets trades run. */
  readonly funding: "thin" | "normal" | "rich";
}

function generate(seed: number, shape: WorkloadShape): { commands: Command[]; users: number[] } {
  const rnd = xorshift(seed);
  const users = Array.from({ length: shape.users }, (_, i) => i + 1);
  const commands: Command[] = [];
  const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
  const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));

  const fundBtc = shape.funding === "thin" ? btc(0.3) : shape.funding === "normal" ? btc(5) : btc(100);
  const fundUsdt = shape.funding === "thin" ? usdt(30) : shape.funding === "normal" ? usdt(500) : usdt(20_000);
  for (const u of users) {
    commands.push({ kind: "credit", userId: u, asset: "BTC", amount: fundBtc });
    commands.push({ kind: "credit", userId: u, asset: "USDT", amount: fundUsdt });
  }

  // Who owns which order id, so cancellations can target a real owner. The
  // generator knows this because it issued the placements; neither
  // implementation is consulted.
  const owner = new Map<number, number>();
  let placed = 0;
  for (let i = 0; i < shape.commands; i++) {
    const roll = rnd();
    if (roll < shape.invalidRate) {
      // Business-invalid commands the reference also models.
      const which = Math.floor(rnd() * 4);
      if (which === 0) commands.push({ kind: "place", userId: 9_999, side: "buy", price: usdt(100), quantity: btc(0.1) });
      else if (which === 1) commands.push({ kind: "cancel", userId: users[0] as number, orderId: 100_000 + i });
      else if (which === 2) commands.push({ kind: "place", userId: users[0] as number, side: "buy", price: usdt(100) + 1n, quantity: btc(0.1) });
      else commands.push({ kind: "place", userId: users[0] as number, side: "sell", price: usdt(100), quantity: btc(0.1) + 1n });
    } else if (roll < shape.invalidRate + shape.cancelRate && placed > 0) {
      const target = 1 + Math.floor(rnd() * placed);
      // Four times in five, cancel as the real owner, so the cancellation path
      // is exercised rather than the ownership check. The remaining fifth
      // still probes NOT_ORDER_OWNER.
      const asOwner = rnd() < 0.8;
      const who = asOwner
        ? (owner.get(target) ?? (users[0] as number))
        : (users[Math.floor(rnd() * users.length)] as number);
      commands.push({ kind: "cancel", userId: who, orderId: target });
    } else {
      const mid = 100;
      const p = mid + Math.round((rnd() - 0.5) * 2 * shape.priceSpread);
      const who = users[Math.floor(rnd() * users.length)] as number;
      commands.push({
        kind: "place",
        userId: who,
        side: rnd() < 0.5 ? "buy" : "sell",
        price: usdt(p),
        quantity: BigInt(1 + Math.floor(rnd() * 12)) * btc(0.05),
      });
      placed++;
      owner.set(placed, who);
    }
  }
  return { commands, users };
}

// ═══ Deterministic regressions ══════════════════════════════════
//
// Hand-written scenarios kept permanently, including any that a seeded run
// has ever failed on. None has failed yet; the list is the place they go.

describe("Differential: deterministic scenarios", () => {
  const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
  const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));

  const scenarios: Array<{ name: string; commands: Command[] }> = [
    {
      name: "a buy sweeping three ask levels, with an over-reservation refund",
      commands: [
        { kind: "credit", userId: 1, asset: "USDT", amount: usdt(10_000) },
        { kind: "credit", userId: 2, asset: "BTC", amount: btc(10) },
        { kind: "credit", userId: 3, asset: "BTC", amount: btc(10) },
        { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(1) },
        { kind: "place", userId: 2, side: "sell", price: usdt(101), quantity: btc(1) },
        { kind: "place", userId: 3, side: "sell", price: usdt(102), quantity: btc(2) },
        { kind: "place", userId: 1, side: "buy", price: usdt(105), quantity: btc(3.5) },
      ],
    },
    {
      name: "self-trade with a resting remainder",
      commands: [
        { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000) },
        { kind: "credit", userId: 1, asset: "BTC", amount: btc(2) },
        { kind: "place", userId: 1, side: "sell", price: usdt(90), quantity: btc(2) },
        { kind: "place", userId: 1, side: "buy", price: usdt(110), quantity: btc(5) },
      ],
    },
    {
      name: "two asks at one price, the head cancelled, then a buy taking 1.5",
      commands: [
        { kind: "credit", userId: 1, asset: "BTC", amount: btc(5) },
        { kind: "credit", userId: 2, asset: "BTC", amount: btc(5) },
        { kind: "credit", userId: 3, asset: "USDT", amount: usdt(5_000) },
        { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(1) },
        { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(1) },
        { kind: "cancel", userId: 1, orderId: 1 },
        { kind: "place", userId: 3, side: "buy", price: usdt(100), quantity: btc(1.5) },
      ],
    },
    {
      name: "one account's two asks at adjacent prices, both filled by one buy",
      commands: [
        { kind: "credit", userId: 1, asset: "BTC", amount: btc(5) },
        { kind: "credit", userId: 2, asset: "USDT", amount: usdt(5_000) },
        { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(1) },
        { kind: "place", userId: 1, side: "sell", price: usdt(101), quantity: btc(1) },
        { kind: "place", userId: 2, side: "buy", price: usdt(101), quantity: btc(2) },
      ],
    },
    {
      name: "a buy partly filled, its remainder cancelled, then a lower buy placed",
      commands: [
        { kind: "credit", userId: 1, asset: "BTC", amount: btc(1) },
        { kind: "credit", userId: 2, asset: "USDT", amount: usdt(1_000) },
        { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(0.5) },
        { kind: "place", userId: 2, side: "buy", price: usdt(100), quantity: btc(2) },
        { kind: "cancel", userId: 2, orderId: 2 },
        { kind: "place", userId: 2, side: "buy", price: usdt(99), quantity: btc(1) },
      ],
    },
    {
      name: "a sell at 90 executing against a resting bid at 100",
      commands: [
        { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000) },
        { kind: "credit", userId: 2, asset: "BTC", amount: btc(5) },
        { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(1) },
        { kind: "place", userId: 2, side: "sell", price: usdt(90), quantity: btc(1) },
      ],
    },
  ];

  for (const s of scenarios) {
    test(`D: ${s.name}`, () => {
      const stats = runWorkload(s.commands, [1, 2, 3], s.name);
      assert.ok(stats.accepted > 0, "the scenario must do something");
    });
  }
});

// ═══ Randomized, multiple seeds and shapes ══════════════════════

describe("Differential: randomized workloads", () => {
  const shapes: Array<{ label: string; shape: WorkloadShape }> = [
    { label: "crossing-heavy", shape: { users: 4, commands: 400, priceSpread: 1, cancelRate: 0.1, invalidRate: 0.05, funding: "rich" } },
    { label: "resting-heavy", shape: { users: 5, commands: 400, priceSpread: 12, cancelRate: 0.1, invalidRate: 0.05, funding: "rich" } },
    { label: "cancel-heavy", shape: { users: 3, commands: 400, priceSpread: 5, cancelRate: 0.45, invalidRate: 0.05, funding: "normal" } },
    { label: "thin-balances", shape: { users: 3, commands: 400, priceSpread: 3, cancelRate: 0.1, invalidRate: 0.1, funding: "thin" } },
    { label: "two-users-self-trade", shape: { users: 2, commands: 400, priceSpread: 2, cancelRate: 0.15, invalidRate: 0.05, funding: "rich" } },
  ];
  const seeds = [0xC0FFEE, 0xBADF00D, 0x5EED, 0x1337, 0xFACADE];

  const totals: RunStats = {
    commands: 0, accepted: 0, rejected: 0, fills: 0, sweeps: 0,
    cancellations: 0, selfTrades: 0, invalid: 0, refunds: 0, rejectionCodes: {},
  };

  for (const { label, shape } of shapes) {
    for (const seed of seeds) {
      test(`D: ${label}, seed 0x${seed.toString(16)}`, () => {
        const { commands, users } = generate(seed, shape);
        const s = runWorkload(commands, users, `${label}/0x${seed.toString(16)}`);
        totals.commands += s.commands; totals.accepted += s.accepted; totals.rejected += s.rejected;
        totals.fills += s.fills; totals.sweeps += s.sweeps; totals.cancellations += s.cancellations;
        totals.selfTrades += s.selfTrades; totals.invalid += s.invalid; totals.refunds += s.refunds;
        for (const [k, v] of Object.entries(s.rejectionCodes)) totals.rejectionCodes[k] = (totals.rejectionCodes[k] ?? 0) + v;
      });
    }
  }

  test("D: the workloads actually exercised what they claim to", () => {
    // Runs in declaration order after the tests above, so the totals are in.
    assert.ok(totals.commands > 8_000, `commands: ${totals.commands}`);
    assert.ok(totals.fills > 500, `fills: ${totals.fills}`);
    assert.ok(totals.sweeps > 100, `multi-maker sweeps: ${totals.sweeps}`);
    // Observed 279 at these seeds; the floor guards against regression rather
    // than being fitted to the figure.
    assert.ok(totals.cancellations > 200, `cancellations: ${totals.cancellations}`);
    assert.ok(totals.selfTrades > 20, `self-trades: ${totals.selfTrades}`);
    assert.ok(totals.invalid > 100, `invalid commands: ${totals.invalid}`);
    assert.ok(totals.refunds > 50, `over-reservation refunds: ${totals.refunds}`);
    console.log(`#       differential: ${totals.commands} commands, ${totals.accepted} accepted, ${totals.fills} fills, ${totals.sweeps} sweeps, ${totals.cancellations} cancels, ${totals.selfTrades} self-trades, ${totals.refunds} refunds, ${totals.rejected} rejected ${JSON.stringify(totals.rejectionCodes)}`);
  });
});

// ═══ Feedback-driven workload ═══════════════════════════════════
//
// The generators above build every command up front, so a cancellation can
// only name an ATTEMPTED placement - and a rejected placement consumes no
// order id, so some targets never existed. That is useful (it exercises
// UNKNOWN_ORDER and NOT_ORDER_OWNER heavily) but it means genuine
// cancellations are a by-product rather than the point.
//
// This driver decides each command as it goes, from a model it maintains
// itself. It learns which order ids exist by watching the REFERENCE's
// outcomes - the independent side - and never takes a financial value from
// either implementation: it chooses WHICH command to issue, never what the
// result should be. The comparison remains the only oracle.

interface ActiveOrderView { orderId: number; userId: number; openQty: bigint }

class WorkloadDriver {
  readonly #rnd: () => number;
  readonly #users: readonly number[];
  /** Order ids this driver has seen accepted, with their owner. */
  readonly #known = new Map<number, number>();

  public constructor(seed: number, users: readonly number[]) {
    this.#rnd = xorshift(seed);
    this.#users = users;
  }

  public learn(orderId: number, userId: number): void { this.#known.set(orderId, userId); }

  /** Next command, given the reference's view of what is currently active. */
  public next(active: readonly ActiveOrderView[]): Command {
    const roll = this.#rnd();
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(this.#rnd() * xs.length)] as T;

    // Cancel a CONFIRMED active order, as its real owner.
    if (roll < 0.3 && active.length > 0) {
      const target = pick(active);
      return { kind: "cancel", userId: target.userId, orderId: target.orderId };
    }
    // Deliberately cancel as the wrong owner, to keep that path exercised.
    if (roll < 0.35 && active.length > 0) {
      const target = pick(active);
      const other = this.#users.find((u) => u !== target.userId) ?? target.userId;
      return { kind: "cancel", userId: other, orderId: target.orderId };
    }
    // A taker sized to consume a known share of the resting depth, so sweeps
    // happen on purpose rather than by chance.
    if (roll < 0.6 && active.length > 0) {
      const side: Side = this.#rnd() < 0.5 ? "buy" : "sell";
      const depth = active.reduce((a, o) => a + o.openQty, 0n);
      const share = depth / BigInt(1 + Math.floor(this.#rnd() * 3));
      const lots = share / BigInt(Math.round(0.05 * 1e8));
      const qty = (lots > 0n ? lots : 1n) * BigInt(Math.round(0.05 * 1e8));
      return {
        kind: "place", userId: pick(this.#users), side,
        price: BigInt(Math.round((side === "buy" ? 104 : 96) * 1e6)),
        quantity: qty > BigInt(Math.round(3 * 1e8)) ? BigInt(Math.round(3 * 1e8)) : qty,
      };
    }
    // Otherwise rest something.
    const side: Side = this.#rnd() < 0.5 ? "buy" : "sell";
    return {
      kind: "place", userId: pick(this.#users), side,
      price: BigInt(Math.round((98 + Math.floor(this.#rnd() * 5)) * 1e6)),
      quantity: BigInt(1 + Math.floor(this.#rnd() * 8)) * BigInt(Math.round(0.05 * 1e8)),
    };
  }
}

function runDriven(seed: number, steps: number, label: string): RunStats {
  const e = new ExchangeEngine(MARKET_INPUT);
  const r = new ReferenceExchange(REF_MARKET);
  const users = [1, 2, 3, 4];
  const stats: RunStats = {
    commands: 0, accepted: 0, rejected: 0, fills: 0, sweeps: 0,
    cancellations: 0, selfTrades: 0, invalid: 0, refunds: 0, rejectionCodes: {},
  };

  const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
  const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));
  const issue = (c: Command): void => {
    const raw = c.kind === "credit"
      ? { kind: "credit", userId: c.userId, asset: c.asset, amount: c.amount.toString() }
      : c.kind === "place"
        ? { kind: "place", userId: c.userId, side: c.side, price: c.price.toString(), quantity: c.quantity.toString() }
        : { kind: "cancel", userId: c.userId, orderId: c.orderId };
    const eo = c.kind === "credit" ? e.executeAdmin(raw) : e.execute(raw);
    const ro = c.kind === "credit" ? r.credit(c.userId, c.asset, c.amount)
      : c.kind === "place" ? r.place(c.userId, c.side, c.price, c.quantity)
      : r.cancel(c.userId, c.orderId);
    const context = `${label} command ${stats.commands} ${JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`;

    assert.equal(eo.ok, ro.ok,
      `${context}: engine ${eo.ok ? "accepted" : `rejected (${eo.code})`}, reference ${ro.ok ? "accepted" : `rejected (${ro.code})`}`);
    stats.commands++;
    if (!eo.ok) {
      stats.rejected++;
      if (!ro.ok) { stats.rejectionCodes[ro.code] = (stats.rejectionCodes[ro.code] ?? 0) + 1; stats.invalid++; }
    } else if (ro.ok) {
      stats.accepted++;
      stats.fills += eo.transaction.trades.length;
      if (eo.transaction.trades.length > 1) stats.sweeps++;
      if (eo.transaction.kind === "cancel") stats.cancellations++;
      if (eo.transaction.overReservationRefund > 0n) stats.refunds++;
      if (eo.transaction.trades.some((x) => x.buyerUserId === x.sellerUserId)) stats.selfTrades++;
      if (ro.orderId !== null) driver.learn(ro.orderId, c.kind === "place" ? c.userId : 0);
    }
    const divergences = compare(e, r, users);
    if (divergences.length > 0) {
      assert.fail(`${context}: ${divergences.length} divergence(s)\n` +
        divergences.slice(0, 5).map((d) => `  ${d.what}\n    engine:    ${d.engine}\n    reference: ${d.reference}`).join("\n"));
    }
    assert.deepEqual(e.checkInvariants(), [], `${context}: engine invariants`);
  };

  const driver = new WorkloadDriver(seed, users);
  for (const u of users) {
    issue({ kind: "credit", userId: u, asset: "BTC", amount: btc(200) });
    issue({ kind: "credit", userId: u, asset: "USDT", amount: usdt(40_000) });
  }

  for (let i = 0; i < steps; i++) {
    // The reference's own view of what is active. Production is not consulted.
    const active: ActiveOrderView[] = r.allOrders()
      .filter((o) => o.openQty > 0n)
      .map((o) => ({ orderId: o.orderId, userId: o.userId, openQty: o.openQty }));
    issue(driver.next(active));
  }
  return stats;
}

describe("Differential: feedback-driven workload", () => {
  const seeds = [0xD21E1, 0xA11CE, 0x0B0B];
  const totals = { commands: 0, cancellations: 0, fills: 0, sweeps: 0, selfTrades: 0, refunds: 0 };

  for (const seed of seeds) {
    test(`D: driven workload, seed 0x${seed.toString(16)}`, () => {
      const s = runDriven(seed, 500, `driven/0x${seed.toString(16)}`);
      totals.commands += s.commands; totals.cancellations += s.cancellations;
      totals.fills += s.fills; totals.sweeps += s.sweeps;
      totals.selfTrades += s.selfTrades; totals.refunds += s.refunds;
    });
  }

  test("D: the driven workload cancelled confirmed active orders", () => {
    assert.ok(totals.cancellations > 300, `cancellations: ${totals.cancellations}`);
    assert.ok(totals.sweeps > 100, `sweeps: ${totals.sweeps}`);
    console.log(`#       driven: ${totals.commands} commands, ${totals.cancellations} cancellations, ${totals.fills} fills, ${totals.sweeps} sweeps, ${totals.selfTrades} self-trades, ${totals.refunds} refunds`);
  });
});
