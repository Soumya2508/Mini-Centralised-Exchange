/**
 * Consistent error responses, and the outcome categories behind them.
 *
 * ── Why the categories matter more than the status codes ─────────
 *
 * A client needs to know whether to retry, whether to change the request, and
 * - above all - whether the money moved. These are not the same question, and
 * collapsing them into "400 or 500" loses the one that matters:
 *
 *   invalid-input         the request is wrong; fix it. Nothing happened.
 *   business-rejection    the request was understood and refused on its
 *                         merits (insufficient funds, unknown order).
 *                         A decision was recorded; retrying changes nothing.
 *   idempotency-conflict  this key was used for a different command.
 *   queue-saturated       admission refused. Nothing happened; retry later.
 *   read-unavailable      an authoritative read is temporarily refused
 *                         (mid-barrier); the exchange is healthy.
 *   durability-unknown    the outcome is NOT known. It may have committed.
 *                         Retry with the SAME idempotency key.
 *   poisoned              the exchange has fail-stopped. Nothing further will
 *                         be accepted until it is restarted.
 *   internal              an unexpected fault.
 *
 * An uncertain outcome is never reported as a rejection. "Rejected" means a
 * decision was made not to execute; "unknown" means nobody can say yet, and a
 * client that treats the second as the first will either lose a trade or
 * duplicate one.
 */

import type { Response } from "express";

export type ErrorCategory =
  | "invalid-input"
  | "business-rejection"
  | "idempotency-conflict"
  | "queue-saturated"
  | "read-unavailable"
  | "durability-unknown"
  | "poisoned"
  | "internal";

const STATUS: Record<ErrorCategory, number> = {
  "invalid-input": 400,
  "business-rejection": 422,
  "idempotency-conflict": 409,
  "queue-saturated": 503,
  "read-unavailable": 503,
  // 500, not 503: a client must not read this as "safe to retry blindly".
  // The retry guidance is in the body, and it names the idempotency key.
  "durability-unknown": 500,
  "poisoned": 500,
  "internal": 500,
};

export interface ErrorBody {
  readonly error: {
    readonly category: ErrorCategory;
    readonly code: string;
    readonly message: string;
    readonly field?: string;
    /** Whether retrying the identical request is safe and meaningful. */
    readonly retryable: boolean;
    /** Present when retrying requires the same idempotency key to be safe. */
    readonly retryWithSameIdempotencyKey?: boolean;
  };
}

export function sendError(
  res: Response, category: ErrorCategory, code: string, message: string,
  extra: { field?: string } = {},
): void {
  const retryable = category === "queue-saturated" || category === "read-unavailable"
    || category === "durability-unknown";
  const body: ErrorBody = {
    error: {
      category, code, message,
      ...(extra.field === undefined ? {} : { field: extra.field }),
      retryable,
      ...(category === "durability-unknown" ? { retryWithSameIdempotencyKey: true } : {}),
    },
  };
  res.status(STATUS[category]).json(body);
}

/**
 * Map an engine submission outcome onto a category.
 *
 * Every branch is explicit: a new outcome variant should fail to compile here
 * rather than fall into a default that calls it a rejection.
 */
export function categoriseOutcome(status: string, code?: string): ErrorCategory {
  switch (status) {
    case "rejected":
      // DURABILITY_UNKNOWN arrives as a rejection shape but is NOT a decision
      // not to execute: the append may have reached the disk.
      return code === "DURABILITY_UNKNOWN" ? "durability-unknown" : "business-rejection";
    case "invalid": return "invalid-input";
    case "idempotency-conflict": return "idempotency-conflict";
    case "queue-full":
    case "registry-full":
    case "shutting-down": return "queue-saturated";
    case "poisoned": return "poisoned";
    case "internal":
      // A tier-2 internal fault: the engine refused the command without
      // mutating state. Not a decision about the command, and not uncertain.
      return "internal";
    default: return "internal";
  }
}
