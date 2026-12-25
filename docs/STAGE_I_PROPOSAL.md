# Stage I proposal — React trading dashboard

Proposal only. Nothing here is implemented.

## Scope

A clean React interface resembling a simplified professional trading terminal,
served against the real REST backend. The frontend is not the central
engineering contribution and should not pretend to be.

Included: BTC/USDT market information; demo account selection; buy and sell
limit-order forms; order-book depth; available and locked balances; open
orders; cancellation; historical orders; recent trades; manual refresh; clear
loading, error and stale-data states; a modest projection-status indicator; a
consistent responsive layout.

A small separate operational page may show queue depth, batch statistics,
published sequence and projection lag. Those metrics must not dominate the
trading interface.

## The data-refresh contract

There is no automatic polling, no WebSocket and no streaming. Data is fetched
when a page opens, after the user's own operations, when the selected account
changes, and when the user asks.

The consequence has to be handled explicitly in the UI rather than wished away:
**an immediate fetch after an acknowledged order may still return an older
projected state.** The interface must distinguish three things:

1. the command was acknowledged — from the command's own response;
2. the projection has not caught up — from `caughtUp` and `lagDecisions`;
3. the command failed — from an error category.

A projection that is behind must never be displayed as evidence that an order
failed, and stale data must never be displayed as current market state. Where
`asOfDecisionSeq` is behind the sequence the user's own mutation reported, the
view says so and offers a refresh.

## What must not be built

Authentication. WebSockets or Server-Sent Events. Automatic periodic polling.
Rate limiting. Animated or artificial traders. Real market feeds. Real money,
payments or withdrawals. Candlestick charts. Portfolio analytics. Decorative
animation. Hardcoded successful responses or fake market activity of any kind.

## What would need proving

- Every displayed figure comes from the API, with no client-side financial
  arithmetic: decimal strings are rendered, never reparsed into numbers and
  recomputed.
- The three states above are distinguishable in the interface, not only in the
  payload.
- The interface behaves correctly when the read model is unavailable: trading
  still works, projected panels show their own failure.
- A reproducible local Docker Compose setup brings up the exchange, the
  projector and the frontend together, with ports scoped to loopback.
