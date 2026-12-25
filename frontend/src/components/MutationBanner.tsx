import type { MutationState } from "../lib/freshness.js";

/**
 * The outcome of the last mutation, stated in the user's terms.
 *
 * Six distinguishable states. The one that earns the most space is
 * `uncertain`, because it is the one a user is least likely to have a mental
 * model for: it is neither a success nor a failure, and the right action
 * depends on whether a safe retry exists.
 */
export function MutationBanner(
  { state, onRetry, busy }: {
    state: MutationState | null;
    onRetry: (() => void) | null;
    busy: boolean;
  },
): React.JSX.Element | null {
  if (state === null) return null;

  switch (state.kind) {
    case "acknowledged":
      return (
        <div className="banner banner-ok" role="status">
          <strong>{state.duplicate ? "Already recorded" : "Accepted and durably recorded"}</strong>
          <p>
            {state.duplicate
              ? "This exact command had already been recorded under the same idempotency key, "
                + "so the original outcome is shown. It was not executed twice."
              : "The exchange has committed this decision to its log."}
          </p>
          <p className="muted">
            Projected views are fresh for this command once they reach decision{" "}
            <code>{state.refreshAfterDecisionSeq}</code>. Use Refresh to fetch them.
          </p>
        </div>
      );

    case "rejected":
      return (
        <div className="banner banner-reject" role="status">
          <strong>Refused — {state.code}</strong>
          <p>{state.message}</p>
          <p className="muted">
            The exchange understood this command and decided not to execute it. Nothing changed.
          </p>
        </div>
      );

    case "uncertain":
      return (
        <div className="banner banner-uncertain" role="alert">
          <strong>Outcome unknown — this may have been recorded</strong>
          <p>{state.message}</p>
          <p>
            <strong>This is not a failure and not a success.</strong> The command was admitted
            and may have reached durable storage. Do not assume it did not happen.
          </p>
          {state.retryWithSameKey
            ? (
              <>
                <p className="muted">{state.recovery}</p>
                {onRetry !== null && (
                  <button type="button" onClick={onRetry} disabled={busy}>
                    {busy ? "Retrying…" : "Retry with the same idempotency key"}
                  </button>
                )}
              </>
            )
            : (
              <p className="muted">
                <strong>No safe retry is available.</strong> {state.recovery} Resubmitting
                could execute this a second time.
              </p>
            )}
        </div>
      );

    case "saturated":
      return (
        <div className="banner banner-warn" role="alert">
          <strong>Admission refused — the exchange is saturated</strong>
          <p>{state.message}</p>
          <p className="muted">
            Nothing happened: this command was never admitted, so retrying it is safe.
          </p>
        </div>
      );

    case "poisoned":
      return (
        <div className="banner banner-error" role="alert">
          <strong>The exchange has stopped accepting commands</strong>
          <p>{state.message}</p>
          <p className="muted">
            This command did not happen. The writer has fail-stopped and must be restarted;
            its log is intact and recovery replays it.
          </p>
        </div>
      );

    case "invalid":
      return (
        <div className="banner banner-reject" role="alert">
          <strong>The request was rejected before it reached the exchange</strong>
          <p>
            {state.field === null ? state.message : <>
              <code>{state.field}</code>: {state.message}
            </>}
          </p>
          <p className="muted">Nothing happened. Correct the input and submit again.</p>
        </div>
      );

    default: {
      const exhaustive: never = state;
      void exhaustive;
      return null;
    }
  }
}
