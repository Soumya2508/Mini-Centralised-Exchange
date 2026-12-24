/**
 * The numeric conversion contract between PostgreSQL and TypeScript.
 *
 * Two kinds of number cross this boundary and they are handled differently:
 *
 *   FINANCIAL values (prices, quantities, balances, supply) are NUMERIC(38,0)
 *   in the database and bigint in TypeScript. They travel as exact decimal
 *   strings and are never touched by Number. A NUMERIC parsed into a double
 *   loses precision above 2^53 silently - the same class of bug as
 *   JSON.parse("9007199254740991.1") returning 9007199254740991.
 *
 *   IDENTIFIERS (order, trade, transaction, user) are BIGINT in the database
 *   and number in TypeScript, because the Stage A interfaces use number. They
 *   are parsed exactly from their string form, checked to be positive safe
 *   integers, and only then converted - so an identifier that could not
 *   survive the conversion is rejected rather than silently rounded.
 *
 * Floating-point arithmetic is never used for settlement anywhere.
 *
 * ── Why the driver is reconfigured ─────────────────────────────
 *
 * node-postgres parses NUMERIC and BIGINT into JavaScript numbers by default,
 * which would lose precision before this module ever saw the value. The type
 * parsers below are installed once, globally, to return raw strings instead.
 */

import pg from "pg";

/** PostgreSQL type OIDs. */
const OID_INT8 = 20;
const OID_NUMERIC = 1700;

let parsersInstalled = false;

/**
 * Make the driver return NUMERIC and BIGINT as strings.
 *
 * Idempotent and must run before any query. Called by the pool factory, so
 * ordinary use never has to remember.
 */
export function installExactTypeParsers(): void {
  if (parsersInstalled) return;
  pg.types.setTypeParser(OID_NUMERIC, (v: string) => v);
  pg.types.setTypeParser(OID_INT8, (v: string) => v);
  parsersInstalled = true;
}

export class NumericConversionError extends Error {
  constructor(message: string) { super(message); this.name = "NumericConversionError"; }
}

/**
 * Canonical decimal integer. No exponent, no fraction, no leading plus, no
 * leading zeros, and no "-0" - PostgreSQL never emits "-0" for zero, so
 * receiving it means the value did not come from where this code thinks.
 */
const CANONICAL_INTEGER = /^(0|-?[1-9][0-9]{0,39})$/;

/**
 * A financial value from the database, as an exact bigint.
 *
 * Rejects NaN, fractions, exponent notation and anything else NUMERIC can
 * produce that is not a plain integer. NUMERIC(38,0) rounds fractional input
 * on the way IN (1.7 becomes 2), so a fraction arriving here means the column
 * is not what this code thinks it is.
 */
export function toBigInt(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string") {
    throw new NumericConversionError(
      `${field}: expected a string from the driver, got ${typeof value}. ` +
      `installExactTypeParsers() must run before any query.`,
    );
  }
  if (value === "NaN") throw new NumericConversionError(`${field}: NUMERIC NaN is not a financial value`);
  if (!CANONICAL_INTEGER.test(value)) {
    throw new NumericConversionError(`${field}: "${value}" is not a canonical decimal integer`);
  }
  return BigInt(value);
}

/** A financial value for a query parameter. Exact decimal string. */
export function fromBigInt(value: bigint, field: string): string {
  if (typeof value !== "bigint") {
    throw new NumericConversionError(`${field}: expected a bigint, got ${typeof value}`);
  }
  return value.toString();
}

export const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * An identifier from the database, as a number.
 *
 * Parsed exactly first, then range-checked, then converted. A value above
 * MAX_SAFE_INTEGER is an error rather than a rounded number, because the
 * Stage A interfaces take `number` and a rounded identifier would collide
 * silently with its neighbours.
 */
export function toIdentifier(value: unknown, field: string): number {
  const exact = toBigInt(value, field);
  if (exact < 1n) throw new NumericConversionError(`${field}: identifier ${exact} is not positive`);
  if (exact > BigInt(MAX_SAFE)) {
    throw new NumericConversionError(
      `${field}: identifier ${exact} exceeds Number.MAX_SAFE_INTEGER (${MAX_SAFE}) and cannot be represented exactly`,
    );
  }
  return Number(exact);
}

/** An identifier for a query parameter. */
export function fromIdentifier(value: number, field: string): string {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new NumericConversionError(`${field}: ${value} is not a positive safe integer`);
  }
  return value.toString();
}

/**
 * A small count from an INTEGER (int4) column, such as seq_in_transaction.
 *
 * int4 tops out at 2^31-1, comfortably inside Number.MAX_SAFE_INTEGER, so the
 * driver's own parse to a JavaScript number is exact and is accepted here. A
 * string is accepted too, in case the column is ever widened to BIGINT and the
 * global parsers start returning one. Either way the value is validated; the
 * point of this function is that a count never silently becomes a float.
 */
export function toCount(value: unknown, field: string): number {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) {
      throw new NumericConversionError(`${field}: ${value} is not a non-negative integer`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new NumericConversionError(`${field}: ${value} is beyond exact integer range`);
    }
    return value;
  }
  const exact = toBigInt(value, field);
  if (exact < 0n || exact > BigInt(MAX_SAFE)) {
    throw new NumericConversionError(`${field}: ${exact} is out of range for a count`);
  }
  return Number(exact);
}
