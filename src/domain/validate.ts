/**
 * Runtime validation of untrusted commands.
 *
 * TypeScript types vanish at compile time. A value that arrives over HTTP, out
 * of a log file or from a database row has no type at runtime no matter what
 * the signature says, so every field here is inspected as `unknown` and
 * converted deliberately.
 *
 * The rule this module exists to enforce:
 *
 *     financial values cross the boundary as canonical decimal integer
 *     STRINGS, never as JSON numbers.
 *
 * `JSON.parse` turns a numeric literal into a float64, so by the time any
 * validation could run the precision is already gone. The string "750003750"
 * survives intact and converts to a bigint exactly.
 *
 * This module is STATELESS. It knows the market (for tick and lot alignment)
 * and nothing else. Whether an account exists, whether it has enough money,
 * whether a cancel targets the caller's own order - all state-dependent, all
 * belonging to later stages.
 *
 * See docs/STAGE_A_LLD.md section B.4.
 */

import type { Market, Side } from "./units.js";
import { MAX_PRICE, MAX_QUANTITY, MAX_FINANCIAL_DIGITS, snapshotPlainObject } from "./units.js";

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export type RejectionCode =
  | "MALFORMED_COMMAND"
  | "UNKNOWN_COMMAND"
  | "WRONG_ENTRY_POINT"
  | "UNKNOWN_PROPERTY"
  | "MISSING_FIELD"
  | "INVALID_USER_ID"
  | "INVALID_ORDER_ID"
  | "INVALID_SIDE"
  | "UNKNOWN_ASSET"
  | "NOT_A_STRING"
  | "VALUE_TOO_LONG"
  | "NOT_CANONICAL_INTEGER"
  | "MUST_BE_POSITIVE"
  | "OUT_OF_BOUNDS"
  | "TICK_MISALIGNED"
  | "LOT_MISALIGNED";

export interface Rejection {
  readonly ok: false;
  readonly code: RejectionCode;
  readonly message: string;
  readonly field?: string;
}

export interface Accepted<T> {
  readonly ok: true;
  readonly value: T;
}

export type ValidationResult<T> = Accepted<T> | Rejection;

function reject(code: RejectionCode, message: string, field?: string): Rejection {
  // Built conditionally because exactOptionalPropertyTypes forbids assigning
  // undefined to an optional property.
  return field === undefined
    ? { ok: false, code, message }
    : { ok: false, code, message, field };
}

