/**
 * Exact financial representation for the exchange.
 *
 * Everything that represents money or an asset amount is a `bigint`. A
 * JavaScript `number` is a float64: it is exact only for integers up to 2^53,
 * and any fractional arithmetic drifts. Drift in an exchange means value is
 * created or destroyed, so no monetary value in this project is ever a
 * `number`. Identifiers, array indices and timings stay `number`, because they
 * are counts, not value.
 *
 * Two kinds of integer unit are used, and they are not interchangeable:
 *
 *   base unit   the smallest indivisible amount of the base asset.
 *               With baseDecimals = 8, one base unit is 1e-8 BTC.
 *   quote unit  the smallest indivisible amount of the quote asset.
 *               With quoteDecimals = 6, one quote unit is 1e-6 USDT.
 *
 * A quantity is a count of base units. A price is a count of quote units per
 * ONE WHOLE UNIT of base currency - not per base unit. So the human price
 * "50,000.25 USDT per BTC" is the integer 50_000_250_000, and the human
 * quantity "0.015 BTC" is the integer 1_500_000.
 *
 * See docs/STAGE_A_LLD.md section B for the full specification.
 */

export type AssetId = string;
export type Side = "buy" | "sell";

/**
 * TRUST BOUNDARY
 *
 * `Market` is a structural type, so TypeScript alone cannot prove that a value
 * of that shape came from `createMarket`. Every function in this module and in
 * `validate.ts` assumes it did: they rely on the exactness condition and the
 * notional bound having already been checked, and they do not re-verify them.
 *
 * A hand-built object that merely matches the shape is outside the contract
 * and can produce inexact settlement. The rule is therefore simple and
 * enforced by convention rather than by a branding framework: a `Market` is
 * only ever obtained from `createMarket`, and the future `ExchangeEngine` will
 * construct its own through that factory rather than accepting one from a
 * caller.
 */

/**
 * SUPPORTED INPUT CONTRACT
 *
 * Configuration and commands must be ordinary JSON-like data objects: a plain
 * object literal, or the result of `JSON.parse`. Specifically, the prototype
 * must be `Object.prototype` or `null`, and only own enumerable string-keyed
 * properties are read.
 *
 * Out of contract, and rejected outright: class instances, `Date`, `Map`, and
 * anything else whose prototype is neither `Object.prototype` nor `null`. That
 * includes `Object.create(someObject)`, so **inheritance is handled by
 * rejecting the object form, not by ignoring inherited fields** - which is the
 * stricter and simpler rule. Within the contract the question cannot arise,
 * because an object whose prototype is `Object.prototype` has no inherited
 * enumerable data properties to confuse matters.
 *
 * Symbol-keyed and non-enumerable own properties are not read at all, so a
 * required field supplied only in one of those forms counts as missing.
 *
 * Accessor properties are rejected, and crucially their getters are **never
 * executed**. The snapshot reads property *descriptors*, so a getter supplied
 * by a caller does not get to run arbitrary code inside our process, throw
 * from inside our validator, or return a different value on a second read.
 *
 * No attempt is made to defend against arbitrary adversarial JavaScript
 * running in this process - a Proxy with hostile traps is outside the threat
 * model, because anything able to install one can already do worse.
 */
const MAX_CONFIG_KEYS = 32;

/**
 * Own enumerable string-keyed DATA properties, or null if out of contract.
 *
 * `Object.keys` lists keys without reading any value, and the descriptor check
 * distinguishes a data property from an accessor without invoking one. That is
 * why no `try`/`catch` is needed here: nothing user-supplied is executed.
 */
function snapshotPlainObject(raw: unknown, maxKeys: number): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return null;

  // One string array, not an array of key/value pairs - and no values read.
  const keys = Object.keys(raw);
  if (keys.length > maxKeys) return null;

  // Null prototype, so a key literally named "__proto__" becomes an ordinary
  // own property here rather than reassigning the prototype.
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(raw, key);
    if (d === undefined) return null;
    if (!("value" in d)) return null;   // accessor: rejected, getter not run
    out[key] = d.value;
  }
  return out;
}

