/**
 * WAL payload encoding and **validating** decoding.
 *
 * The contract that matters here: a decoded payload is untrusted input that
 * happens to have come from our own disk, and it is never cast into a domain
 * type with a TypeScript assertion. `as ResolvedTransaction` would compile
 * happily and hand the engine a record with a negative quantity, a misaligned
 * price or a status that contradicts its own fill counts. Every field is read,
 * bounded, aligned and cross-checked before anything is reconstructed.
 *
 * Financial values are canonical integer strings, never JSON numbers: a JSON
 * number is an IEEE-754 double and silently rounds above 2^53, so a balance of
 * 10^30 would not survive a round trip.
 */

import {
  isPriceAligned, isQuantityAligned, settle,
  MAX_BALANCE, MAX_PRICE, MAX_QUANTITY, MAX_SUPPLY, snapshotPlainObject,
  type Market, type Side,
} from "../domain/units.js";
import type {
  Counters, ResolvedTransaction, TradeRecord, TransactionKind,
} from "../engine/Planner.js";
import type { BalanceUpdate, SupplyUpdate, UserId } from "../state/Accounts.js";
import type { OrderRecord, OrderStateAfter, OrderStatus } from "../state/OrderStore.js";
import type { BookOperation } from "../state/OrderBook.js";
import { MAX_IDEMPOTENCY_KEY_LENGTH, KEY_PATTERN, type AuthorityDomain } from "../queue/identity.js";

export const PAYLOAD_SCHEMA = 1;
export const WRITER_SEMVER = "1.0.0";

/** Mirrors the engine's own identifier ceiling. */
const MAX_IDENTIFIER = Number.MAX_SAFE_INTEGER;
const CANONICAL_INTEGER = /^(0|-?[1-9][0-9]{0,39})$/;
const MAX_KEYS = 24;

export class WalDecodeError extends Error {
  public constructor(message: string, public readonly path: string) {
    super(`${path}: ${message}`);
    this.name = "WalDecodeError";
  }
}

const fail = (path: string, message: string): never => { throw new WalDecodeError(message, path); };

// ───────────────────────── primitive readers ─────────────────────────

function obj(value: unknown, path: string): Record<string, unknown> {
  const o = snapshotPlainObject(value, MAX_KEYS);
  if (o === null) fail(path, "must be a plain object with data properties only");
  return o as Record<string, unknown>;
}

function exactKeys(o: Record<string, unknown>, expected: readonly string[], path: string): void {
  const actual = Object.keys(o).sort();
  const want = [...expected].sort();
  if (actual.length !== want.length || actual.some((k, i) => k !== want[i])) {
    fail(path, `expected exactly the keys [${want.join(", ")}] but found [${actual.join(", ")}]`);
  }
}

function arr(value: unknown, path: string, maxLength: number): readonly unknown[] {
  if (!Array.isArray(value)) fail(path, "must be an array");
  const a = value as readonly unknown[];
  if (a.length > maxLength) fail(path, `holds ${a.length} entries, above the ${maxLength} permitted`);
  return a;
}

function str(value: unknown, path: string): string {
  if (typeof value !== "string") fail(path, "must be a string");
  return value as string;
}

/** A canonical integer string converted to BigInt, then range-checked. */
function money(value: unknown, path: string, min: bigint, max: bigint): bigint {
  const text = str(value, path);
  if (!CANONICAL_INTEGER.test(text)) {
    fail(path, `must be a canonical integer string (no leading zeros, no "-0", no exponent), got ${JSON.stringify(text)}`);
  }
  const n = BigInt(text);
  if (n < min || n > max) fail(path, `${n} is outside the permitted range ${min}..${max}`);
  return n;
}

function identifier(value: unknown, path: string, min = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    fail(path, "must be a safe integer");
  }
  const n = value as number;
  if (n < min || n > MAX_IDENTIFIER) fail(path, `${n} is outside the permitted range ${min}..${MAX_IDENTIFIER}`);
  return n;
}

function enumOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  const text = str(value, path);
  if (!(allowed as readonly string[]).includes(text)) {
    fail(path, `must be one of [${allowed.join(", ")}], got ${JSON.stringify(text)}`);
  }
  return text as T;
}

const SIDES = ["buy", "sell"] as const;
const STATUSES = ["OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED"] as const;
const KINDS = ["credit", "place", "cancel"] as const;
const DOMAINS = ["trading", "admin"] as const;

// ───────────────────────── domain readers ─────────────────────────

function price(market: Market, value: unknown, path: string): bigint {
  const p = money(value, path, 1n, MAX_PRICE);
  if (!isPriceAligned(market, p)) fail(path, `${p} is not a multiple of tickSize ${market.tickSize}`);
  return p;
}

function quantity(market: Market, value: unknown, path: string, min: bigint): bigint {
  const q = money(value, path, min, MAX_QUANTITY);
  if (!isQuantityAligned(market, q)) fail(path, `${q} is not a multiple of lotSize ${market.lotSize}`);
  return q;
}

function asset(market: Market, value: unknown, path: string): string {
  const a = str(value, path);
  if (a !== market.base && a !== market.quote) {
    fail(path, `${JSON.stringify(a)} is not an asset of this market (${market.base}/${market.quote})`);
  }
  return a;
}

/** Status must agree with the quantities, exactly as the schema CHECK does. */
function assertStatusAgrees(
  path: string, status: OrderStatus,
  originalQty: bigint, executedQty: bigint, openQty: bigint, cancelledQty: bigint,
): void {
  if (originalQty !== executedQty + cancelledQty + openQty) {
    fail(path, `quantity identity violated: ${originalQty} != ${executedQty} + ${cancelledQty} + ${openQty}`);
  }
  const agrees =
    status === "OPEN" ? openQty === originalQty && executedQty === 0n && cancelledQty === 0n
    : status === "PARTIALLY_FILLED" ? openQty > 0n && executedQty > 0n && cancelledQty === 0n
    : status === "FILLED" ? openQty === 0n && executedQty === originalQty && cancelledQty === 0n
    : openQty === 0n && cancelledQty > 0n;
  if (!agrees) {
    fail(path, `status ${status} contradicts original=${originalQty} executed=${executedQty} open=${openQty} cancelled=${cancelledQty}`);
  }
}

function readOrderRecord(market: Market, value: unknown, path: string): OrderRecord {
  const o = obj(value, path);
  exactKeys(o, ["orderId", "userId", "side", "price", "originalQty", "executedQty", "openQty", "cancelledQty", "status"], path);
  const originalQty = quantity(market, o["originalQty"], `${path}.originalQty`, 1n);
  const executedQty = quantity(market, o["executedQty"], `${path}.executedQty`, 0n);
  const openQty = quantity(market, o["openQty"], `${path}.openQty`, 0n);
  const cancelledQty = quantity(market, o["cancelledQty"], `${path}.cancelledQty`, 0n);
  const status = enumOf<OrderStatus>(o["status"], `${path}.status`, STATUSES);
  assertStatusAgrees(path, status, originalQty, executedQty, openQty, cancelledQty);
  return Object.freeze({
    orderId: identifier(o["orderId"], `${path}.orderId`),
    userId: identifier(o["userId"], `${path}.userId`) as UserId,
    side: enumOf<Side>(o["side"], `${path}.side`, SIDES),
    price: price(market, o["price"], `${path}.price`),
    originalQty, executedQty, openQty, cancelledQty, status,
  });
}

function readOrderStateAfter(market: Market, value: unknown, path: string): OrderStateAfter {
  const o = obj(value, path);
  exactKeys(o, ["orderId", "executedQty", "openQty", "cancelledQty", "status"], path);
  return Object.freeze({
    orderId: identifier(o["orderId"], `${path}.orderId`),
    executedQty: quantity(market, o["executedQty"], `${path}.executedQty`, 0n),
    openQty: quantity(market, o["openQty"], `${path}.openQty`, 0n),
    cancelledQty: quantity(market, o["cancelledQty"], `${path}.cancelledQty`, 0n),
    status: enumOf<OrderStatus>(o["status"], `${path}.status`, STATUSES),
  });
}

