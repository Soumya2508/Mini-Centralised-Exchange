/**
 * Semantic validation of a recorded decision.
 *
 * The live Planner is a trusted producer: it computed the transaction, so its
 * internal agreement is a consequence of the code that made it. Recovery is
 * not in that position. It interprets bytes, and a CRC proves only that those
 * bytes are the ones that were written - not that they were written by this
 * engine, nor that they describe anything coherent. **CRC is corruption
 * detection, not authentication against deliberate tampering.**
 *
 * So recovery checks the persisted CONTRACT: that the record's identity, user
 * and authority domain agree with the transaction they label, that each
 * transaction kind touches only the components it is permitted to touch, and
 * that the recorded execution is internally consistent with the state it is
 * being applied to.
 *
 * What this deliberately does NOT do is re-run matching or choose makers
 * again. It never asks "is this the maker the engine should have picked"; it
 * asks "do the recorded fills agree with the orders they claim to have
 * filled". Re-deciding would reintroduce exactly the historical-rewriting
 * problem that resolved-result logging exists to avoid.
 */

import { isPriceAligned, settle, type Market } from "../domain/units.js";
import type { ResolvedTransaction } from "../engine/Planner.js";
import type { OrderRecord } from "../state/OrderStore.js";
import type { BalanceView, UserId } from "../state/Accounts.js";

import type { AcceptedRecord, RejectedRecord } from "./codec.js";

/** What recovery can read about the state a record is about to be applied to. */
export interface StateView {
  orderOf(orderId: number): OrderRecord | undefined;
  balanceOf(userId: UserId, asset: string): BalanceView;
  supplyOf(asset: string): bigint;
  knownAccounts(): readonly UserId[];
}

const SEP = "\u0000";

/**
 * Returns null when the record is coherent, or the first discrepancy found.
 */
/**
 * Check a rejection record's namespace and identity.
 *
 * A rejection carries no transaction, so there is nothing to cross-check it
 * against - but its scoped key is reconstructed from (domain, userId, key) at
 * recovery, and a record whose identity names a different user or kind would
 * restore the decision under the wrong key entirely.
 */
export function checkRejectionSemantics(record: RejectedRecord): string | null {
  const parts = record.identity.split(SEP);
  const kind = parts[0];
  if (kind !== "place" && kind !== "cancel" && kind !== "credit") {
    return `the rejection's identity names an unknown command kind ${JSON.stringify(String(kind))}`;
  }
  const expectedDomain = kind === "credit" ? "admin" : "trading";
  if (record.domain !== expectedDomain) {
    return `a rejected ${kind} belongs to the ${expectedDomain} domain, but the record claims ${record.domain}`;
  }
  if (parts[1] !== String(record.userId)) {
    return `the rejection's identity names user ${String(parts[1])} but the record's user is ${record.userId}`;
  }
  const expectedFields = kind === "place" ? 5 : kind === "cancel" ? 3 : 4;
  if (parts.length !== expectedFields) {
    return `a rejected ${kind} identity has ${expectedFields} fields, not ${parts.length}`;
  }
  return null;
}

export function checkRecordSemantics(
  market: Market,
  record: AcceptedRecord,
  state: StateView,
): string | null {
  const t = record.transaction;

  // ── 1. The record's labels must agree with the transaction ──
  if (t.userId !== record.userId) {
    return `record user ${record.userId} disagrees with the transaction's user ${t.userId}`;
  }
  const expectedDomain = t.kind === "credit" ? "admin" : "trading";
  if (record.domain !== expectedDomain) {
    return `a ${t.kind} transaction belongs to the ${expectedDomain} domain, but the record claims ${record.domain}`;
  }

  const parts = record.identity.split(SEP);
  if (parts[0] !== t.kind) {
    return `the recorded identity names a ${String(parts[0])} command but the transaction is a ${t.kind}`;
  }
  if (parts[1] !== String(t.userId)) {
    return `the recorded identity names user ${String(parts[1])} but the transaction's user is ${t.userId}`;
  }

  // ── 2. Each kind may touch only its own components ──
  const permitted = checkPermittedComponents(t);
  if (permitted !== null) return permitted;

  // ── 3. The identity must describe the command that produced this result ──
  switch (t.kind) {
    case "credit": return checkCredit(record, parts, state);
    case "place": return checkPlace(market, record, parts, state);
    case "cancel": return checkCancel(market, record, parts, state);
  }
}