export { snapshotPlainObject };

// ---------------------------------------------------------------------------
// Bounds
//
// BigInt cannot overflow, so these exist for two other reasons: to stop
// adversarial input exhausting memory and CPU, and to keep every value
// representable in PostgreSQL NUMERIC(38,0) at a later stage.
// ---------------------------------------------------------------------------

/** Largest limit price a single order may carry, in quote units. */
export const MAX_PRICE: bigint = 10n ** 18n;

/** Largest quantity a single order may carry, in base units. Also caps a single credit. */
export const MAX_QUANTITY: bigint = 10n ** 18n;

/** Largest `available + locked` combined, per (user, asset). */
export const MAX_BALANCE: bigint = 10n ** 30n;

/** Largest total credited supply of one asset. */
export const MAX_SUPPLY: bigint = 10n ** 30n;

/**
 * Longest financial string accepted from outside, checked BEFORE any regex or
 * BigInt conversion so that a megabyte of digits costs nothing to reject.
 */
export const MAX_FINANCIAL_DIGITS = 40;

export const MIN_DECIMALS = 0;
export const MAX_DECIMALS = 18;

/** Asset identifiers are short upper-case alphanumeric symbols. */
const ASSET_PATTERN = /^[A-Z0-9]{1,16}$/;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type MarketConfigErrorCode =
  | "NOT_AN_OBJECT"
  | "INVALID_ASSET_ID"
  | "ASSETS_NOT_DISTINCT"
  | "INVALID_DECIMALS"
  | "NOT_A_BIGINT"
  | "NOT_POSITIVE"
  | "ABOVE_BOUND"
  | "EXACTNESS_VIOLATED"
  | "MAX_NOTIONAL_ABOVE_BALANCE_LIMIT";

/**
 * Thrown when a market configuration is rejected. Configuration comes from the
 * developer, not from a user, so an invalid one is a programming error and
 * throwing is correct - there is no business path that recovers from it.
 */
export class MarketConfigError extends Error {
  public readonly code: MarketConfigErrorCode;
  public readonly field: string;
  constructor(code: MarketConfigErrorCode, field: string, message: string) {
    super(`${code} (${field}): ${message}`);
    this.name = "MarketConfigError";
    this.code = code;
    this.field = field;
  }
}

/**
 * Thrown by `settle` when its contract is broken. Given a valid Market and
 * validated inputs this cannot fire - it is a safety net against a bug, not a
 * business outcome.
 */
export class ExactnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExactnessError";
  }
}

// ---------------------------------------------------------------------------
// Market configuration
// ---------------------------------------------------------------------------

/** What a caller supplies. Treated as `unknown` at runtime regardless. */
export interface MarketConfigInput {
  base: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  tickSize: bigint;
  lotSize: bigint;
}

/** A validated, frozen market. The only way to obtain one is `createMarket`. */
export interface Market {
  readonly base: AssetId;
  readonly quote: AssetId;
  readonly baseDecimals: number;
  readonly quoteDecimals: number;
  /** Prices must be an exact multiple of this, in quote units. */
  readonly tickSize: bigint;
  /** Quantities must be an exact multiple of this, in base units. */
  readonly lotSize: bigint;
  /** 10^baseDecimals - the divisor in the settlement equation. */
  readonly baseScale: bigint;
  /** Largest tick-aligned price at or below MAX_PRICE. */
  readonly maxAlignedPrice: bigint;
  /** Largest lot-aligned quantity at or below MAX_QUANTITY. */
  readonly maxAlignedQuantity: bigint;
  /** Largest notional this market can produce, from its own precision. */
  readonly maxNotional: bigint;
}

