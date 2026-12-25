import { useCallback, useEffect, useRef, useState } from "react";

import * as api from "./api/client.js";
import type {
  BalanceView, DepthLevel, MarketInfo, OrderView, StatusView, TradeView,
} from "./api/client.js";
import { group } from "./lib/decimal.js";
import { loadAccount, saveAccount } from "./lib/account.js";
import type {
  AuthoritativeState, MutationState, ProjectionState,
} from "./lib/freshness.js";
import { projectionFreshness } from "./lib/freshness.js";
import { MutationBanner } from "./components/MutationBanner.js";
import { AuthoritativeBadge, ProjectedBadge, StaleNote } from "./components/Freshness.js";
import { StatusPanel } from "./components/StatusPanel.js";
import { OrderForm } from "./components/OrderForm.js";

/**
 * A pending mutation, kept so an uncertain outcome can be retried.
 *
 * The idempotency key is held HERE rather than regenerated at send time, which
 * is the whole mechanism by which an uncertain outcome becomes recoverable: a
 * retry must carry the key the original attempt carried, or it is a second
 * order rather than a second attempt at the first.
 */
interface Pending {
  readonly kind: "place" | "cancel";
  readonly idempotencyKey: string;
  /**
   * The account this mutation was submitted AS.
   *
   * Carried explicitly so a retry re-sends it under the original identity. A
   * retry that picked up whatever account is selected now would submit one
   * user's order as another - and because it reuses the original idempotency
   * key, the result would be attributed to the wrong person in a way the key
   * is specifically meant to prevent.
   */
  readonly account: string;
  readonly place?: { side: "buy" | "sell"; price: string; quantity: string };
  readonly orderId?: number;
}

/** What a projected endpoint last reported, before freshness is applied. */
type Reported =
  | { kind: "at"; asOfDecisionSeq: number }
  | { kind: "down"; message: string };

const PENDING: Reported = { kind: "down", message: "not fetched yet" };
const LOADING: Reported = { kind: "down", message: "loading this account" };

function reported(
  answer: { asOf: number | null; state: ProjectionState },
): Reported {
  if (answer.asOf !== null) return { kind: "at", asOfDecisionSeq: answer.asOf };
  return {
    kind: "down",
    message: answer.state.kind === "unavailable" ? answer.state.message : "unavailable",
  };
}

function freshnessOf(position: Reported, waitingFor: number | null): ProjectionState {
  if (position.kind === "down") return { kind: "unavailable", message: position.message };
  return projectionFreshness(position.asOfDecisionSeq, waitingFor);
}