/**
 * The component changes each transaction kind is allowed to carry.
 *
 * Verified against the engine rather than assumed: a credit produces exactly
 * one balance update, one supply update and possibly an account creation, and
 * touches no order or book state; a placement carries an accepted order, book
 * operations, and never a supply update or an account creation; a
 * cancellation carries exactly one order update, a book removal, and nothing
 * else.
 *
 * This is what stops a credit smuggling in order mutations, or a trade
 * carrying a supply change that conservation checks would then treat as
 * legitimate issuance.
 */
function checkPermittedComponents(t: ResolvedTransaction): string | null {
  if (t.kind === "credit") {
    if (t.orderUpdates.length > 0) return `a credit carries ${t.orderUpdates.length} order update(s); it may carry none`;
    if (t.bookOperations.length > 0) return `a credit carries ${t.bookOperations.length} book operation(s); it may carry none`;
    if (t.trades.length > 0) return `a credit carries ${t.trades.length} trade(s); it may carry none`;
    if (t.supplyUpdates.length !== 1) return `a credit must carry exactly one supply update, not ${t.supplyUpdates.length}`;
    if (t.balanceUpdates.length !== 1) return `a credit must carry exactly one balance update, not ${t.balanceUpdates.length}`;
    return null;
  }

  // Trading never issues or destroys supply, and never creates an account:
  // an account with no balance cannot reserve anything, so it cannot place.
  if (t.supplyUpdates.length > 0) {
    return `a ${t.kind} carries ${t.supplyUpdates.length} supply update(s); only an administrative credit may change supply`;
  }
  if (t.createdAccounts.length > 0) {
    return `a ${t.kind} claims to have created ${t.createdAccounts.length} account(s); only a credit may create one`;
  }

  if (t.kind === "cancel") {
    if (t.trades.length > 0) return `a cancellation carries ${t.trades.length} trade(s); it may carry none`;
    if (t.orderUpdates.length !== 1) return `a cancellation must update exactly one order, not ${t.orderUpdates.length}`;
    if (t.bookOperations.length > 1) return `a cancellation may touch the book once, not ${t.bookOperations.length} times`;
  }
  return null;
}

/** identity: credit \u0000 userId \u0000 asset \u0000 amount */
function checkCredit(record: AcceptedRecord, parts: readonly string[], state: StateView): string | null {
  const t = record.transaction;
  if (parts.length !== 4) return `a credit identity has four fields, not ${parts.length}`;
  const asset = parts[2] as string;
  const amountText = parts[3] as string;

  const balance = t.balanceUpdates[0];
  const supply = t.supplyUpdates[0];
  if (balance === undefined || supply === undefined) return "a credit must carry one balance and one supply update";

  if (balance.asset !== asset) return `the identity credits ${asset} but the balance update is for ${balance.asset}`;
  if (supply.asset !== asset) return `the identity credits ${asset} but the supply update is for ${supply.asset}`;
  if (balance.userId !== t.userId) return `the credit's balance update is for user ${balance.userId}, not ${t.userId}`;

  let amount: bigint;
  try { amount = BigInt(amountText); } catch { return `the credit identity's amount ${JSON.stringify(amountText)} is not an integer`; }
  if (amount <= 0n) return `a credit amount must be positive, got ${amount}`;

  // The amount in the identity must be exactly the change the record makes,
  // to both the account and the asset's supply.
  const before = state.balanceOf(t.userId, asset);
  const balanceDelta = (balance.availableAfter + balance.lockedAfter) - (before.available + before.locked);
  if (balanceDelta !== amount) {
    return `the identity credits ${amount} but the record moves the balance by ${balanceDelta}`;
  }
  if (balance.lockedAfter !== before.locked) {
    return `a credit must not change locked funds: ${before.locked} became ${balance.lockedAfter}`;
  }
  const supplyDelta = supply.supplyAfter - state.supplyOf(asset);
  if (supplyDelta !== amount) {
    return `the identity credits ${amount} but supply moves by ${supplyDelta}`;
  }

  // An account is created exactly when it did not exist.
  const existed = state.knownAccounts().includes(t.userId);
  if (existed && t.createdAccounts.length > 0) {
    return `the record claims to create account ${t.userId}, which already exists`;
  }
  if (!existed && (t.createdAccounts.length !== 1 || t.createdAccounts[0] !== t.userId)) {
    return `crediting the new account ${t.userId} must record its creation`;
  }
  return null;
}

