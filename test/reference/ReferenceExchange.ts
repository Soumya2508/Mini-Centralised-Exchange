/**
 * A deliberately naive exchange, for differential testing.
 *
 * ── Why this exists ─────────────────────────────────────────────
 *
 * The production engine checks itself with invariants the production engine
 * computes, over state the production engine wrote. That catches a great deal,
 * but it cannot catch a misunderstanding shared by the calculation and the
 * check - and review 10 is right that agreement between the two is not an
 * independent oracle.
 *
 * So this is a second implementation, written to be obviously correct rather
 * than efficient, sharing no code with the first. Where they disagree, at
 * least one is wrong, and the disagreement says where to look.
 *
 * ── What is genuinely independent, and what is not ──────────────
 *
 * Independent: the book (a flat array, re-sorted on demand, instead of sorted
 * price arrays with linked FIFO queues and cached totals), the matching loop,
 * the balance bookkeeping (a plain map mutated in place, with no staging, no
 * tokens, no two-phase commit, no overlay), order lifecycle handling, and
 * validation.
 *
 * NOT independent, and worth stating plainly: the settlement formula. The cost
 * of q base units at price p is (p * q) / 10^baseDecimals, and there is no
 * second way to write that which is also correct. This file computes it from
 * the market parameters without importing anything, so a typo would diverge -
 * but an error in the FORMULA ITSELF would be shared. That risk is covered by
 * the hand-calculated settlement tests, not by this.
 *
 * ── Known limitations, stated rather than discovered ───────────
 *
 * 1. **Input-contract validation is not modelled.** The reference takes typed
 *    arguments, so it cannot reject a prototype-polluted object, an accessor
 *    property, a JSON number where a string was required, or an oversized
 *    message. Those are tested against the production path alone
 *    (test/input-contract.test.ts, test/validate.test.ts). The differential
 *    harness therefore feeds both sides structurally well-formed commands and
 *    compares BUSINESS outcomes.
 *
 * 2. **Limits are represented independently, not imported.** maxBalance,
 *    maxSupply, maxQuantity and maxCreditAmount are supplied to the
 *    constructor as separate fields even where two of them coincide, so a
 *    change to either side's understanding of a bound shows up as a
 *    divergence rather than being silently shared. Keeping them separate is
 *    the point; the duplication is deliberate.
 *
 * 3. **Settlement shares its formula** - see the paragraph above.
 *
 * 4. **No concurrency, staging or durability.** The reference mutates in
 *    place and has no notion of a token, a revision or a two-phase commit. It
 *    cannot check anything about those mechanisms; it checks the financial
 *    and lifecycle results they are supposed to produce.
 *
 * Nothing here is imported by production code.
 */

export type Side = "buy" | "sell";
export type OrderStatus = "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED";

export interface RefOrder {
  orderId: number;
  userId: number;
  side: Side;
  price: bigint;
  originalQty: bigint;
  openQty: bigint;
  executedQty: bigint;
  cancelledQty: bigint;
  status: OrderStatus;
  /** Arrival order, used for time priority. Equals orderId here, kept explicit. */
  seq: number;
}

export interface RefTrade {
  tradeId: number;
  makerOrderId: number;
  takerOrderId: number;
  buyerUserId: number;
  sellerUserId: number;
  price: bigint;
  quantity: bigint;
  quoteAmount: bigint;
}

export interface RefAccepted {
  ok: true;
  kind: "credit" | "place" | "cancel";
  transactionSeq: number;
  orderId: number | null;
  trades: RefTrade[];
  executedQty: bigint;
  restingQty: bigint;
  refund: bigint;
  createdAccount: number | null;
}

export interface RefRejected {
  ok: false;
  code: string;
}

export type RefOutcome = RefAccepted | RefRejected;

