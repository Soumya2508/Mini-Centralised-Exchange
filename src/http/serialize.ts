/**
 * Public representations of financial values.
 *
 * One rule, applied everywhere: **every financial quantity leaves as a decimal
 * string, every identifier as a JSON number.**
 *
 * Financial values are strings because JSON numbers are doubles. A balance of
 * 12345678901234567890 units cannot survive `JSON.parse`, and a client that
 * reads it as a number has already lost the value before it can complain.
 * Identifiers stay numbers because they are bounded well inside the safe
 * integer range and are compared, not arithmetic.
 *
 * Each value is also given in BOTH forms where it helps: `price` as a decimal
 * string for display, `priceUnits` as the exact integer string for anything
 * that must compute. Nothing is rounded on the way out.
 */

import type { Market } from "../domain/units.js";
import type { ResolvedTransaction } from "../engine/Planner.js";
import { formatUnitsToDecimal } from "./decimal.js";

export interface PublicMarket {
  readonly base: string;
  readonly quote: string;
  readonly baseDecimals: number;
  readonly quoteDecimals: number;
  readonly tickSize: string;
  readonly tickSizeUnits: string;
  readonly lotSize: string;
  readonly lotSizeUnits: string;
}

export function publicMarket(market: Market): PublicMarket {
  return {
    base: market.base, quote: market.quote,
    baseDecimals: market.baseDecimals, quoteDecimals: market.quoteDecimals,
    tickSize: formatUnitsToDecimal(market.tickSize, market.quoteDecimals),
    tickSizeUnits: market.tickSize.toString(),
    lotSize: formatUnitsToDecimal(market.lotSize, market.baseDecimals),
    lotSizeUnits: market.lotSize.toString(),
  };
}

export interface PublicOrder {
  readonly orderId: number;
  readonly userId: number;
  readonly side: string;
  readonly price: string;
  readonly priceUnits: string;
  readonly quantity: string;
  readonly quantityUnits: string;
  readonly executedQuantity: string;
  readonly openQuantity: string;
  readonly cancelledQuantity: string;
  readonly status: string;
}

export function publicOrder(market: Market, o: {
  orderId: number; userId: number; side: string; price: bigint;
  originalQty: bigint; executedQty: bigint; openQty: bigint; cancelledQty: bigint; status: string;
}): PublicOrder {
  const base = (v: bigint): string => formatUnitsToDecimal(v, market.baseDecimals);
  return {
    orderId: o.orderId, userId: o.userId, side: o.side,
    price: formatUnitsToDecimal(o.price, market.quoteDecimals),
    priceUnits: o.price.toString(),
    quantity: base(o.originalQty), quantityUnits: o.originalQty.toString(),
    executedQuantity: base(o.executedQty),
    openQuantity: base(o.openQty),
    cancelledQuantity: base(o.cancelledQty),
    status: o.status,
  };
}

export interface PublicTrade {
  readonly tradeId: number;
  readonly price: string;
  readonly priceUnits: string;
  readonly quantity: string;
  readonly quantityUnits: string;
  readonly quoteAmount: string;
  readonly quoteAmountUnits: string;
  readonly buyerUserId: number;
  readonly sellerUserId: number;
  readonly buyOrderId: number;
  readonly sellOrderId: number;
  readonly makerOrderId: number;
  readonly takerOrderId: number;
}

export function publicTrade(market: Market, t: {
  tradeId: number; price: bigint; quantity: bigint; quoteAmount: bigint;
  buyerUserId: number; sellerUserId: number; buyOrderId: number; sellOrderId: number;
  makerOrderId: number; takerOrderId: number;
}): PublicTrade {
  return {
    tradeId: t.tradeId,
    price: formatUnitsToDecimal(t.price, market.quoteDecimals),
    priceUnits: t.price.toString(),
    quantity: formatUnitsToDecimal(t.quantity, market.baseDecimals),
    quantityUnits: t.quantity.toString(),
    quoteAmount: formatUnitsToDecimal(t.quoteAmount, market.quoteDecimals),
    quoteAmountUnits: t.quoteAmount.toString(),
    buyerUserId: t.buyerUserId, sellerUserId: t.sellerUserId,
    buyOrderId: t.buyOrderId, sellOrderId: t.sellOrderId,
    makerOrderId: t.makerOrderId, takerOrderId: t.takerOrderId,
  };
}

export interface PublicBalance {
  readonly asset: string;
  readonly available: string;
  readonly availableUnits: string;
  readonly locked: string;
  readonly lockedUnits: string;
}

export function publicBalance(
  market: Market, asset: string, available: bigint, locked: bigint,
): PublicBalance {
  const decimals = asset === market.base ? market.baseDecimals : market.quoteDecimals;
  return {
    asset,
    available: formatUnitsToDecimal(available, decimals),
    availableUnits: available.toString(),
    locked: formatUnitsToDecimal(locked, decimals),
    lockedUnits: locked.toString(),
  };
}

/** The full result of an accepted command, as returned to the client. */
export function publicTransaction(market: Market, t: ResolvedTransaction): Record<string, unknown> {
  return {
    transactionSeq: t.transactionSeq,
    order: t.acceptedOrder === null ? null : publicOrder(market, t.acceptedOrder),
    trades: t.trades.map((trade) => publicTrade(market, trade)),
    balanceChanges: t.balanceUpdates.map((b) => ({
      userId: b.userId,
      ...publicBalance(market, b.asset, b.availableAfter, b.lockedAfter),
    })),
    affectedOrders: t.orderUpdates.map((u) => ({
      orderId: u.orderId,
      executedQuantity: formatUnitsToDecimal(u.executedQty, market.baseDecimals),
      openQuantity: formatUnitsToDecimal(u.openQty, market.baseDecimals),
      cancelledQuantity: formatUnitsToDecimal(u.cancelledQty, market.baseDecimals),
      status: u.status,
    })),
  };
}