/** identity: place \u0000 userId \u0000 side \u0000 price \u0000 quantity */
function checkPlace(market: Market, record: AcceptedRecord, parts: readonly string[], state: StateView): string | null {
  const t = record.transaction;
  if (parts.length !== 5) return `a place identity has five fields, not ${parts.length}`;
  const order = t.acceptedOrder;
  if (order === null) return "a place transaction must carry its accepted order";

  // ── The accepted order must be the order the identity asked for ──
  if (parts[2] !== order.side) return `the identity places a ${String(parts[2])} but the accepted order is a ${order.side}`;
  if (parts[3] !== order.price.toString()) return `the identity's price ${String(parts[3])} is not the accepted order's ${order.price}`;
  if (parts[4] !== order.originalQty.toString()) {
    return `the identity's quantity ${String(parts[4])} is not the accepted order's original ${order.originalQty}`;
  }
  if (order.userId !== t.userId) return `the accepted order belongs to user ${order.userId}, not ${t.userId}`;

  // ── Every fill must agree with the maker it claims ──
  const reductions = new Map<number, bigint>();
  for (const [i, trade] of t.trades.entries()) {
    if (trade.takerOrderId !== order.orderId) {
      return `trade ${i} names taker ${trade.takerOrderId}, which is not the accepted order ${order.orderId}`;
    }
    const maker = state.orderOf(trade.makerOrderId);
    if (maker === undefined) {
      return `trade ${i} names maker order ${trade.makerOrderId}, which does not exist in the state being recovered`;
    }
    if (maker.side === order.side) {
      return `trade ${i} matches two ${order.side} orders; a fill needs opposite sides`;
    }
    // The execution price is the MAKER's. This is the single most
    // consequential field in the record: taker-price execution silently
    // transfers value, and it is invisible to conservation checks.
    if (trade.price !== maker.price) {
      return `trade ${i} executed at ${trade.price} but its maker ${maker.orderId} rests at ${maker.price}`;
    }
    if (!isPriceAligned(market, trade.price)) {
      return `trade ${i} executed at ${trade.price}, which is not tick-aligned`;
    }
    // Buyer and seller must be the owners of the buy and sell orders.
    const buyIsTaker = order.side === "buy";
    const expectedBuyer = buyIsTaker ? order.userId : maker.userId;
    const expectedSeller = buyIsTaker ? maker.userId : order.userId;
    if (trade.buyerUserId !== expectedBuyer || trade.sellerUserId !== expectedSeller) {
      return `trade ${i} names buyer ${trade.buyerUserId}/seller ${trade.sellerUserId}, but the orders belong to `
        + `${expectedBuyer}/${expectedSeller}`;
    }
    if (trade.buyOrderId !== (buyIsTaker ? order.orderId : maker.orderId)
      || trade.sellOrderId !== (buyIsTaker ? maker.orderId : order.orderId)) {
      return `trade ${i} names buy/sell orders ${trade.buyOrderId}/${trade.sellOrderId}, which are not the taker/maker pair`;
    }
    if (trade.quantity > maker.openQty) {
      return `trade ${i} fills ${trade.quantity} from maker ${maker.orderId}, which has only ${maker.openQty} open`;
    }
    if (trade.quoteAmount !== settle(market, trade.price, trade.quantity)) {
      return `trade ${i}'s settlement ${trade.quoteAmount} is not settle(${trade.price}, ${trade.quantity})`;
    }
    reductions.set(trade.makerOrderId, (reductions.get(trade.makerOrderId) ?? 0n) + trade.quantity);
  }

  // ── Every trade must respect the taker's own limit ──
  //
  // Execution happens at the maker's price, which is checked above. That the
  // maker's price is ACCEPTABLE to the taker is a separate property: a buy must
  // not execute above its limit, nor a sell below it. Without this a recorded
  // fill could pay more than the taker ever agreed to while every other check
  // passed.
  for (const [i, trade] of t.trades.entries()) {
    if (order.side === "buy" && trade.price > order.price) {
      return `trade ${i} executed at ${trade.price}, above the buy order's limit of ${order.price}`;
    }
    if (order.side === "sell" && trade.price < order.price) {
      return `trade ${i} executed at ${trade.price}, below the sell order's limit of ${order.price}`;
    }
  }

  // ── Each maker's recorded new state must be its old state minus the fills ──
  for (const update of t.orderUpdates) {
    const maker = state.orderOf(update.orderId);
    if (maker === undefined) {
      return `order update names order ${update.orderId}, which does not exist in the state being recovered`;
    }
    const filled = reductions.get(update.orderId);
    if (filled === undefined) {
      return `order ${update.orderId} is updated by a placement that recorded no fill against it`;
    }
    if (update.executedQty !== maker.executedQty + filled) {
      return `order ${update.orderId} records executed ${update.executedQty}, but ${maker.executedQty} + ${filled} is `
        + `${maker.executedQty + filled}`;
    }
    if (update.openQty !== maker.openQty - filled) {
      return `order ${update.orderId} records open ${update.openQty}, but ${maker.openQty} - ${filled} is ${maker.openQty - filled}`;
    }
    if (update.cancelledQty !== maker.cancelledQty) {
      return `a fill must not cancel quantity: order ${update.orderId} went from ${maker.cancelledQty} to ${update.cancelledQty}`;
    }
  }
  // Every maker that was filled must also have been updated. A Set, not a
  // repeated .some() over the update array: with a 64-maker sweep that was a
  // quadratic scan for no reason.
  const updated = new Set(t.orderUpdates.map((u) => u.orderId));
  for (const [orderId] of reductions) {
    if (!updated.has(orderId)) {
      return `maker ${orderId} was filled but its resulting state was not recorded`;
    }
  }

  // ── The recorded balances must equal what the recorded execution implies ──
  return checkPlacementSettlement(market, t, order, state);
}

