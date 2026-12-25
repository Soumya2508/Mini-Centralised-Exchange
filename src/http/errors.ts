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

import type { SubmissionOutcome } from "../queue/CommandBus.js";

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
    /** Present on an uncertain outcome: whether a keyed retry is safe. */
    readonly retryWithSameIdempotencyKey?: boolean;
    /** What to do about an uncertain outcome, in plain words. */
    readonly recovery?: string;
  };
}

export function sendError(
  res: Response, category: ErrorCategory, code: string, message: string,
  extra: { field?: string; idempotencyKeySupplied?: boolean } = {},
): void {
  const retryable = category === "queue-saturated" || category === "read-unavailable"
    || category === "durability-unknown";
  // Safe keyed recovery is only claimed when the original request actually
  // supplied a key. Without one, retrying an uncertain mutation may duplicate
  // it, so the guidance says to reconcile instead of retry.
  const keyed = extra.idempotencyKeySupplied === true;
  const body: ErrorBody = {
    error: {
      category, code, message,
      ...(extra.field === undefined ? {} : { field: extra.field }),
      retryable,
      ...(category === "durability-unknown"
        ? keyed
          ? {
            retryWithSameIdempotencyKey: true,
            recovery: "Retry the identical request with the SAME idempotency key. If the decision "
              + "was recorded, the original outcome is returned; if it was not, it executes once.",
          }
          : {
            retryWithSameIdempotencyKey: false,
            recovery: "This request supplied no idempotency key, so retrying it may execute it a "
              + "second time. Read back your orders and balances to establish what happened before "
              + "resubmitting. Supply an idempotency key to make recovery safe.",
          }
        : {}),
    },
  };
  res.status(STATUS[category]).json(body);
}

/**
 * Map a submission outcome onto a category, EXHAUSTIVELY.
 *
 * Typed on the outcome itself rather than on loose strings, so a new variant
 * fails to compile here instead of falling into a default. That matters:
 * DURABILITY_UNKNOWN arrives with status "poisoned", and an earlier version
 * checked for it under the "rejected" branch - where it could never match - so
 * every uncertain outcome was reported as a dead writer with no retry
 * guidance at all.
 */
export function categoriseSubmission(outcome: SubmissionOutcome): ErrorCategory {
  switch (outcome.status) {
    case "accepted": return "internal";          // not an error; callers handle it first
    case "invalid": return "invalid-input";
    case "rejected": return "business-rejection";
    case "idempotency-conflict": return "idempotency-conflict";
    case "queue-full":
    case "registry-full":
    case "shutting-down": return "queue-saturated";
    case "internal": return "internal";
    case "poisoned":
      // The distinction the contract already makes, and the one a caller most
      // needs: an admitted decision whose durability is unknown is not the
      // same as a request refused against an already-dead writer.
      return outcome.code === "DURABILITY_UNKNOWN" ? "durability-unknown" : "poisoned";
    default: {
      const exhaustive: never = outcome;
      void exhaustive;
      return "internal";
    }
  }
}

/**
 * String-based categorisation, retained for callers that hold only a status.
 *
 * Prefer `categoriseSubmission`, which is typed and exhaustive.
 */
export function categoriseOutcome(status: string, code?: string): ErrorCategory {
  if (status === "poisoned") {
    return code === "DURABILITY_UNKNOWN" ? "durability-unknown" : "poisoned";
  }
  if (status === "rejected") return "business-rejection";
  if (status === "invalid") return "invalid-input";
  if (status === "idempotency-conflict") return "idempotency-conflict";
  if (status === "queue-full" || status === "registry-full" || status === "shutting-down") {
    return "queue-saturated";
  }
  return "internal";
}