function accept<T>(value: T): Accepted<T> {
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Validated command types
// ---------------------------------------------------------------------------

export interface PlaceLimitOrderCommand {
  readonly kind: "place";
  readonly userId: number;
  readonly side: Side;
  /** Quote units per whole base unit. Tick-aligned, 0 < price <= MAX_PRICE. */
  readonly price: bigint;
  /** Base units. Lot-aligned, 0 < quantity <= MAX_QUANTITY. */
  readonly quantity: bigint;
}

export interface CancelOrderCommand {
  readonly kind: "cancel";
  readonly userId: number;
  readonly orderId: number;
}

export interface CreditBalanceCommand {
  readonly kind: "credit";
  readonly userId: number;
  readonly asset: string;
  /** Smallest units of `asset`. 0 < amount <= MAX_QUANTITY. */
  readonly amount: bigint;
}

/** Commands a future HTTP client may submit. */
export type TradingCommand = PlaceLimitOrderCommand | CancelOrderCommand;

/** Commands that mint assets. Never reachable from the public API. */
export type AdminCommand = CreditBalanceCommand;

const PLACE_KEYS = ["kind", "userId", "side", "price", "quantity"] as const;
const CANCEL_KEYS = ["kind", "userId", "orderId"] as const;
const CREDIT_KEYS = ["kind", "userId", "asset", "amount"] as const;

// ---------------------------------------------------------------------------
// Field readers
// ---------------------------------------------------------------------------

/**
 * Canonical decimal integer: no sign, no decimal point, no exponent, no
 * leading zeros, ASCII digits only. `[0-9]` does not match Arabic-Indic or
 * other non-ASCII digit characters, so those are rejected here rather than
 * being silently accepted by BigInt.
 */
const CANONICAL_INTEGER = /^(0|[1-9][0-9]{0,39})$/;

/**
 * Longest fragment of an untrusted value that may appear in a rejection
 * message. Without this, a megabyte-long invalid asset name or property key
 * would be echoed back in full - the financial length cap does not cover
 * those fields.
 */
export const MAX_MESSAGE_VALUE_CHARS = 32;

/** At most 64 properties on a command. Well above any legitimate shape. */
const MAX_COMMAND_KEYS = 64;

function clip(text: string): string {
  return text.length <= MAX_MESSAGE_VALUE_CHARS
    ? text
    : `${text.slice(0, MAX_MESSAGE_VALUE_CHARS)}... (${text.length} chars)`;
}

/**
 * Describe an untrusted value for an error message without ever throwing, and
 * without echoing an unbounded amount of it back.
 *
 * `JSON.stringify` throws a TypeError on a BigInt, and `String()` throws on an
 * object with a null prototype. Either would turn a rejection into an
 * unhandled exception, which is exactly what this module exists to prevent.
 */
function describeValue(value: unknown): string {
  const t = typeof value;
  if (value === null) return "null";
  if (t === "bigint") return clip(`${String(value)}n`);
  if (t === "symbol") return clip(String(value));
  if (t === "string") {
    // Clip FIRST. Serialising a 100,000-character value and then trimming the
    // result would still have allocated the whole thing.
    const s = value as string;
    return s.length <= MAX_MESSAGE_VALUE_CHARS
      ? JSON.stringify(s)
      : `${JSON.stringify(s.slice(0, MAX_MESSAGE_VALUE_CHARS))}... (${s.length} chars)`;
  }
  if (t === "object" || t === "function") return t;
  return clip(String(value));
}

/**
 * Snapshot a command's own enumerable string-keyed properties.
 *
 * See the supported input contract in units.ts. Inherited, symbol-keyed and
 * non-enumerable properties are not read, so a required field present only on
 * the prototype counts as missing. A key literally named `__proto__`, which
 * `JSON.parse` can produce, lands here as an ordinary own property and is
 * therefore caught by the unknown-property check rather than doing anything
 * to a prototype.
 */
function asPlainObject(raw: unknown): Record<string, unknown> | null {
  return snapshotPlainObject(raw, MAX_COMMAND_KEYS);
}

function has(o: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/**
 * Reject any property not in the allow-list.
 *
 * Unknown properties are REJECTED rather than ignored. Ignoring them would let
 * a caller smuggle fields that a later version of this code might start
 * reading, and copying them through would attach user-controlled data to a
 * trusted domain object.
 */
function checkNoUnknownKeys(o: Record<string, unknown>, allowed: readonly string[]): Rejection | null {
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) {
      return reject("UNKNOWN_PROPERTY", `unexpected property ${describeValue(key)}`, clip(key));
    }
  }
  return null;
}

function checkRequired(o: Record<string, unknown>, required: readonly string[]): Rejection | null {
  for (const key of required) {
    if (!has(o, key)) return reject("MISSING_FIELD", `missing required field "${key}"`, key);
  }
  return null;
}

/**
 * Identifiers are plain integers in 1..Number.MAX_SAFE_INTEGER.
 *
 * Zero is NOT a valid identifier. That is a decision, recorded in the LLD, not
 * an accident: the previous implementation excluded user 0 by way of a falsy
 * check and nobody had decided whether it was legal.
 */