export interface RefMarket {
  base: string;
  quote: string;
  baseDecimals: number;
  tickSize: bigint;
  lotSize: bigint;
  /** Per (account, asset) ceiling on available + locked. */
  maxBalance: bigint;
  /**
   * Ceiling on total credited supply per asset. Review 11 found this missing:
   * the reference enforced the per-account cap but not the aggregate one, so a
   * workload that credited past it would have diverged without the reference
   * knowing why. Represented here independently rather than imported.
   */
  maxSupply: bigint;
  maxPrice: bigint;
  /** Ceiling on an order quantity. */
  maxQuantity: bigint;
  /**
   * Ceiling on a single credit amount. A separate bound from maxQuantity even
   * where the two happen to coincide - they constrain different commands, and
   * conflating them would hide a change to either.
   */
  maxCreditAmount: bigint;
}

export class ReferenceExchange {
  private readonly m: RefMarket;
  private readonly scale: bigint;
  /** "userId|asset" -> balances. A plain map, mutated in place. */
  private readonly bal = new Map<string, { available: bigint; locked: bigint }>();
  private readonly accounts = new Set<number>();
  private readonly supply = new Map<string, bigint>();
  /** Every order ever accepted, in arrival order. A flat array. */
  private readonly orders: RefOrder[] = [];

  public nextSeq = 1;
  public nextOrderId = 1;
  public nextTradeId = 1;

  public constructor(m: RefMarket) {
    this.m = m;
    this.scale = 10n ** BigInt(m.baseDecimals);
  }

  // ── Settlement. See the header on what this does and does not prove. ──
  private cost(price: bigint, qty: bigint): bigint {
    const product = price * qty;
    if (product % this.scale !== 0n) {
      throw new Error(`reference: settlement is not exact for ${price} x ${qty}`);
    }
    return product / this.scale;
  }

  // ── Balances: read and write directly, no staging of any kind. ──
  private key(userId: number, asset: string): string { return `${userId}|${asset}`; }

  public balance(userId: number, asset: string): { available: bigint; locked: bigint } {
    return this.bal.get(this.key(userId, asset)) ?? { available: 0n, locked: 0n };
  }

  private setBalance(userId: number, asset: string, available: bigint, locked: bigint): void {
    const k = this.key(userId, asset);
    if (available === 0n && locked === 0n) this.bal.delete(k);
    else this.bal.set(k, { available, locked });
  }

  private move(userId: number, asset: string, dAvailable: bigint, dLocked: bigint): void {
    const b = this.balance(userId, asset);
    this.setBalance(userId, asset, b.available + dAvailable, b.locked + dLocked);
  }

  public supplyOf(asset: string): bigint { return this.supply.get(asset) ?? 0n; }
  public knownAccounts(): number[] { return [...this.accounts].sort((a, b) => a - b); }
  public order(orderId: number): RefOrder | undefined { return this.orders.find((o) => o.orderId === orderId); }
  public allOrders(): RefOrder[] { return this.orders.map((o) => ({ ...o })); }

  // ── The book: derived from the array every time it is needed. ──

  /** Open orders on `side`, best price first, then earliest arrival. */
  private restingSorted(side: Side): RefOrder[] {
    return this.orders
      .filter((o) => o.side === side && o.openQty > 0n)
      .sort((a, b) => {
        if (a.price !== b.price) {
          // Buys: highest price first. Sells: lowest first.
          return side === "buy" ? (b.price > a.price ? 1 : -1) : (a.price > b.price ? 1 : -1);
        }
        return a.seq - b.seq;
      });
  }

  public bestBid(): bigint | null { return this.restingSorted("buy")[0]?.price ?? null; }
  public bestAsk(): bigint | null { return this.restingSorted("sell")[0]?.price ?? null; }

  /** Price levels, best first, each with its order ids in time order. */
  public bookLevels(side: Side): Array<{ price: bigint; orderIds: number[]; totalOpen: bigint }> {
    const out: Array<{ price: bigint; orderIds: number[]; totalOpen: bigint }> = [];
    for (const o of this.restingSorted(side)) {
      const last = out[out.length - 1];
      if (last !== undefined && last.price === o.price) {
        last.orderIds.push(o.orderId);
        last.totalOpen += o.openQty;
      } else {
        out.push({ price: o.price, orderIds: [o.orderId], totalOpen: o.openQty });
      }
    }
    return out;
  }

  // ── Commands ──

