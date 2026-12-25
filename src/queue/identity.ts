/**
 * Canonical command identity and the idempotency namespace.
 *
 * ── Why a namespace ────────────────────────────────────────────
 *
 * An idempotency key is a string a client chooses. Treating it as globally
 * unique would mean one client's "retry-1" collides with another's, so a key
 * is scoped by the authority domain it was submitted through and by the user
 * it acts for. Two users may both use "retry-1" and never meet.
 *
 * The domain is part of the scope, not decoration: a trading "retry-1" and an
 * administrative "retry-1" are different operations under different authority,
 * and conflating them would let a trading retry return a credit's outcome.
 *
 * ── Why canonical identity, and not a hash ─────────────────────
 *
 * The same command can arrive as different JSON - property order differs,
 * numbers arrive as strings - and two submissions that mean the same thing
 * must not be called a conflict. So identity is built from the VALIDATED
 * domain fields in a fixed order, never from the submitted text.
 *
 * No hash: the representation is already bounded and small (a few fixed
 * fields), so hashing would only add a collision risk for nothing. Comparison
 * is string equality on a canonical form.
 */

import type { TradingCommand, AdminCommand } from "../domain/validate.js";

/** Which entry point a key was submitted through. Part of its scope. */
export type AuthorityDomain = "trading" | "admin";

/** The longest key a client may supply. Bounded so a key cannot be a payload. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** Characters a key may contain. Deliberately narrow. */
export const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export class IdempotencyKeyError extends Error {
  constructor(message: string) { super(message); this.name = "IdempotencyKeyError"; }
}

/**
 * The scoped lookup key: domain, user, then the client's string.
 *
 * The separator is a character the key pattern forbids, so no combination of
 * legal parts can produce another pair's scope. Concatenation is unambiguous
 * because of that, not in spite of it.
 */
export function scopeKey(domain: AuthorityDomain, userId: number, key: string): string {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
    throw new IdempotencyKeyError(
      `an idempotency key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters of A-Z a-z 0-9 . _ : -`);
  }
  if (!Number.isSafeInteger(userId) || userId < 1) {
    throw new IdempotencyKeyError(`cannot scope a key to user ${userId}`);
  }
  return `${domain}\u0000${userId}\u0000${key}`;
}

/**
 * Canonical identity of a validated command.
 *
 * Built field by field in a fixed order from values that have already been
 * parsed into domain types, so JSON property order, numeric formatting and
 * whitespace cannot affect it. Equality of these strings means the two
 * submissions ask for the same thing.
 */
export function canonicalIdentity(command: TradingCommand | AdminCommand): string {
  switch (command.kind) {
    case "place":
      return ["place", command.userId, command.side, command.price.toString(), command.quantity.toString()].join("\u0000");
    case "cancel":
      return ["cancel", command.userId, command.orderId].join("\u0000");
    case "credit":
      return ["credit", command.userId, command.asset, command.amount.toString()].join("\u0000");
  }
}

/**
 * Rebuild a fresh raw command from validated data.
 *
 * The queue must not hold a reference to the caller's object: a caller that
 * mutates it after submitting would otherwise change what gets executed. Two
 * ways to prevent that - deep-copy the input, or reconstruct it from the
 * validated fields. Reconstruction is chosen because it is provably complete:
 * anything not in the validated command cannot survive into execution, so
 * there is no stray property to forget to copy.
 *
 * The Engine re-validates what it receives. That is deliberate: the Engine's
 * contract is that it validates its own input, and keeping it means the queue
 * cannot become a way to smuggle something past it.
 */
export function rebuildRaw(command: TradingCommand | AdminCommand): Record<string, unknown> {
  switch (command.kind) {
    case "place":
      return Object.freeze({
        kind: "place", userId: command.userId, side: command.side,
        price: command.price.toString(), quantity: command.quantity.toString(),
      });
    case "cancel":
      return Object.freeze({ kind: "cancel", userId: command.userId, orderId: command.orderId });
    case "credit":
      return Object.freeze({
        kind: "credit", userId: command.userId, asset: command.asset, amount: command.amount.toString(),
      });
  }
}