function readTrade(market: Market, value: unknown, path: string): TradeRecord {
  const o = obj(value, path);
  exactKeys(o, ["tradeId", "makerOrderId", "takerOrderId", "buyerUserId", "sellerUserId",
    "buyOrderId", "sellOrderId", "price", "quantity", "quoteAmount"], path);
  const p = price(market, o["price"], `${path}.price`);
  const q = quantity(market, o["quantity"], `${path}.quantity`, 1n);
  const quoteAmount = money(o["quoteAmount"], `${path}.quoteAmount`, 0n, MAX_BALANCE);

  // Recompute rather than trust. The settlement equation is the one place a
  // corrupted amount would otherwise pass every bound check and still be wrong.
  const expected = settle(market, p, q);
  if (quoteAmount !== expected) {
    fail(`${path}.quoteAmount`, `${quoteAmount} does not equal settle(${p}, ${q}) = ${expected}`);
  }

  const buyOrderId = identifier(o["buyOrderId"], `${path}.buyOrderId`);
  const sellOrderId = identifier(o["sellOrderId"], `${path}.sellOrderId`);
  const makerOrderId = identifier(o["makerOrderId"], `${path}.makerOrderId`);
  const takerOrderId = identifier(o["takerOrderId"], `${path}.takerOrderId`);
  if (makerOrderId === takerOrderId) fail(path, `maker and taker are the same order ${makerOrderId}`);
  if (buyOrderId === sellOrderId) fail(path, `buy and sell are the same order ${buyOrderId}`);
  // The maker/taker pair must be the buy/sell pair, in one orientation or the other.
  const pairA = makerOrderId === buyOrderId && takerOrderId === sellOrderId;
  const pairB = makerOrderId === sellOrderId && takerOrderId === buyOrderId;
  if (!pairA && !pairB) {
    fail(path, `maker/taker (${makerOrderId}/${takerOrderId}) are not the buy/sell pair (${buyOrderId}/${sellOrderId})`);
  }
  return Object.freeze({
    tradeId: identifier(o["tradeId"], `${path}.tradeId`),
    makerOrderId, takerOrderId,
    buyerUserId: identifier(o["buyerUserId"], `${path}.buyerUserId`) as UserId,
    sellerUserId: identifier(o["sellerUserId"], `${path}.sellerUserId`) as UserId,
    buyOrderId, sellOrderId, price: p, quantity: q, quoteAmount,
  });
}

function readBalanceUpdate(market: Market, value: unknown, path: string): BalanceUpdate {
  const o = obj(value, path);
  exactKeys(o, ["userId", "asset", "availableAfter", "lockedAfter"], path);
  const availableAfter = money(o["availableAfter"], `${path}.availableAfter`, 0n, MAX_BALANCE);
  const lockedAfter = money(o["lockedAfter"], `${path}.lockedAfter`, 0n, MAX_BALANCE);
  if (availableAfter + lockedAfter > MAX_BALANCE) {
    fail(path, `available + locked = ${availableAfter + lockedAfter} exceeds the ${MAX_BALANCE} balance ceiling`);
  }
  return Object.freeze({
    userId: identifier(o["userId"], `${path}.userId`) as UserId,
    asset: asset(market, o["asset"], `${path}.asset`),
    availableAfter, lockedAfter,
  });
}

function readSupplyUpdate(market: Market, value: unknown, path: string): SupplyUpdate {
  const o = obj(value, path);
  exactKeys(o, ["asset", "supplyAfter"], path);
  return Object.freeze({
    asset: asset(market, o["asset"], `${path}.asset`),
    supplyAfter: money(o["supplyAfter"], `${path}.supplyAfter`, 0n, MAX_SUPPLY),
  });
}