  public credit(userId: number, asset: string, amount: bigint): RefOutcome {
    if (this.nextSeq >= Number.MAX_SAFE_INTEGER) return { ok: false, code: "COUNTER_EXHAUSTED" };
    if (!Number.isSafeInteger(userId) || userId < 1) return { ok: false, code: "INVALID_USER_ID" };
    if (asset !== this.m.base && asset !== this.m.quote) return { ok: false, code: "UNSUPPORTED_ASSET" };
    if (amount <= 0n) return { ok: false, code: "AMOUNT_NOT_POSITIVE" };
    if (amount > this.m.maxCreditAmount) return { ok: false, code: "AMOUNT_ABOVE_COMMAND_LIMIT" };

    const b = this.balance(userId, asset);
    if (b.available + b.locked + amount > this.m.maxBalance) return { ok: false, code: "BALANCE_LIMIT_EXCEEDED" };
    if (this.supplyOf(asset) + amount > this.m.maxSupply) return { ok: false, code: "SUPPLY_LIMIT_EXCEEDED" };

    const created = this.accounts.has(userId) ? null : userId;
    this.accounts.add(userId);
    this.move(userId, asset, amount, 0n);
    this.supply.set(asset, this.supplyOf(asset) + amount);

    return {
      ok: true, kind: "credit", transactionSeq: this.nextSeq++, orderId: null,
      trades: [], executedQty: 0n, restingQty: 0n, refund: 0n, createdAccount: created,
    };
  }