function readIdentifier(value: unknown, field: string, code: RejectionCode): ValidationResult<number> {
  if (typeof value !== "number") {
    return reject(code, `${field} must be a number, got ${typeof value}`, field);
  }
  // False for NaN, Infinity, -Infinity and every fractional value.
  if (!Number.isInteger(value)) {
    return reject(code, `${field} must be a finite integer, got ${String(value)}`, field);
  }
  if (value < 1) {
    return reject(code, `${field} must be >= 1, got ${value}`, field);
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    return reject(code, `${field} must be <= ${Number.MAX_SAFE_INTEGER}, got ${value}`, field);
  }
  return accept(value);
}

/**
 * Read a financial value from an untrusted canonical integer string.
 *
 * Order of checks matters. The length cap runs before the regex and before
 * BigInt, so a one-million-digit input is rejected by a single comparison
 * rather than by parsing it.
 */
function readFinancial(
  value: unknown,
  field: string,
  bound: bigint,
  mustBePositive: boolean,
): ValidationResult<bigint> {
  if (typeof value !== "string") {
    return reject("NOT_A_STRING", `${field} must be a decimal integer string, got ${typeof value}`, field);
  }
  if (value.length > MAX_FINANCIAL_DIGITS) {
    return reject("VALUE_TOO_LONG", `${field} must be at most ${MAX_FINANCIAL_DIGITS} digits, got ${value.length}`, field);
  }
  if (!CANONICAL_INTEGER.test(value)) {
    return reject("NOT_CANONICAL_INTEGER", `${field} must be a canonical decimal integer with no sign, point, exponent or leading zeros`, field);
  }
  const parsed = BigInt(value);
  if (mustBePositive && parsed <= 0n) {
    return reject("MUST_BE_POSITIVE", `${field} must be > 0, got ${parsed}`, field);
  }
  if (parsed > bound) {
    return reject("OUT_OF_BOUNDS", `${field} must be <= ${bound}, got ${parsed}`, field);
  }
  return accept(parsed);
}

function readSide(value: unknown): ValidationResult<Side> {
  if (value !== "buy" && value !== "sell") {
    return reject("INVALID_SIDE", `side must be "buy" or "sell", got ${describeValue(value)}`, "side");
  }
  return accept(value);
}

function readAsset(market: Market, value: unknown): ValidationResult<string> {
  if (typeof value !== "string") {
    return reject("UNKNOWN_ASSET", `asset must be a string, got ${typeof value}`, "asset");
  }
  if (value !== market.base && value !== market.quote) {
    return reject("UNKNOWN_ASSET", `asset must be "${market.base}" or "${market.quote}", got ${describeValue(value)}`, "asset");
  }
  return accept(value);
}

function readKind(raw: unknown): ValidationResult<Record<string, unknown>> {
  const o = asPlainObject(raw);
  if (o === null) {
    return reject("MALFORMED_COMMAND", `command must be an ordinary data object with at most ${MAX_COMMAND_KEYS} properties (see the supported input contract); got ${describeValue(raw)}`);
  }
  if (!has(o, "kind")) {
    return reject("MISSING_FIELD", `missing required field "kind"`, "kind");
  }
  return accept(o);
}

// ---------------------------------------------------------------------------
// Command validation
// ---------------------------------------------------------------------------

function validatePlace(market: Market, o: Record<string, unknown>): ValidationResult<PlaceLimitOrderCommand> {
  const unknownKey = checkNoUnknownKeys(o, PLACE_KEYS);
  if (unknownKey) return unknownKey;
  const missing = checkRequired(o, PLACE_KEYS);
  if (missing) return missing;

  const userId = readIdentifier(o["userId"], "userId", "INVALID_USER_ID");
  if (!userId.ok) return userId;

  const side = readSide(o["side"]);
  if (!side.ok) return side;

  const price = readFinancial(o["price"], "price", MAX_PRICE, true);
  if (!price.ok) return price;
  if (price.value % market.tickSize !== 0n) {
    return reject("TICK_MISALIGNED", `price ${price.value} must be a multiple of tickSize ${market.tickSize}`, "price");
  }

  const quantity = readFinancial(o["quantity"], "quantity", MAX_QUANTITY, true);
  if (!quantity.ok) return quantity;
  if (quantity.value % market.lotSize !== 0n) {
    return reject("LOT_MISALIGNED", `quantity ${quantity.value} must be a multiple of lotSize ${market.lotSize}`, "quantity");
  }

  // A fresh object of primitives only. Nothing here aliases the input, so a
  // caller mutating what it passed in cannot reach inside the result.
  return accept(Object.freeze({
    kind: "place" as const,
    userId: userId.value,
    side: side.value,
    price: price.value,
    quantity: quantity.value,
  }));
}