function readBookOperation(market: Market, value: unknown, path: string): BookOperation {
  const o = obj(value, path);
  const kind = enumOf(o["kind"], `${path}.kind`, ["insert", "reduce", "remove"] as const);
  switch (kind) {
    case "insert":
      exactKeys(o, ["kind", "orderId", "side", "price", "openQty"], path);
      return Object.freeze({
        kind, orderId: identifier(o["orderId"], `${path}.orderId`),
        side: enumOf<Side>(o["side"], `${path}.side`, SIDES),
        price: price(market, o["price"], `${path}.price`),
        openQty: quantity(market, o["openQty"], `${path}.openQty`, 1n),
      });
    case "reduce":
      exactKeys(o, ["kind", "orderId", "openQtyAfter"], path);
      return Object.freeze({
        kind, orderId: identifier(o["orderId"], `${path}.orderId`),
        openQtyAfter: quantity(market, o["openQtyAfter"], `${path}.openQtyAfter`, 1n),
      });
    case "remove":
      exactKeys(o, ["kind", "orderId"], path);
      return Object.freeze({ kind, orderId: identifier(o["orderId"], `${path}.orderId`) });
  }
}

function readCounters(value: unknown, path: string): Counters {
  const o = obj(value, path);
  exactKeys(o, ["nextTransactionSeq", "nextOrderId", "nextTradeId"], path);
  return Object.freeze({
    nextTransactionSeq: identifier(o["nextTransactionSeq"], `${path}.nextTransactionSeq`),
    nextOrderId: identifier(o["nextOrderId"], `${path}.nextOrderId`),
    nextTradeId: identifier(o["nextTradeId"], `${path}.nextTradeId`),
  });
}

// ───────────────────────── the transaction ─────────────────────────

const TRANSACTION_KEYS = [
  "kind", "transactionSeq", "expectedPredecessorSeq", "userId", "acceptedOrder",
  "orderUpdates", "trades", "balanceUpdates", "supplyUpdates", "createdAccounts",
  "bookOperations", "countersAfter", "executedQty", "restingQty", "overReservationRefund",
] as const;

/** Bounds on collection sizes, so a corrupt record cannot drive a huge allocation. */
const MAX_COLLECTION = 100_000;