function readDecimals(value: unknown, field: string): number {
  if (typeof value !== "number") {
    throw new MarketConfigError("INVALID_DECIMALS", field, `must be a number, got ${typeof value}`);
  }
  // Number.isInteger is false for NaN, Infinity and any fractional value.
  if (!Number.isInteger(value)) {
    throw new MarketConfigError("INVALID_DECIMALS", field, `must be a finite integer, got ${String(value)}`);
  }
  if (value < MIN_DECIMALS || value > MAX_DECIMALS) {
    throw new MarketConfigError("INVALID_DECIMALS", field, `must be ${MIN_DECIMALS}..${MAX_DECIMALS}, got ${value}`);
  }
  return value;
}

function readPositiveBigint(value: unknown, field: string, bound: bigint): bigint {
  // A Number here would silently lose precision, so the type is enforced.
  if (typeof value !== "bigint") {
    throw new MarketConfigError("NOT_A_BIGINT", field, `must be a bigint, got ${typeof value}`);
  }
  if (value <= 0n) {
    throw new MarketConfigError("NOT_POSITIVE", field, `must be > 0, got ${value}`);
  }
  if (value > bound) {
    throw new MarketConfigError("ABOVE_BOUND", field, `must be <= ${bound}, got ${value}`);
  }
  return value;
}

function readAssetId(value: unknown, field: string): AssetId {
  if (typeof value !== "string") {
    throw new MarketConfigError("INVALID_ASSET_ID", field, `must be a string, got ${typeof value}`);
  }
  if (!ASSET_PATTERN.test(value)) {
    throw new MarketConfigError("INVALID_ASSET_ID", field, `must match ${ASSET_PATTERN.source}`);
  }
  return value;
}

/**
 * Validate a market configuration and return a frozen Market.
 *
 * The returned object is a copy, so a caller mutating the object it passed in
 * cannot change market semantics afterwards.
 *
 * @throws MarketConfigError on any violation. The engine cannot be constructed
 *         with an invalid or inexact market.
 */
export function createMarket(input: unknown): Market {
  const o = snapshotPlainObject(input, MAX_CONFIG_KEYS);
  if (o === null) {
    throw new MarketConfigError(
      "NOT_AN_OBJECT", "<config>",
      `must be an ordinary data object with at most ${MAX_CONFIG_KEYS} properties ` +
      `(see the supported input contract); got ${input === null ? "null" : Array.isArray(input) ? "array" : typeof input}`,
    );
  }

  const base = readAssetId(o["base"], "base");
  const quote = readAssetId(o["quote"], "quote");
  if (base === quote) {
    throw new MarketConfigError("ASSETS_NOT_DISTINCT", "quote", `base and quote must differ, both are "${base}"`);
  }

  const baseDecimals = readDecimals(o["baseDecimals"], "baseDecimals");
  const quoteDecimals = readDecimals(o["quoteDecimals"], "quoteDecimals");

  const tickSize = readPositiveBigint(o["tickSize"], "tickSize", MAX_PRICE);
  const lotSize = readPositiveBigint(o["lotSize"], "lotSize", MAX_QUANTITY);

  const baseScale = 10n ** BigInt(baseDecimals);

  // The exactness condition. Because every price is a multiple of tickSize and
  // every quantity a multiple of lotSize, any product is
  //     (k*tickSize) * (m*lotSize) = k*m * (tickSize*lotSize)
  // which is divisible by baseScale for all k,m if and only if the product of
  // tickSize and lotSize is. Checking it once here makes exact settlement a
  // property of the configuration rather than of each calculation.
  if ((tickSize * lotSize) % baseScale !== 0n) {
    throw new MarketConfigError(
      "EXACTNESS_VIOLATED", "tickSize*lotSize",
      `(tickSize * lotSize) must be divisible by 10^baseDecimals; ` +
      `${tickSize} * ${lotSize} = ${tickSize * lotSize} is not divisible by ${baseScale}`,
    );
  }

  // Derived from the ACTUAL configured precision, never from an assumption
  // about any particular asset.
  const maxAlignedPrice = (MAX_PRICE / tickSize) * tickSize;
  const maxAlignedQuantity = (MAX_QUANTITY / lotSize) * lotSize;
  const maxNotional = (maxAlignedPrice * maxAlignedQuantity) / baseScale;

  if (maxNotional > MAX_BALANCE) {
    throw new MarketConfigError(
      "MAX_NOTIONAL_ABOVE_BALANCE_LIMIT", "<config>",
      `the largest notional this market can produce (${maxNotional}) exceeds ` +
      `MAX_BALANCE (${MAX_BALANCE}); increase baseDecimals or reduce the bounds`,
    );
  }

  return Object.freeze({
    base, quote, baseDecimals, quoteDecimals,
    tickSize, lotSize, baseScale,
    maxAlignedPrice, maxAlignedQuantity, maxNotional,
  });
}