export function App(): React.JSX.Element {
  const [market, setMarket] = useState<MarketInfo | null>(null);
  const [users, setUsers] = useState<Array<{ name: string; userId: number }>>([]);
  const [account, setAccount] = useState(() => loadAccount("alice"));
  const [fatal, setFatal] = useState<string | null>(null);

  const [balances, setBalances] = useState<readonly BalanceView[]>([]);
  const [authState, setAuthState] = useState<AuthoritativeState>({ kind: "available" });

  const [openOrders, setOpenOrders] = useState<readonly OrderView[]>([]);
  const [history, setHistory] = useState<readonly OrderView[]>([]);
  const [trades, setTrades] = useState<readonly TradeView[]>([]);
  const [book, setBook] = useState<{ bids: DepthLevel[]; asks: DepthLevel[] }>(
    { bids: [], asks: [] });

  /**
   * What each projected panel last reported, kept RAW.
   *
   * Freshness is derived from these and the current watermark rather than
   * stored alongside the data. Storing the computed state was wrong: a panel
   * fetched before a mutation kept the "fresh" badge it was given at fetch
   * time, so the moment the user placed an order every projected view still
   * claimed to be current while visibly not containing the new order. The
   * watermark changes without any fetch happening, so anything derived from it
   * has to be derived at render.
   */
  const [positions, setPositions] = useState<{
    open: Reported; history: Reported; trades: Reported; book: Reported;
  }>({ open: PENDING, history: PENDING, trades: PENDING, book: PENDING });
  const [status, setStatus] = useState<StatusView | null>(null);
  const [statusState, setStatusState] = useState<AuthoritativeState>({ kind: "available" });

  const [mutation, setMutation] = useState<MutationState | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [waitingFor, setWaitingFor] = useState<number | null>(null);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  /** When the balances on screen were read. They are a snapshot from then. */
  const [balancesAt, setBalancesAt] = useState<Date | null>(null);
  const pending = useRef<Pending | null>(null);

  /**
   * Which fetch is current.
   *
   * Every refresh takes a number; a response applies its results only if its
   * number is still the latest. Without this, switching from alice to bob
   * while alice's requests were in flight let alice's balances and orders
   * land afterwards and render under bob's name - the user would be looking
   * at someone else's money with no indication anything was wrong.
   */
  const generation = useRef(0);

  /** The selected account, readable from callbacks without re-creating them. */
  const accountRef = useRef(account);
  useEffect(() => { accountRef.current = account; }, [account]);

  // ── loading ──

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [m, u] = await Promise.all([api.getMarket(), api.getDemoUsers()]);
        if (cancelled) return;
        setMarket(m);
        setUsers(u);
      } catch (error) {
        if (!cancelled) {
          setFatal(error instanceof Error ? error.message : String(error));
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  /**
   * Fetch everything, once, because the user asked.
   *
   * Nothing polls. The freshness of each panel is reported rather than hidden,
   * and the user decides when to look again - which is the honest presentation
   * of an eventually consistent read model.
   */
  const refresh = useCallback(async (user: string): Promise<void> => {
    const mine = ++generation.current;
    const current = () => generation.current === mine;
    setRefreshing(true);
    try {
      const [b, o, h, t, d, s] = await Promise.all([
        api.getBalances(user),
        api.getOpenOrders(user),
        api.getOrderHistory(user),
        api.getTrades(),
        api.getOrderBook(),
        api.getStatus(),
      ]);
      // Discard everything if the selection moved while these were in flight.
      // Applying them would attribute one account's data to another.
      if (!current()) return;
      setBalances(b.balances);
      setAuthState(b.state);
      setBalancesAt(b.state.kind === "available" ? new Date() : null);
      setOpenOrders(o.data ?? []);
      setHistory(h.data ?? []);
      setTrades(t.data ?? []);
      setBook(d.data ?? { bids: [], asks: [] });
      setPositions({
        open: reported(o), history: reported(h), trades: reported(t), book: reported(d),
      });
      setStatus(s.status);
      setStatusState(s.state);
      setLastRefresh(new Date());
    } finally {
      if (current()) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (market === null) return;
    void refresh(account);
  }, [market, account, refresh]);

  // ── mutations ──

  const send = useCallback(async (job: Pending): Promise<void> => {
    pending.current = job;
    setBusy(true);
    setMutation(null);
    try {
      // job.account, NOT the currently selected account: this mutation belongs
      // to the identity that submitted it, and a retry must re-send it as
      // that identity under the same key.
      const result = job.kind === "place" && job.place !== undefined
        ? await api.placeOrder(job.account, { ...job.place, idempotencyKey: job.idempotencyKey })
        : await api.cancelOrder(job.account, job.orderId ?? 0, job.idempotencyKey);
      setMutation(result.state);
      if (result.state.kind === "acknowledged") {
        // The watermark every projected panel is now measured against.
        setWaitingFor(result.state.refreshAfterDecisionSeq);
        pending.current = null;
      }
      // Authoritative balances are re-read after EVERY outcome, not only a
      // successful one.
      //
      // Leaving them alone after an uncertain or poisoned outcome left the
      // panel showing figures from before the command while still badged
      // "authoritative - never stale", which is the one claim that must not be
      // made loosely. Re-reading also surfaces the honest answer when the
      // writer has fail-stopped: the read itself fails, and the panel says
      // the authoritative read is unavailable rather than showing numbers
      // that nothing currently stands behind.
      // Only if the selection has not moved on. The account cannot change
      // while busy, but it can between the response arriving and this read
      // completing.
      const b = await api.getBalances(job.account);
      if (job.account === accountRef.current) {
        setBalances(b.balances);
        setAuthState(b.state);
        setBalancesAt(b.state.kind === "available" ? new Date() : null);
      }
    } finally {
      setBusy(false);
    }
  }, []);

  const retry = useCallback((): void => {
    const job = pending.current;
    if (job !== null) void send(job);
  }, [send]);

  if (fatal !== null) {
    return (
      <main className="shell">
        <div className="banner banner-error">
          <strong>The exchange could not be reached.</strong>
          <p>{fatal}</p>
          <p className="muted">
            Check that the API is running and reachable, then reload.
          </p>
        </div>
      </main>
    );
  }

  if (market === null) {
    return <main className="shell"><p className="muted">Loading the market…</p></main>;
  }

  // Derived, not stored: the watermark moves when a mutation is acknowledged,
  // with no fetch in between, so every projected badge has to be recomputed
  // from the current watermark each render.
  const openState = freshnessOf(positions.open, waitingFor);
  const historyState = freshnessOf(positions.history, waitingFor);
  const tradesState = freshnessOf(positions.trades, waitingFor);
  const bookState = freshnessOf(positions.book, waitingFor);

  const canRetry = mutation?.kind === "uncertain" && mutation.retryWithSameKey;

  return (
    <main className="shell">
      <header className="top">
        <div>
          <h1>{market.base}/{market.quote}</h1>
          <p className="muted">
            tick {market.tickSize} · lot {market.lotSize} · {market.baseDecimals}/
            {market.quoteDecimals} decimals
          </p>
        </div>
        <div className="account">
          <label htmlFor="account">Acting as</label>
          <select
            id="account" value={account}
            // Disabled while a mutation is unresolved. The simpler guarantee:
            // a mutation cannot be misattributed if the identity cannot change
            // while it is outstanding.
            disabled={busy || mutation?.kind === "uncertain"}
            onChange={(e) => {
              // Invalidate anything in flight, then clear the data that
              // belongs to the account being left. Leaving it on screen under
              // the new name would present one account's balances and orders
              // as another's for as long as the fetch takes.
              generation.current += 1;
              setAccount(e.target.value);
              saveAccount(e.target.value);
              setMutation(null);
              setWaitingFor(null);
              pending.current = null;
              setBalances([]);
              setOpenOrders([]);
              setHistory([]);
              setPositions((p) => ({
                ...p,
                open: LOADING, history: LOADING,
              }));
              setAuthState({ kind: "unavailable", message: "loading this account" });
              setBalancesAt(null);
            }}
          >
            {users.map((u) => (
              <option key={u.name} value={u.name}>{u.name} (user {u.userId})</option>
            ))}
          </select>
          <p className="muted tabnote">
            This selection belongs to <strong>this browser tab only</strong>. Open a second tab
            to act as another account at the same time.
          </p>
        </div>
        <div className="refresh">
          <button
            type="button" className="primary"
            onClick={() => { void refresh(account); }}
            disabled={refreshing}
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
          <p className="muted">
            {lastRefresh === null
              ? "Nothing fetched yet"
              : `Last fetched ${lastRefresh.toLocaleTimeString()}`}
            <br />Nothing updates on its own.
          </p>
        </div>
      </header>

      <MutationBanner state={mutation} onRetry={canRetry ? retry : null} busy={busy} />

      <div className="columns">
        <div className="column">
          <OrderForm
            market={market} balances={balances} busy={busy}
            balancesKnown={authState.kind === "available"}
            onSubmit={(order) => {
              void send({
                kind: "place",
                idempotencyKey: api.newIdempotencyKey("place"),
                account,
                place: order,
              });
            }}
          />

          <section className="panel">
            <h2>
              Balances{" "}
              <AuthoritativeBadge
                state={authState} fetchedAt={balancesAt}
                atDecisionSeq={status?.writer.publishedSeq ?? null}
              />
            </h2>
            {authState.kind === "unavailable"
              ? (
                <p className="banner banner-error">
                  Authoritative balances cannot be read: {authState.message}.{" "}
                  These come from the writer itself, so this is not a projection problem.
                </p>
              )
              : (
                <table>
                  <thead>
                    <tr><th>asset</th><th className="num">available</th><th className="num">locked</th></tr>
                  </thead>
                  <tbody>
                    {balances.length === 0 && (
                      <tr><td colSpan={3} className="muted">No balances.</td></tr>
                    )}
                    {balances.map((b) => (
                      <tr key={b.asset}>
                        <td>{b.asset}</td>
                        <td className="num">{group(b.available)}</td>
                        <td className="num">{group(b.locked)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            <p className="muted">
              Answered by the writer rather than a projection, so it reflects every decision the
              exchange had made when it was read — but it is a snapshot from that moment, not a
              live figure. Nothing refreshes on its own. Funds are reserved before matching,
              which is why a resting order shows as locked.
            </p>
          </section>
        </div>

        <div className="column">
          <section className="panel">
            <h2>Order book <ProjectedBadge state={bookState} /></h2>
            <StaleNote state={bookState} />
            {bookState.kind === "unavailable"
              ? <ProjectionDown message={bookState.message} />
              : (
                <div className="book">
                  <table>
                    <thead>
                      <tr><th>bid</th><th className="num">qty</th><th className="num">orders</th></tr>
                    </thead>
                    <tbody>
                      {book.bids.length === 0 && (
                        <tr><td colSpan={3} className="muted">No bids.</td></tr>
                      )}
                      {book.bids.map((l) => (
                        <tr key={`b${l.priceUnits}`}>
                          <td className="buy">{group(l.price)}</td>
                          <td className="num">{group(l.quantity)}</td>
                          <td className="num">{l.orders}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <table>
                    <thead>
                      <tr><th>ask</th><th className="num">qty</th><th className="num">orders</th></tr>
                    </thead>
                    <tbody>
                      {book.asks.length === 0 && (
                        <tr><td colSpan={3} className="muted">No asks.</td></tr>
                      )}
                      {book.asks.map((l) => (
                        <tr key={`a${l.priceUnits}`}>
                          <td className="sell">{group(l.price)}</td>
                          <td className="num">{group(l.quantity)}</td>
                          <td className="num">{l.orders}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </section>

          <section className="panel">
            <h2>Your open orders <ProjectedBadge state={openState} /></h2>
            <StaleNote state={openState} />
            {openState.kind === "unavailable"
              ? <ProjectionDown message={openState.message} />
              : (
                <table>
                  <thead>
                    <tr>
                      <th>id</th><th>side</th><th className="num">price</th>
                      <th className="num">open</th><th>status</th><th />
                    </tr>
                  </thead>
                  <tbody>
                    {openOrders.length === 0 && (
                      <tr><td colSpan={6} className="muted">No open orders.</td></tr>
                    )}
                    {openOrders.map((o) => (
                      <tr key={o.orderId}>
                        <td>{o.orderId}</td>
                        <td className={o.side === "buy" ? "buy" : "sell"}>{o.side}</td>
                        <td className="num">{group(o.price)}</td>
                        <td className="num">{group(o.openQuantity)}</td>
                        <td>{o.status}</td>
                        <td>
                          <button
                            type="button" disabled={busy}
                            onClick={() => {
                              void send({
                                kind: "cancel",
                                idempotencyKey: api.newIdempotencyKey("cancel"),
                                account,
                                orderId: o.orderId,
                              });
                            }}
                          >
                            Cancel
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            <p className="muted">
              Cancelling an order that has already filled is refused, not silently ignored.
            </p>
          </section>

          <section className="panel">
            <h2>Recent trades <ProjectedBadge state={tradesState} /></h2>
            <StaleNote state={tradesState} />
            {tradesState.kind === "unavailable"
              ? <ProjectionDown message={tradesState.message} />
              : (
                <table>
                  <thead>
                    <tr>
                      <th>id</th><th className="num">price</th><th className="num">qty</th>
                      <th className="num">value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trades.length === 0 && (
                      <tr><td colSpan={4} className="muted">No trades yet.</td></tr>
                    )}
                    {trades.map((t) => (
                      <tr key={t.tradeId}>
                        <td>{t.tradeId}</td>
                        <td className="num">{group(t.price)}</td>
                        <td className="num">{group(t.quantity)}</td>
                        <td className="num">{group(t.quoteAmount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            <p className="muted">
              Every trade executes at the <strong>maker's</strong> price, not the taker's. This
              list is a snapshot of the read model at the decision shown, not a live feed.
            </p>
          </section>

          <section className="panel">
            <h2>Your order history <ProjectedBadge state={historyState} /></h2>
            <StaleNote state={historyState} />
            {historyState.kind === "unavailable"
              ? <ProjectionDown message={historyState.message} />
              : (
                <table>
                  <thead>
                    <tr>
                      <th>id</th><th>side</th><th className="num">price</th>
                      <th className="num">filled</th><th className="num">of</th><th>status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.length === 0 && (
                      <tr><td colSpan={6} className="muted">No orders yet.</td></tr>
                    )}
                    {history.map((o) => (
                      <tr key={o.orderId}>
                        <td>{o.orderId}</td>
                        <td className={o.side === "buy" ? "buy" : "sell"}>{o.side}</td>
                        <td className="num">{group(o.price)}</td>
                        <td className="num">{group(o.executedQuantity)}</td>
                        <td className="num">{group(o.quantity)}</td>
                        <td>{o.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
          </section>
        </div>

        <div className="column">
          <StatusPanel status={status} state={statusState} />
        </div>
      </div>
    </main>
  );
}

function ProjectionDown({ message }: { message: string }): React.JSX.Element {
  return (
    <p className="banner banner-warn">
      <strong>This view is unavailable.</strong> {message}
      <br />
      <span className="muted">
        Projected views come from the PostgreSQL read model. Trading is unaffected: the writer
        and its authoritative reads are independent of it.
      </span>
    </p>
  );
}