export function decodeResolvedTransaction(market: Market, value: unknown, path = "transaction"): ResolvedTransaction {
  const o = obj(value, path);
  exactKeys(o, TRANSACTION_KEYS, path);

  const kind = enumOf<TransactionKind>(o["kind"], `${path}.kind`, KINDS);
  const transactionSeq = identifier(o["transactionSeq"], `${path}.transactionSeq`);
  const expectedPredecessorSeq = identifier(o["expectedPredecessorSeq"], `${path}.expectedPredecessorSeq`, 0);
  if (expectedPredecessorSeq !== transactionSeq - 1) {
    fail(path, `expectedPredecessorSeq ${expectedPredecessorSeq} must be transactionSeq - 1 (${transactionSeq - 1})`);
  }

  const acceptedOrder = o["acceptedOrder"] === null
    ? null
    : readOrderRecord(market, o["acceptedOrder"], `${path}.acceptedOrder`);
  if (kind === "place" && acceptedOrder === null) fail(path, "a place transaction must carry its accepted order");
  if (kind !== "place" && acceptedOrder !== null) fail(path, `a ${kind} transaction must not carry an accepted order`);

  const trades = arr(o["trades"], `${path}.trades`, MAX_COLLECTION)
    .map((t, i) => readTrade(market, t, `${path}.trades[${i}]`));
  const orderUpdates = arr(o["orderUpdates"], `${path}.orderUpdates`, MAX_COLLECTION)
    .map((u, i) => readOrderStateAfter(market, u, `${path}.orderUpdates[${i}]`));
  const balanceUpdates = arr(o["balanceUpdates"], `${path}.balanceUpdates`, MAX_COLLECTION)
    .map((b, i) => readBalanceUpdate(market, b, `${path}.balanceUpdates[${i}]`));
  const supplyUpdates = arr(o["supplyUpdates"], `${path}.supplyUpdates`, MAX_COLLECTION)
    .map((s, i) => readSupplyUpdate(market, s, `${path}.supplyUpdates[${i}]`));
  const bookOperations = arr(o["bookOperations"], `${path}.bookOperations`, MAX_COLLECTION)
    .map((b, i) => readBookOperation(market, b, `${path}.bookOperations[${i}]`));
  const createdAccounts = arr(o["createdAccounts"], `${path}.createdAccounts`, MAX_COLLECTION)
    .map((u, i) => identifier(u, `${path}.createdAccounts[${i}]`) as UserId);

  const executedQty = quantity(market, o["executedQty"], `${path}.executedQty`, 0n);
  const restingQty = quantity(market, o["restingQty"], `${path}.restingQty`, 0n);
  const overReservationRefund = money(o["overReservationRefund"], `${path}.overReservationRefund`, 0n, MAX_BALANCE);
  const countersAfter = readCounters(o["countersAfter"], `${path}.countersAfter`);

  // ── Cross-field relationships ──
  //
  // Each of these is a defect the per-field checks above cannot catch, because
  // every value involved is individually legal.

  if (countersAfter.nextTransactionSeq !== transactionSeq + 1) {
    fail(path, `countersAfter.nextTransactionSeq ${countersAfter.nextTransactionSeq} must be transactionSeq + 1 (${transactionSeq + 1})`);
  }
  // A transaction that executed nothing does not constrain nextTradeId: the
  // counter simply carries forward. Only a transaction WITH trades does, and
  // then it must sit immediately after the last one it allocated.
  if (trades.length > 0) {
    const last = (trades[trades.length - 1] as TradeRecord).tradeId;
    if (countersAfter.nextTradeId !== last + 1) {
      fail(path, `countersAfter.nextTradeId ${countersAfter.nextTradeId} must follow the last trade id ${last}`);
    }
    if ((trades[0] as TradeRecord).tradeId < 1) fail(`${path}.trades[0]`, "trade ids start at 1");
  }
  // Trade ids must be contiguous and ascending within a transaction.
  for (let i = 1; i < trades.length; i++) {
    if ((trades[i] as TradeRecord).tradeId !== (trades[i - 1] as TradeRecord).tradeId + 1) {
      fail(`${path}.trades[${i}]`, "trade ids within a transaction must be contiguous and ascending");
    }
  }
  // Every trade must involve the accepted order as its taker.
  if (acceptedOrder !== null) {
    for (const [i, t] of trades.entries()) {
      if (t.takerOrderId !== acceptedOrder.orderId) {
        fail(`${path}.trades[${i}]`, `taker ${t.takerOrderId} is not the accepted order ${acceptedOrder.orderId}`);
      }
    }
    const filled = trades.reduce((sum, t) => sum + t.quantity, 0n);
    if (filled !== executedQty) {
      fail(path, `executedQty ${executedQty} does not equal the sum of trade quantities ${filled}`);
    }
    if (acceptedOrder.executedQty !== executedQty) {
      fail(path, `acceptedOrder.executedQty ${acceptedOrder.executedQty} disagrees with executedQty ${executedQty}`);
    }
    if (acceptedOrder.openQty !== restingQty) {
      fail(path, `acceptedOrder.openQty ${acceptedOrder.openQty} disagrees with restingQty ${restingQty}`);
    }
    if (countersAfter.nextOrderId !== acceptedOrder.orderId + 1) {
      fail(path, `countersAfter.nextOrderId ${countersAfter.nextOrderId} must follow the accepted order ${acceptedOrder.orderId}`);
    }
  } else {
    if (trades.length > 0) fail(path, `a ${kind} transaction produced ${trades.length} trade(s)`);
    if (executedQty !== 0n || restingQty !== 0n) fail(path, `a ${kind} transaction reports executed/resting quantity`);
  }
  if (overReservationRefund > 0n && (acceptedOrder === null || acceptedOrder.side !== "buy")) {
    fail(path, "only a buy taker can be refunded an over-reservation");
  }
  // No duplicate subjects: two updates for one order, account or book entry
  // would make application order significant, which it must not be.
  assertDistinct(orderUpdates.map((u) => u.orderId), `${path}.orderUpdates`, "orderId");
  assertDistinct(bookOperations.map((b) => b.orderId), `${path}.bookOperations`, "orderId");
  assertDistinct(balanceUpdates.map((b) => `${b.userId}/${b.asset}`), `${path}.balanceUpdates`, "user/asset");
  assertDistinct(supplyUpdates.map((s) => s.asset), `${path}.supplyUpdates`, "asset");
  assertDistinct(createdAccounts.map(String), `${path}.createdAccounts`, "userId");

  return Object.freeze({
    kind, transactionSeq, expectedPredecessorSeq,
    userId: identifier(o["userId"], `${path}.userId`) as UserId,
    acceptedOrder,
    orderUpdates: Object.freeze(orderUpdates),
    trades: Object.freeze(trades),
    balanceUpdates: Object.freeze(balanceUpdates),
    supplyUpdates: Object.freeze(supplyUpdates),
    createdAccounts: Object.freeze(createdAccounts),
    bookOperations: Object.freeze(bookOperations),
    countersAfter, executedQty, restingQty, overReservationRefund,
  });
}

