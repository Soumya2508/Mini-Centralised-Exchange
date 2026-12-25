import type { StatusView } from "../api/client.js";
import type { AuthoritativeState } from "../lib/freshness.js";

/**
 * The operational panel.
 *
 * Shows the writer's own watermarks and, separately, where the projection sits
 * relative to them. The three projection situations are distinguished because
 * they call for different responses: no read model configured at all, one
 * configured but unreadable, and one working but behind.
 */
export function StatusPanel(
  { status, state }: { status: StatusView | null; state: AuthoritativeState },
): React.JSX.Element {
  if (state.kind === "unavailable" || status === null) {
    return (
      <section className="panel">
        <h2>Operational status</h2>
        <p className="banner banner-error">
          The exchange cannot be reached.{" "}
          {state.kind === "unavailable" ? state.message : ""}
        </p>
      </section>
    );
  }

  const w = status.writer;
  const p = status.projection;
  return (
    <section className="panel">
      <h2>Operational status</h2>

      <h3>Writer <span className="badge badge-authoritative">authoritative</span></h3>
      <p className="muted">
        These are the writer's own watermarks as of the last Refresh. Nothing on this page
        updates on its own.
      </p>
      <dl className="stats">
        <div><dt>appended</dt><dd>{w.appendedSeq}</dd></div>
        <div><dt>applied</dt><dd>{w.appliedSeq}</dd></div>
        <div><dt>durable</dt><dd>{w.durableSeq}</dd></div>
        <div><dt>published</dt><dd>{w.publishedSeq}</dd></div>
        <div><dt>queue depth</dt><dd>{w.queueDepth}</dd></div>
        <div><dt>in flight</dt><dd>{status.http.inFlight}</dd></div>
      </dl>
      <p className="muted">
        Only decisions up to <strong>durable {w.durableSeq}</strong> are known to have reached
        storage. <strong>Published {w.publishedSeq}</strong> is what the projector is
        authorised to read.
        {!status.http.acceptingCommands && (
          <> <strong>This writer is no longer accepting commands.</strong></>
        )}
      </p>

      <h3>Projection</h3>
      {p === null && (
        <p className="muted">
          <span className="badge badge-down">not configured</span>{" "}
          This server was started without a read model, so projected views are unavailable by
          configuration rather than by failure. Authoritative reads are served by the writer
          and are unaffected by this, though they have their own availability.
        </p>
      )}
      {p !== null && !p.available && (
        <p className="muted">
          <span className="badge badge-down">unavailable</span> {p.reason} A read model is
          configured but cannot be read right now. This does not affect trading: the writer is
          independent of it.
        </p>
      )}
      {p !== null && p.available && (
        <>
          <dl className="stats">
            <div><dt>as of decision</dt><dd>{p.asOfDecisionSeq}</dd></div>
            <div><dt>lag</dt><dd>{p.lagDecisions}</dd></div>
            <div><dt>latest trade</dt><dd>{p.latestTradeId ?? "—"}</dd></div>
            <div>
              <dt>caught up</dt>
              <dd className={p.caughtUp ? "ok" : "warn"}>{p.caughtUp ? "yes" : "no"}</dd>
            </div>
          </dl>
          <p className="muted">
            {p.caughtUp
              ? "The read model has consumed every decision the writer has published."
              : `The read model is ${p.lagDecisions} decision(s) behind what the writer has `
                + "published. Projected views will catch up without intervention."}
          </p>
        </>
      )}

      <h3>Group commit</h3>
      <dl className="stats">
        <div><dt>flushes</dt><dd>{status.groupCommit.flushes}</dd></div>
        <div><dt>synchronised</dt><dd>{status.groupCommit.decisionsSynchronised}</dd></div>
        <div><dt>mean batch</dt><dd>{status.groupCommit.meanBatchSize}</dd></div>
      </dl>

      <h3>Not implemented</h3>
      <ul className="limits">
        {Object.entries(status.limitations).map(([name, present]) => (
          <li key={name} className={present ? "ok" : "absent"}>
            {name.replace(/([A-Z])/g, " $1").toLowerCase()}: {present ? "yes" : "no"}
          </li>
        ))}
      </ul>
      <p className="muted">
        Demo identities are <strong>not authenticated</strong>: anyone who can reach this
        server can act as any demo user. It is for local demonstration only.
      </p>
    </section>
  );
}