/** available and locked deltas for one (user, asset). */
interface Delta { available: bigint; locked: bigint }

/**
 * Derive the expected balance changes from the recorded execution, and require
 * the recorded absolute balances to match them exactly.
 *
 * Conservation is not enough. Moving part of a seller's proceeds to an
 * unrelated account conserves every asset while being entirely wrong, and the
 * engine's own conservation check would pass it. What makes a settlement
 * correct is WHO was debited and credited, by how much - so the expectation is
 * computed per affected account from the trades, the reservation and the
 * refund, and anything the record touches beyond that set is unauthorised.
 *
 * Nothing here chooses makers or re-runs matching: the trades are taken as
 * recorded, and only their monetary consequences are derived.
 */
function checkPlacementSettlement(
  market: Market, t: ResolvedTransaction, order: OrderRecord, state: StateView,
): string | null {
  const expected = new Map<string, Delta>();
  const key = (userId: UserId, asset: string): string => `${userId}|${asset}`;
  const bump = (userId: UserId, asset: string, available: bigint, locked: bigint): void => {
    const k = key(userId, asset);
    const d = expected.get(k) ?? { available: 0n, locked: 0n };
    d.available += available;
    d.locked += locked;
    expected.set(k, d);
  };

  const takerBuys = order.side === "buy";
  const quote = market.quote;
  const base = market.base;

  // 1. Upfront reservation: available -> locked, at the taker's own limit.
  const reserved = takerBuys ? settle(market, order.price, order.originalQty) : order.originalQty;
  bump(order.userId, takerBuys ? quote : base, -reserved, reserved);

  // 2. Each fill, at the maker's price. The buyer's quote leaves LOCKED and
  //    the seller's base leaves LOCKED, because both were reserved; what each
  //    receives arrives in AVAILABLE.
  let executedQuote = 0n;
  for (const trade of t.trades) {
    executedQuote += trade.quoteAmount;
    bump(trade.buyerUserId, quote, 0n, -trade.quoteAmount);
    bump(trade.buyerUserId, base, trade.quantity, 0n);
    bump(trade.sellerUserId, base, 0n, -trade.quantity);
    bump(trade.sellerUserId, quote, trade.quoteAmount, 0n);
  }

  // 3. A buy taker that reserved at its limit and executed below it gets the
  //    difference back: locked -> available. A sell taker has over-reserved
  //    nothing, so no refund can be legitimate.
  const expectedRefund = takerBuys
    ? settle(market, order.price, t.executedQty) - executedQuote
    : 0n;
  if (t.overReservationRefund !== expectedRefund) {
    return `the recorded refund ${t.overReservationRefund} does not equal the over-reservation `
      + `${expectedRefund} implied by executing ${t.executedQty} at the recorded prices`;
  }
  if (expectedRefund !== 0n) bump(order.userId, quote, expectedRefund, -expectedRefund);

  // ── Compare against what the record claims, account by account ──
  const recorded = new Map<string, { availableAfter: bigint; lockedAfter: bigint }>();
  for (const b of t.balanceUpdates) recorded.set(key(b.userId, b.asset), b);

  for (const [k, delta] of expected) {
    const parts = k.split("|");
    const userId = Number(parts[0]) as UserId;
    const asset = parts[1] as string;
    const before = state.balanceOf(userId, asset);
    const wantAvailable = before.available + delta.available;
    const wantLocked = before.locked + delta.locked;

    if (delta.available === 0n && delta.locked === 0n) continue;   // nets out; see below
    const got = recorded.get(k);
    if (got === undefined) {
      return `the recorded result changes nothing for user ${userId}'s ${asset}, but the execution implies `
        + `available ${delta.available >= 0n ? "+" : ""}${delta.available} and locked `
        + `${delta.locked >= 0n ? "+" : ""}${delta.locked}`;
    }
    if (got.availableAfter !== wantAvailable || got.lockedAfter !== wantLocked) {
      return `user ${userId}'s ${asset} is recorded as available ${got.availableAfter} / locked ${got.lockedAfter}, `
        + `but the recorded execution implies ${wantAvailable} / ${wantLocked}`;
    }
  }

  // Anything the record touches that the execution does not imply is an
  // unauthorised balance change - this is the check that catches proceeds
  // diverted to an unrelated account while conservation still holds.
  for (const [k, got] of recorded) {
    const delta = expected.get(k);
    const parts = k.split("|");
    const userId = Number(parts[0]) as UserId;
    const asset = parts[1] as string;
    const before = state.balanceOf(userId, asset);
    if (delta === undefined) {
      return `the recorded result changes user ${userId}'s ${asset}, which this execution does not affect`;
    }
    if (got.availableAfter !== before.available + delta.available || got.lockedAfter !== before.locked + delta.locked) {
      return `user ${userId}'s ${asset} does not match the recorded execution`;
    }
  }
  return null;
}