function assertDistinct(keys: readonly string[] | readonly number[], path: string, what: string): void {
  const seen = new Set<string | number>();
  for (const k of keys) {
    if (seen.has(k)) fail(path, `two entries for the same ${what} (${String(k)})`);
    seen.add(k);
  }
}

// ───────────────────────── records ─────────────────────────

export interface GenesisRecord {
  readonly type: "genesis";
  readonly decisionSeq: 0;
  readonly market: Market;
  readonly counters: Counters;
}

export interface AcceptedRecord {
  readonly type: "accepted";
  readonly decisionSeq: number;
  readonly domain: AuthorityDomain;
  readonly identity: string;
  readonly idempotencyKey: string | null;
  readonly userId: UserId;
  readonly transaction: ResolvedTransaction;
}

export interface RejectedRecord {
  readonly type: "rejected";
  readonly decisionSeq: number;
  readonly domain: AuthorityDomain;
  readonly identity: string;
  readonly idempotencyKey: string | null;
  readonly userId: UserId;
  readonly rejection: { readonly code: string; readonly message: string };
}

export type WalRecord = GenesisRecord | AcceptedRecord | RejectedRecord;

const MAX_IDENTITY_LENGTH = 512;
const MAX_MESSAGE_LENGTH = 1024;

/** Replaces every BigInt with its canonical decimal string. */
function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function encodeRecord(record: WalRecord): Buffer {
  const base = { schema: PAYLOAD_SCHEMA, semver: WRITER_SEMVER };
  const body = record.type === "genesis"
    ? {
        ...base, decisionSeq: 0, type: "genesis" as const,
        market: {
          base: record.market.base, quote: record.market.quote,
          baseDecimals: record.market.baseDecimals, quoteDecimals: record.market.quoteDecimals,
          tickSize: record.market.tickSize, lotSize: record.market.lotSize,
        },
        counters: record.counters,
      }
    : record.type === "accepted"
      ? {
          ...base, decisionSeq: record.decisionSeq, type: "accepted" as const,
          domain: record.domain, identity: record.identity,
          idempotencyKey: record.idempotencyKey, userId: record.userId,
          transaction: record.transaction,
        }
      : {
          ...base, decisionSeq: record.decisionSeq, type: "rejected" as const,
          domain: record.domain, identity: record.identity,
          idempotencyKey: record.idempotencyKey, userId: record.userId,
          rejection: record.rejection,
        };
  return Buffer.from(JSON.stringify(body, jsonReplacer), "utf8");
}

/**
 * Decode a payload.
 *
 * `market` is null only for the genesis record, which DEFINES the market and so
 * cannot be validated against one. Every other record is checked against the
 * market recovery is actually running, which is what stops recorded amounts
 * being reinterpreted under a different precision.
 */