function validateCancel(o: Record<string, unknown>): ValidationResult<CancelOrderCommand> {
  const unknownKey = checkNoUnknownKeys(o, CANCEL_KEYS);
  if (unknownKey) return unknownKey;
  const missing = checkRequired(o, CANCEL_KEYS);
  if (missing) return missing;

  const userId = readIdentifier(o["userId"], "userId", "INVALID_USER_ID");
  if (!userId.ok) return userId;

  const orderId = readIdentifier(o["orderId"], "orderId", "INVALID_ORDER_ID");
  if (!orderId.ok) return orderId;

  return accept(Object.freeze({
    kind: "cancel" as const,
    userId: userId.value,
    orderId: orderId.value,
  }));
}

function validateCredit(market: Market, o: Record<string, unknown>): ValidationResult<CreditBalanceCommand> {
  const unknownKey = checkNoUnknownKeys(o, CREDIT_KEYS);
  if (unknownKey) return unknownKey;
  const missing = checkRequired(o, CREDIT_KEYS);
  if (missing) return missing;

  const userId = readIdentifier(o["userId"], "userId", "INVALID_USER_ID");
  if (!userId.ok) return userId;

  const asset = readAsset(market, o["asset"]);
  if (!asset.ok) return asset;

  // A credit is denominated in the asset's own smallest units, so it has no
  // tick or lot alignment requirement - lotSize describes order granularity in
  // the base asset, which is a different thing.
  const amount = readFinancial(o["amount"], "amount", MAX_QUANTITY, true);
  if (!amount.ok) return amount;

  return accept(Object.freeze({
    kind: "credit" as const,
    userId: userId.value,
    asset: asset.value,
    amount: amount.value,
  }));
}

// ---------------------------------------------------------------------------
// Entry points
//
// Two of them, deliberately. CreditBalance mints assets, so it is unreachable
// through the trading entry point. When a later stage exposes the engine over
// HTTP, only the trading path is wired up, and a client therefore cannot
// credit its own balance regardless of what it sends. This is a structural
// separation rather than a permission flag, so there is no setting to get
// wrong.
// ---------------------------------------------------------------------------

/** Validate a command submitted through the ordinary trading path. */
export function validateTradingCommand(market: Market, raw: unknown): ValidationResult<TradingCommand> {
  const envelope = readKind(raw);
  if (!envelope.ok) return envelope;
  const o = envelope.value;

  switch (o["kind"]) {
    case "place":
      return validatePlace(market, o);
    case "cancel":
      return validateCancel(o);
    case "credit":
      return reject("WRONG_ENTRY_POINT", `"credit" is an administrative command and cannot be submitted through the trading path`, "kind");
    default:
      return reject("UNKNOWN_COMMAND", `unknown command kind ${describeValue(o["kind"])}`, "kind");
  }
}

/** Validate a command submitted through the administrative path. */
export function validateAdminCommand(market: Market, raw: unknown): ValidationResult<AdminCommand> {
  const envelope = readKind(raw);
  if (!envelope.ok) return envelope;
  const o = envelope.value;

  switch (o["kind"]) {
    case "credit":
      return validateCredit(market, o);
    case "place":
    case "cancel":
      return reject("WRONG_ENTRY_POINT", `"${String(o["kind"])}" is a trading command and must not be submitted through the administrative path`, "kind");
    default:
      return reject("UNKNOWN_COMMAND", `unknown command kind ${describeValue(o["kind"])}`, "kind");
  }
}