  public place(userId: number, side: Side, price: bigint, quantity: bigint): RefOutcome {
    if (this.nextSeq >= Number.MAX_SAFE_INTEGER) return { ok: false, code: "COUNTER_EXHAUSTED" };
    if (this.nextOrderId + 1 > Number.MAX_SAFE_INTEGER) return { ok: false, code: "COUNTER_EXHAUSTED" };
    if (!Number.isSafeInteger(userId) || userId < 1) return { ok: false, code: "INVALID_USER_ID" };
    if (price <= 0n || price > this.m.maxPrice) return { ok: false, code: "PRICE_OUT_OF_RANGE" };
    if (quantity <= 0n || quantity > this.m.maxQuantity) return { ok: false, code: "QUANTITY_OUT_OF_RANGE" };
    if (price % this.m.tickSize !== 0n) return { ok: false, code: "PRICE_NOT_ALIGNED" };
    if (quantity % this.m.lotSize !== 0n) return { ok: false, code: "QUANTITY_NOT_ALIGNED" };
    if (!this.accounts.has(userId)) return { ok: false, code: "UNKNOWN_ACCOUNT" };

    const spendAsset = side === "buy" ? this.m.quote : this.m.base;
    const reserve = side === "buy" ? this.cost(price, quantity) : quantity;
    if (this.balance(userId, spendAsset).available < reserve) return { ok: false, code: "INSUFFICIENT_BALANCE" };

    // ── Work out the whole result first, so a late rejection changes nothing.
    // The naive way: copy every balance that might move, decide, then publish.
    const draft = new Map<string, { available: bigint; locked: bigint }>();
    const read = (u: number, a: string): { available: bigint; locked: bigint } => {
      const k = this.key(u, a);
      let d = draft.get(k);
      if (d === undefined) { const b = this.balance(u, a); d = { ...b }; draft.set(k, d); }
      return d;
    };
    const adjust = (u: number, a: string, dAvail: bigint, dLock: bigint): void => {
      const d = read(u, a);
      d.available += dAvail; d.locked += dLock;
    };

    adjust(userId, spendAsset, -reserve, reserve);

    const trades: RefTrade[] = [];
    const touched: RefOrder[] = [];
    let remaining = quantity;
    let paid = 0n;
    let tradeId = this.nextTradeId;
    const takerOrderId = this.nextOrderId;

    for (const maker of this.restingSorted(side === "buy" ? "sell" : "buy")) {
      if (remaining === 0n) break;
      const crossesHere = side === "buy" ? maker.price <= price : maker.price >= price;
      if (!crossesHere) break;
      if (tradeId >= Number.MAX_SAFE_INTEGER) return { ok: false, code: "COUNTER_EXHAUSTED" };

      const qty = remaining < maker.openQty ? remaining : maker.openQty;
      const amount = this.cost(maker.price, qty);

      if (side === "buy") {
        adjust(userId, this.m.quote, 0n, -amount);
        adjust(userId, this.m.base, qty, 0n);
        adjust(maker.userId, this.m.base, 0n, -qty);
        adjust(maker.userId, this.m.quote, amount, 0n);
      } else {
        adjust(userId, this.m.base, 0n, -qty);
        adjust(userId, this.m.quote, amount, 0n);
        adjust(maker.userId, this.m.quote, 0n, -amount);
        adjust(maker.userId, this.m.base, qty, 0n);
      }

      trades.push({
        tradeId: tradeId++,
        makerOrderId: maker.orderId,
        takerOrderId,
        buyerUserId: side === "buy" ? userId : maker.userId,
        sellerUserId: side === "buy" ? maker.userId : userId,
        price: maker.price,
        quantity: qty,
        quoteAmount: amount,
      });
      touched.push(maker);
      remaining -= qty;
      paid += amount;
    }

    const executed = quantity - remaining;
    let refund = 0n;
    if (side === "buy" && executed > 0n) {
      refund = this.cost(price, executed) - paid;
      if (refund < 0n) throw new Error("reference: negative refund");
      if (refund > 0n) adjust(userId, this.m.quote, refund, -refund);
    }

    for (const [k, d] of draft) {
      if (d.available < 0n || d.locked < 0n) throw new Error(`reference: negative balance at ${k}`);
      if (d.available + d.locked > this.m.maxBalance) return { ok: false, code: "BALANCE_LIMIT_EXCEEDED" };
    }

    // ── Publish. Only now does anything change. ──
    for (const [k, d] of draft) {
      const sep = k.indexOf("|");
      this.setBalance(Number(k.slice(0, sep)), k.slice(sep + 1), d.available, d.locked);
    }
    // Apply the fills to the makers, in the order they were matched, so a
    // maker hit twice accumulates.
    for (const t of trades) {
      const maker = this.orders.find((o) => o.orderId === t.makerOrderId) as RefOrder;
      maker.openQty -= t.quantity;
      maker.executedQty += t.quantity;
      maker.status = maker.openQty === 0n ? "FILLED" : "PARTIALLY_FILLED";
    }
    void touched;
    this.orders.push({
      orderId: takerOrderId,
      userId, side, price,
      originalQty: quantity,
      openQty: remaining,
      executedQty: executed,
      cancelledQty: 0n,
      status: remaining === 0n ? "FILLED" : executed > 0n ? "PARTIALLY_FILLED" : "OPEN",
      seq: takerOrderId,
    });
    this.nextOrderId++;
    this.nextTradeId = tradeId;

    return {
      ok: true, kind: "place", transactionSeq: this.nextSeq++, orderId: takerOrderId,
      trades, executedQty: executed, restingQty: remaining, refund, createdAccount: null,
    };
  }

  public cancel(userId: number, orderId: number): RefOutcome {
    if (this.nextSeq >= Number.MAX_SAFE_INTEGER) return { ok: false, code: "COUNTER_EXHAUSTED" };
    if (!Number.isSafeInteger(orderId) || orderId < 1) return { ok: false, code: "INVALID_ORDER_ID" };
    const o = this.orders.find((x) => x.orderId === orderId);
    if (o === undefined) return { ok: false, code: "UNKNOWN_ORDER" };
    if (o.userId !== userId) return { ok: false, code: "NOT_ORDER_OWNER" };
    if (o.openQty === 0n) return { ok: false, code: "ORDER_NOT_CANCELLABLE" };

    const asset = o.side === "buy" ? this.m.quote : this.m.base;
    const held = o.side === "buy" ? this.cost(o.price, o.openQty) : o.openQty;
    this.move(userId, asset, held, -held);
    o.cancelledQty += o.openQty;
    o.openQty = 0n;
    o.status = "CANCELLED";

    return {
      ok: true, kind: "cancel", transactionSeq: this.nextSeq++, orderId: null,
      trades: [], executedQty: 0n, restingQty: 0n, refund: 0n, createdAccount: null,
    };
  }
}