export function decodeRecord(market: Market | null, payload: Buffer, createMarketFn?: (input: unknown) => Market): WalRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.toString("utf8")) as unknown;
  } catch (error) {
    return fail("payload", `is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const o = obj(parsed, "payload");

  // Version first: nothing else may be interpreted under unknown semantics.
  const schema = o["schema"];
  if (schema !== PAYLOAD_SCHEMA) {
    return fail("payload.schema", `unsupported payload schema ${JSON.stringify(schema)}; this build supports ${PAYLOAD_SCHEMA}`);
  }
  str(o["semver"], "payload.semver");                 // recorded for forensics only
  const type = enumOf(o["type"], "payload.type", ["genesis", "accepted", "rejected"] as const);

  if (type === "genesis") {
    exactKeys(o, ["schema", "semver", "decisionSeq", "type", "market", "counters"], "payload");
    if (o["decisionSeq"] !== 0) fail("payload.decisionSeq", "the genesis record must be decision 0");
    if (createMarketFn === undefined) fail("payload", "a genesis record needs a market constructor to validate against");
    const m = obj(o["market"], "payload.market");
    exactKeys(m, ["base", "quote", "baseDecimals", "quoteDecimals", "tickSize", "lotSize"], "payload.market");
    // Built through the real constructor, so a recorded market is subject to
    // every exactness rule a live one is - including the tick/lot divisibility
    // condition that makes settlement exact.
    // createMarket takes BigInts, so the canonical strings are converted and
    // range-checked FIRST - handing it the raw strings made it reject every
    // genesis record with NOT_A_BIGINT.
    const built = (createMarketFn as (input: unknown) => Market)({
      base: m["base"], quote: m["quote"],
      baseDecimals: m["baseDecimals"], quoteDecimals: m["quoteDecimals"],
      tickSize: money(m["tickSize"], "payload.market.tickSize", 1n, MAX_PRICE),
      lotSize: money(m["lotSize"], "payload.market.lotSize", 1n, MAX_QUANTITY),
    });
    return Object.freeze({
      type, decisionSeq: 0 as const, market: built,
      counters: readCounters(o["counters"], "payload.counters"),
    });
  }

  if (market === null) fail("payload", `a ${type} record cannot be decoded before the genesis market is known`);
  const m = market as Market;
  const decisionSeq = identifier(o["decisionSeq"], "payload.decisionSeq");
  const domain = enumOf<AuthorityDomain>(o["domain"], "payload.domain", DOMAINS);
  const identity = str(o["identity"], "payload.identity");
  if (identity.length === 0 || identity.length > MAX_IDENTITY_LENGTH) {
    fail("payload.identity", `must be 1..${MAX_IDENTITY_LENGTH} characters`);
  }
  const rawKey = o["idempotencyKey"];
  let idempotencyKey: string | null = null;
  if (rawKey !== null) {
    idempotencyKey = str(rawKey, "payload.idempotencyKey");
    if (!KEY_PATTERN.test(idempotencyKey)) {
      fail("payload.idempotencyKey", `must match the permitted key alphabet and be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
    }
  }
  const userId = identifier(o["userId"], "payload.userId") as UserId;

  if (type === "accepted") {
    exactKeys(o, ["schema", "semver", "decisionSeq", "type", "domain", "identity", "idempotencyKey", "userId", "transaction"], "payload");
    const transaction = decodeResolvedTransaction(m, o["transaction"], "payload.transaction");
    if (transaction.userId !== userId) {
      fail("payload.userId", `${userId} disagrees with the transaction's ${transaction.userId}`);
    }
    return Object.freeze({ type, decisionSeq, domain, identity, idempotencyKey, userId, transaction });
  }

  exactKeys(o, ["schema", "semver", "decisionSeq", "type", "domain", "identity", "idempotencyKey", "userId", "rejection"], "payload");
  const r = obj(o["rejection"], "payload.rejection");
  exactKeys(r, ["code", "message"], "payload.rejection");
  const code = str(r["code"], "payload.rejection.code");
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) fail("payload.rejection.code", "must be an upper-case code");
  const message = str(r["message"], "payload.rejection.message");
  if (message.length > MAX_MESSAGE_LENGTH) fail("payload.rejection.message", `exceeds ${MAX_MESSAGE_LENGTH} characters`);
  return Object.freeze({ type, decisionSeq, domain, identity, idempotencyKey, userId, rejection: Object.freeze({ code, message }) });
}
