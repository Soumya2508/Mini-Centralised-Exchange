import type { AuthoritativeState, ProjectionState } from "../lib/freshness.js";

/**
 * A badge saying where a panel's data came from and how current it is.
 *
 * Authoritative and projected data get visibly different badges because they
 * fail independently and mean different things. An authoritative balance is
 * the writer's own state and is never stale. A projected table is a read model
 * that lags, and saying which decision it reflects is more honest than showing
 * a number with no provenance.
 */
export function ProjectedBadge({ state }: { state: ProjectionState }): React.JSX.Element {
  switch (state.kind) {
    case "fresh":
      return (
        <span className="badge badge-projected" title="Read from the PostgreSQL read model">
          projected · decision {state.asOfDecisionSeq}
        </span>
      );
    case "not-fresh":
      return (
        <span
          className="badge badge-stale"
          title={`This view reflects decision ${state.asOfDecisionSeq}; your last command `
            + `is included once it reaches ${state.waitingFor}`}
        >
          projected · decision {state.asOfDecisionSeq}, behind {state.waitingFor}
        </span>
      );
    case "unavailable":
      return (
        <span className="badge badge-down" title={state.message}>
          projection unavailable
        </span>
      );
    default: {
      const exhaustive: never = state;
      void exhaustive;
      return <span />;
    }
  }
}

/**
 * Where an authoritative figure came from, and WHEN.
 *
 * "Authoritative" says the writer answered it rather than a projection. It
 * does NOT mean the figure stays current: nothing polls, so what is on screen
 * is a snapshot from the moment it was fetched, and the exchange may have
 * executed against this account since. Badging it "never stale" was wrong in
 * exactly the way the rest of this interface exists to avoid - it is the
 * authoritative value AT A POINT, and the point matters.
 */
export function AuthoritativeBadge(
  { state, fetchedAt, atDecisionSeq }: {
    state: AuthoritativeState;
    fetchedAt: Date | null;
    /** The writer's published decision when this was read, if known. */
    atDecisionSeq: number | null;
  },
): React.JSX.Element {
  if (state.kind !== "available") {
    return (
      <span className="badge badge-down" title={state.message}>
        authoritative read unavailable
      </span>
    );
  }
  const when = fetchedAt === null ? null : fetchedAt.toLocaleTimeString();
  return (
    <span
      className="badge badge-authoritative"
      title={"Answered by the writer rather than a projection. It is a snapshot from the "
        + "moment it was fetched, not a continuously updated figure."}
    >
      authoritative
      {atDecisionSeq === null ? "" : ` · decision ${String(atDecisionSeq)}`}
      {when === null ? "" : ` · ${when}`}
    </span>
  );
}

/**
 * The explanation shown when a projected panel is behind.
 *
 * Deliberately careful about what it claims. The watermark is the writer's
 * published decision sequence at the moment the command was acknowledged, so
 * it may already include other users' commands. Reaching it therefore proves
 * the user's command is included; NOT reaching it does not prove the command
 * is missing, only that inclusion is not yet certain.
 */
export function StaleNote(
  { state }: { state: ProjectionState },
): React.JSX.Element | null {
  if (state.kind !== "not-fresh") return null;
  return (
    <p className="stale-note">
      This table reflects the read model at decision <code>{state.asOfDecisionSeq}</code>.
      Your most recent command is certainly included once it reaches{" "}
      <code>{state.waitingFor}</code>. Until then it may or may not appear here — the figures
      shown are real, they are simply from an earlier point. Refresh to fetch again.
    </p>
  );
}