/** identity: cancel \u0000 userId \u0000 orderId */
function checkCancel(market: Market, record: AcceptedRecord, parts: readonly string[], state: StateView): string | null {
  const t = record.transaction;
  if (parts.length !== 3) return `a cancel identity has three fields, not ${parts.length}`;
  const update = t.orderUpdates[0];
  if (update === undefined) return "a cancellation must record the resulting order state";

  if (parts[2] !== String(update.orderId)) {
    return `the identity cancels order ${String(parts[2])} but the record updates order ${update.orderId}`;
  }
  const target = state.orderOf(update.orderId);
  if (target === undefined) {
    return `the cancellation targets order ${update.orderId}, which does not exist in the state being recovered`;
  }
  // Ownership: a user may only cancel their own order.
  if (target.userId !== t.userId) {
    return `user ${t.userId} cannot cancel order ${update.orderId}, which belongs to user ${target.userId}`;
  }
  // A cancellation releases exactly the open quantity and fills nothing.
  if (update.cancelledQty !== target.cancelledQty + target.openQty) {
    return `cancelling order ${update.orderId} must release its ${target.openQty} open, but cancelled went from `
      + `${target.cancelledQty} to ${update.cancelledQty}`;
  }
  if (update.openQty !== 0n) {
    return `a cancelled order has nothing open, but order ${update.orderId} records ${update.openQty}`;
  }
  if (update.executedQty !== target.executedQty) {
    return `a cancellation must not execute: order ${update.orderId} went from ${target.executedQty} to ${update.executedQty}`;
  }

  // ── The release goes to the owner, in the right asset and amount ──
  const released = target.side === "buy"
    ? settle(market, target.price, target.openQty)
    : target.openQty;
  const asset = target.side === "buy" ? market.quote : market.base;
  if (released === 0n) {
    if (t.balanceUpdates.length > 0) {
      return `cancelling order ${update.orderId} releases nothing, but the record changes ${t.balanceUpdates.length} balance(s)`;
    }
    return null;
  }
  if (t.balanceUpdates.length !== 1) {
    return `a cancellation releases one reservation, so it changes one balance, not ${t.balanceUpdates.length}`;
  }
  const b = t.balanceUpdates[0] as { userId: UserId; asset: string; availableAfter: bigint; lockedAfter: bigint };
  if (b.userId !== target.userId) {
    return `the release goes to user ${b.userId}, but order ${update.orderId} belongs to user ${target.userId}`;
  }
  if (b.asset !== asset) {
    return `cancelling a ${target.side} releases ${asset}, not ${b.asset}`;
  }
  const before = state.balanceOf(target.userId, asset);
  if (b.availableAfter !== before.available + released || b.lockedAfter !== before.locked - released) {
    return `cancelling order ${update.orderId} must move ${released} ${asset} from locked to available `
      + `(${before.available} / ${before.locked} -> ${before.available + released} / ${before.locked - released}), `
      + `but the record says ${b.availableAfter} / ${b.lockedAfter}`;
  }
  return null;
}
