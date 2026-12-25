/**
 * Exact conversion between human decimal strings and integer units.
 *
 * ── Why strings, and why no floating point ───────────────────────
 *
 * A price of "68250.01" with 6 quote decimals is 68250010000 units. Computed
 * as `Math.round(68250.01 * 1e6)` that happens to work; `0.07 * 1e2` does not
 * (it is 7.000000000000001), and `4.35 * 100` is 434.99999999999994. There is
 * no safe threshold, only inputs that have not failed yet, so this module
 * never multiplies: it splits the string on the decimal point, pads the
 * fractional part, and concatenates.
 *
 * JSON numbers are refused outright for financial fields. By the time a number
 * reaches this code it has already passed through a double, so "0.1000000001"
 * and 0.1000000001 are not the same input - and the second has already lost
 * what made it distinguishable.
 */

export class ValidationError extends Error {
  public readonly field: string;
  public readonly code: string;

  public constructor(field: string, code: string, message: string) {
    super(message);
    this.name = "ValidationError";
    this.field = field;
    this.code = code;
  }
}

/** Plain decimal only: no exponent, no sign, no separators, no blanks. */
const DECIMAL = /^(0|[1-9][0-9]{0,29})(\.[0-9]{1,30})?$/;
/** Longest decimal string accepted, before any other check. */
const MAX_DECIMAL_LENGTH = 64;

/**
 * Parse a decimal string into integer units at `decimals` scale.
 *
 * Rejects anything that is not a plain non-negative decimal, anything with
 * more fractional digits than the scale allows (silently truncating would turn
 * a typo into a different order), and anything that is not a string at all.
 */
export function parseDecimalToUnits(
  value: unknown, decimals: number, field: string,
): bigint {
  if (typeof value === "number") {
    throw new ValidationError(
      field, "NUMBER_NOT_ALLOWED",
      `${field} must be a decimal STRING, not a JSON number: a number has already passed through `
      + "a double and may have lost precision before it arrived",
    );
  }
  if (typeof value !== "string") {
    throw new ValidationError(field, "NOT_A_STRING", `${field} must be a decimal string`);
  }
  if (value.length === 0 || value.length > MAX_DECIMAL_LENGTH) {
    throw new ValidationError(
      field, "LENGTH", `${field} must be 1..${MAX_DECIMAL_LENGTH} characters, got ${value.length}`);
  }
  if (!DECIMAL.test(value)) {
    throw new ValidationError(
      field, "MALFORMED",
      `${field} must be a plain decimal such as "68250.00": no sign, exponent, separators or spaces`,
    );
  }

  const dot = value.indexOf(".");
  const whole = dot === -1 ? value : value.slice(0, dot);
  const fraction = dot === -1 ? "" : value.slice(dot + 1);
  if (fraction.length > decimals) {
    throw new ValidationError(
      field, "TOO_PRECISE",
      `${field} has ${fraction.length} decimal places but this market allows ${decimals}`,
    );
  }
  // Pad, never multiply.
  const padded = `${whole}${fraction.padEnd(decimals, "0")}`;
  return BigInt(padded);
}

/** Render integer units as a decimal string at `decimals` scale. */
export function formatUnitsToDecimal(units: bigint, decimals: number): string {
  if (units < 0n) throw new RangeError("units must be non-negative");
  if (decimals === 0) return units.toString();
  const digits = units.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals);
  return `${whole}.${fraction}`;
}

/** A positive integer identifier from JSON, with no silent coercion. */
export function parseIdentifier(value: unknown, field: string): number {
  if (typeof value === "string") {
    if (!/^[1-9][0-9]{0,15}$/.test(value)) {
      throw new ValidationError(field, "MALFORMED", `${field} must be a positive integer`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new ValidationError(field, "RANGE", `${field} is too large to be exact`);
    }
    return parsed;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(
      field, "MALFORMED", `${field} must be a positive integer within the safe range`);
  }
  return value;
}

/** A bounded, non-empty string: asset codes, idempotency keys and the like. */
export function parseBoundedString(
  value: unknown, field: string, maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new ValidationError(field, "NOT_A_STRING", `${field} must be a string`);
  }
  if (value.length === 0 || value.length > maxLength) {
    throw new ValidationError(
      field, "LENGTH", `${field} must be 1..${maxLength} characters, got ${value.length}`);
  }
  return value;
}

/** One of a fixed set, compared exactly. */
export function parseEnum<T extends string>(
  value: unknown, field: string, allowed: readonly T[],
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(
      field, "NOT_ALLOWED", `${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

/**
 * Refuse a body with keys the endpoint does not define.
 *
 * An unknown key is usually a typo or a client built against a different
 * version, and silently ignoring it means a request does something other than
 * what its author wrote - a `userId` field that the identity resolver ignores
 * is exactly the kind of thing that must be refused rather than dropped.
 */
export function rejectUnknownKeys(
  body: Record<string, unknown>, allowed: readonly string[], field = "body",
): void {
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new ValidationError(
      field, "UNKNOWN_FIELDS",
      `${field} has unrecognised field(s): ${unknown.join(", ")}. Allowed: ${allowed.join(", ")}`,
    );
  }
}

/** A plain JSON object, with no prototype tricks. */
export function asObject(value: unknown, field = "body"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(field, "NOT_AN_OBJECT", `${field} must be a JSON object`);
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new ValidationError(field, "NOT_PLAIN", `${field} must be a plain object`);
  }
  return value as Record<string, unknown>;
}
