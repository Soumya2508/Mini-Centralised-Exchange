/**
 * The freshness contract.
 *
 * This application refreshes ONLY when the user asks it to. Nothing polls.
 * That makes the distinction between "what the exchange has accepted" and
 * "what the projected views currently show" visible rather than hidden, and it
 * is the honest presentation: the read models are eventually consistent, and a
 * screen that silently re-fetched would imply they were not.
 *
 * Six states have to be distinguishable, because conflating any two of them
 * misleads the user about what their money is doing.
 */
export type MutationState =
  /** The exchange accepted and durably recorded the command. */
  | { kind: "acknowledged"; refreshAfterDecisionSeq: number; duplicate: boolean }
  /** The exchange understood the command and refused it on its merits. */
  | { kind: "rejected"; code: string; message: string }
  /**
   * The command was admitted and may or may not have been recorded.
   *
   * NOT a failure and NOT a success. `retryWithSameKey` says whether a safe
   * recovery exists: it does only when the original request carried an
   * idempotency key, and this application always sends one, so it normally
   * does. When it does not, the only correct advice is to read back state.
   */
  | { kind: "uncertain"; message: string; retryWithSameKey: boolean; recovery: string }
  /** Admission was refused; nothing happened and retrying is safe. */
  | { kind: "saturated"; message: string }
  /** The writer has fail-stopped. This command did not happen. */
  | { kind: "poisoned"; message: string }
  /** The request itself was wrong. Nothing happened. */
  | { kind: "invalid"; field: string | null; message: string };

export type ProjectionState =
  /** Projected data at or beyond the watermark the user is waiting for. */
  | { kind: "fresh"; asOfDecisionSeq: number }
  /**
   * Projected data that does not yet include a command the user just sent.
   *
   * Shown as stale rather than hidden: the numbers are real, they are simply
   * from an earlier point, and saying so is better than an empty panel.
   */
  | { kind: "not-fresh"; asOfDecisionSeq: number; waitingFor: number }
  /** The projection cannot be read at all. */
  | { kind: "unavailable"; message: string };

/** Authoritative (writer-backed) reads have their own availability. */
export type AuthoritativeState =
  | { kind: "available" }
  | { kind: "unavailable"; message: string };

/**
 * Decide projection freshness.
 *
 * `waitingFor` is the watermark from the most recent acknowledgement. It is a
 * CONSERVATIVE target: the writer's published decision sequence at the moment
 * the command was acknowledged, which may already include other commands. So
 * reaching it proves the user's own command is included, while not reaching it
 * does not prove the command is missing - only that inclusion is not yet
 * certain. The wording in the UI reflects that.
 */
export function projectionFreshness(
  asOfDecisionSeq: number, waitingFor: number | null,
): ProjectionState {
  if (waitingFor === null || asOfDecisionSeq >= waitingFor) {
    return { kind: "fresh", asOfDecisionSeq };
  }
  return { kind: "not-fresh", asOfDecisionSeq, waitingFor };
}

/** Map an HTTP error category onto a mutation state. */
export function mutationFromError(
  category: string, code: string, message: string,
  extra: { field?: string | null; retryWithSameIdempotencyKey?: boolean; recovery?: string },
): MutationState {
  switch (category) {
    case "business-rejection":
      return { kind: "rejected", code, message };
    case "durability-unknown":
      return {
        kind: "uncertain", message,
        retryWithSameKey: extra.retryWithSameIdempotencyKey === true,
        recovery: extra.recovery ?? "",
      };
    case "queue-saturated":
      return { kind: "saturated", message };
    case "poisoned":
      return { kind: "poisoned", message };
    case "invalid-input":
      return { kind: "invalid", field: extra.field ?? null, message };
    case "idempotency-conflict":
      return { kind: "rejected", code, message };
    default:
      // read-unavailable and internal reach the caller as an authoritative or
      // projection state, not as a mutation outcome.
      return { kind: "poisoned", message };
  }
}
