# Stage G proposal — CQRS read models

Proposal only. Nothing in this document is implemented.

## The problem

Every read today goes through the single writer. `balanceOf`, `allOrders`,
`counters` and the order-book views are methods on the bus, answered on the same
thread that executes decisions. That is why they are consistent — and it is also
a throughput ceiling, because a read costs the writer the same attention a
decision does.

Worse, the reads that matter most to an exchange's users are the ones that
would cost the most: an order book depth view, a user's open orders, a trade
feed. A market-data consumer polling depth is directly in contention with order
execution.

## The constraint that shapes the design

Stage E established a **durable boundary**: the published watermark, behind
which every decision is fsynced and visible, and nothing speculative is. Stage F
established an **incremental reader**: `scanIncrementally` streams bounded
chunks of the log up to a supplied offset, which is the reason it takes an
`untilOffset` at all.

Those two facts together give the design its shape. A read model does not need
access to engine state, and it must not have it — it needs the log up to the
durable boundary. So:

> **Read models are built by independently replaying the WAL to the published
> watermark, never by reading the writer's state.**

This keeps the single-writer invariant intact by construction: a read model
cannot race the writer because it never touches it.

## Proposed structure

1. **`ReadModelFeed`** — publishes `(decisionSeq, offset)` of the durable
   boundary as it advances. The bus already tracks this; the feed only needs to
   expose a notification rather than require polling.
2. **`ReadModelBuilder`** — given a starting offset and a target offset, streams
   decisions through `scanIncrementally` and folds them into a projection.
   Resumable: it holds its own `(decisionSeq, offset)` cursor and continues from
   it, so steady-state cost is proportional to new decisions, not history.
3. **Projections**, each a pure fold with no engine dependency:
   - `DepthProjection` — aggregated bids/asks by price level
   - `UserOrdersProjection` — open orders by user
   - `TradeFeedProjection` — a bounded ring of recent trades
   - `BalanceProjection` — available/locked by user and asset
4. **Snapshot reuse** — a projection can start from a Stage F checkpoint rather
   than offset zero, using the same validation path, so a cold read model does
   not replay all history either.

## What this explicitly does not promise

- **Read models are behind the writer**, by one batch at minimum. This is
  *stale by design*, and any API exposing them must report the
  `decisionSeq` the answer is valid as of, so a caller can tell how stale. A
  read model must never be presented as a transactional read.
- **Reads that must be consistent with a decision stay on the writer.**
  Reserving funds reads balances; that read cannot come from a projection, ever.
- No HTTP, no WebSocket, no network layer. Stage G is the projection machinery
  only; transport is a later stage.

## What would need proving before accepting it

- A projection folded from the log must equal the writer's own view at the same
  `decisionSeq`, differentially, over a large random workload.
- Steady-state projection cost must be proportional to new decisions, measured,
  not assumed.
- Projection lag under load must be measured, including its tail — a mean lag
  figure would hide exactly the behaviour that matters.
- Executing decisions must be measurably unaffected by an attached read model,
  with the noise floor established first, as Part 8.3 had to.