// ---------------------------------------------------------------------------
// Alignment
// ---------------------------------------------------------------------------

export function isPriceAligned(market: Market, price: bigint): boolean {
  return price % market.tickSize === 0n;
}

export function isQuantityAligned(market: Market, quantity: bigint): boolean {
  return quantity % market.lotSize === 0n;
}

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

/**
 * Notional cost of `quantity` base units at `price`, in quote units:
 *
 *     cost = (price * quantity) / 10^baseDecimals
 *
 * CONTRACT
 *   - `price` and `quantity` must be >= 0. Zero is allowed: this is a general
 *     arithmetic helper, and "an order of size zero costs zero" is a true and
 *     useful statement. Rejecting zero is order validation's job, not this
 *     function's.
 *   - `price` must be tick-aligned and `quantity` lot-aligned. Without that,
 *     the division can truncate and value is silently destroyed.
 *   - Bounds are NOT checked here. That is validation's job.
 *
 * The result is always exact. BigInt division truncates, so the alignment
 * requirement is what makes truncation impossible rather than merely unlikely.
 *
 * @throws ExactnessError if the contract is broken. Given a Market from
 *         `createMarket` and inputs from `validate`, this cannot happen.
 */
export function settle(market: Market, price: bigint, quantity: bigint): bigint {
  if (price < 0n) throw new ExactnessError(`settle: price must be >= 0, got ${price}`);
  if (quantity < 0n) throw new ExactnessError(`settle: quantity must be >= 0, got ${quantity}`);
  if (!isPriceAligned(market, price)) {
    throw new ExactnessError(`settle: price ${price} is not a multiple of tickSize ${market.tickSize}`);
  }
  if (!isQuantityAligned(market, quantity)) {
    throw new ExactnessError(`settle: quantity ${quantity} is not a multiple of lotSize ${market.lotSize}`);
  }
  const product = price * quantity;
  if (product % market.baseScale !== 0n) {
    // Unreachable for a Market built by createMarket: the exactness condition
    // guarantees divisibility for every aligned pair. Kept as a hard stop in
    // case a Market is ever constructed by another route.
    throw new ExactnessError(
      `settle: ${price} * ${quantity} = ${product} is not divisible by ${market.baseScale}`,
    );
  }
  return product / market.baseScale;
}

/**
 * The refund owed to a buyer who was willing to pay `limitPrice` but executed
 * at the better `execPrice`.
 *
 *     improvement = cost(limitPrice, q) - cost(execPrice, q)
 *
 * A sell never has one: a sell reserves a quantity of the base asset, which
 * does not depend on price, so there is nothing over-reserved to return.
 *
 * @throws ExactnessError if execPrice exceeds limitPrice, or on any `settle`
 *         contract violation.
 */
export function priceImprovement(
  market: Market, limitPrice: bigint, execPrice: bigint, quantity: bigint,
): bigint {
  if (execPrice > limitPrice) {
    throw new ExactnessError(
      `priceImprovement: execPrice ${execPrice} must not exceed limitPrice ${limitPrice}`,
    );
  }
  return settle(market, limitPrice, quantity) - settle(market, execPrice, quantity);
}
