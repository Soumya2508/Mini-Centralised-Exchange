/**
 * Exact decimal handling for the terminal.
 *
 * Financial values cross the wire as STRINGS and are converted to BigInt
 * integer units here. Nothing in this file produces or consumes a `number`
 * for a financial quantity, and nothing multiplies by a power of ten as a
 * float.
 *
 * The reason is not theoretical. The backend's own first attempt at a decimal
 * test used examples small enough that `Math.round` hid the error; the
 * failures appear above 2^53, where `12345678901234.567890` lands 1,322 units
 * away from its true value. A trading screen that formats a balance through a
 * float will eventually show a wrong balance, and the user has no way to tell.
 */

export class DecimalError extends Error {
  public readonly field: string;
  public constructor(field: string, message: string) {
    super(message);
    this.name = "DecimalError";
    this.field = field;
  }
}

/** At most 30 integer digits, at most 30 fractional, no sign, no exponent. */
const DECIMAL = /^(0|[1-9][0-9]{0,29})(\.[0-9]{1,30})?$/;
const MAX_LENGTH = 64;

/**
 * Parse a decimal string into integer units.
 *
 * Done by padding the fractional part to `decimals` digits and concatenating,
 * so the result is exact by construction. Multiplying by 10^decimals would
 * not be.
 */
export function parseUnits(value: string, decimals: number, field: string): bigint {
  if (typeof value !== "string") {
    throw new DecimalError(field, `${field} must be a string, not a number`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new DecimalError(field, `${field} is required`);
  if (trimmed.length > MAX_LENGTH) {
    throw new DecimalError(field, `${field} is too long`);
  }
  if (!DECIMAL.test(trimmed)) {
    throw new DecimalError(field, `${field} must be a positive decimal such as 50000.00`);
  }
  const dot = trimmed.indexOf(".");
  const whole = dot === -1 ? trimmed : trimmed.slice(0, dot);
  const fraction = dot === -1 ? "" : trimmed.slice(dot + 1);
  if (fraction.length > decimals) {
    throw new DecimalError(field,
      `${field} has ${fraction.length} decimal places but this market allows ${decimals}`);
  }
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}

/** Format integer units as a decimal string, exactly. */
export function formatUnits(units: bigint | string, decimals: number): string {
  const value = typeof units === "string" ? BigInt(units) : units;
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals === 0 ? "" : `.${digits.slice(digits.length - decimals)}`;
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

/**
 * The quote cost of `quantity` base units at `price`, in quote units.
 *
 * This is the settlement equation the engine uses: (p * q) / 10^baseDecimals.
 * It is exact only when the market's tick and lot sizes make it so, which the
 * market itself guarantees; here it is used for a preview, and the engine
 * remains the authority.
 */
export function settle(price: bigint, quantity: bigint, baseDecimals: number): bigint {
  return (price * quantity) / 10n ** BigInt(baseDecimals);
}

/** Whether `units` is an exact multiple of `step`, for tick and lot checks. */
export function isAligned(units: bigint, step: bigint): boolean {
  return step > 0n && units % step === 0n;
}

/** A thousands-separated rendering, for display only. Never re-parsed. */
export function group(decimalString: string): string {
  const dot = decimalString.indexOf(".");
  const whole = dot === -1 ? decimalString : decimalString.slice(0, dot);
  const rest = dot === -1 ? "" : decimalString.slice(dot);
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + rest;
}
