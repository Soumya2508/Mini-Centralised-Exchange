# Stage A — frozen baseline

**Baseline commit:** `2785826` — the commit that first carried this file. Later
commits on `main` add documentation (the PostgreSQL design proposal) and the
SHA above remains the frozen baseline.
**Local tag:** `stage-a-baseline` (annotated). The push was refused by this
session's git proxy with HTTP 403; branch pushes work, tag pushes do not. The
tag therefore exists locally only and must be pushed from a normal clone:

```
git tag -a stage-a-baseline <commit> -m "Stage A baseline"
git push origin stage-a-baseline
```

## What this is

A **sequential, in-memory, non-durable** order-matching exchange, verified
against an independent reference implementation. It exists to be the semantic
yardstick for the architectural experiments that follow — a PostgreSQL
transactional baseline, and later a durable write-ahead-logged design.

## What this is not

Not production-ready, and no durable transaction guarantee of any kind is
claimed.

- **No durability.** Nothing is written anywhere. A process exit loses every
  balance, order and trade.
- **No recovery.** `initialCounters` sets where a fresh engine starts counting
  and nothing else. An engine with high counters and no state is a new engine
  that numbers from further along, not a recovered one.
- **No concurrency.** One thread, no locks, no isolation levels. Correctness
  rests on there being no suspension point in the critical section.
- **No network, no HTTP, no clients, no authentication.**
- **No rollback.** A failure after application has begun poisons the engine.
  Component staging detects a broken sequence; it cannot reverse one.

## Verification at the freeze

| | |
|---|---|
| Clean build (`build/` removed first) | succeeded |
| Strict typecheck (`tsc --noEmit`) | no errors |
| Tests | **573 passed, 0 failed**, 93 suites |
| Cancelled / skipped / todo | 0 / 0 / 0 |

Per file: units 32, market-config 77, validate 145, input-contract 53,
accounts 63, orderstore 50, orderbook 45, planner 40, engine 32,
differential 36.

### Randomized and differential coverage

| suite | evidence |
|---|---|
| Planner soak | 2,954 transactions committed, 2,166 fills, 651 sweeps, 365 self-trades, 544 refunds |
| Engine sequence | 459 accepted, 316 fills, 141 rejected |
| Differential, pre-built | 10,170 commands, 6,599 accepted, 4,451 fills, 1,252 sweeps, 1,160 self-trades, 787 refunds, 3,571 rejections across 7 codes |
| Differential, feedback-driven | 1,524 commands, 372 cancellations of confirmed active orders, 573 fills, 124 sweeps, 140 self-trades |

Both implementations are compared after **every** command on acceptance,
rejection code, trades and execution order, identifiers, balances, supply,
order lifecycle, best prices, the full book level by level, and all three
counters.

### Invariants confirmed at the freeze

Checked after every committed transaction in the soak, after every successful
engine operation, and after every differential command:

- all Accounts, OrderStore and OrderBook invariants, including the
  cross-component membership pass;
- **aggregate reservations** — each account's locked base equals the open
  quantity of its active sells, and its locked quote the exact reservations of
  its active buys, both rebuilt from the orders themselves;
- **uncrossed committed book** — best bid strictly below best ask whenever both
  exist;
- counter validity and monotonicity against a high-water mark;
- credited supply equals everything held.

### Fault injection

Eight tests exercise the failure policy end to end: faults during planning and
during preparation (internal failure, state and counters unchanged, engine
still usable), and faults after Accounts, after OrderStore and after OrderBook
commits (poisoned, ordinary reads and writes refused, diagnostics available and
self-declaring as potentially inconsistent).

The `afterBook` case is the instructive one: every component committed and only
the counters did not, so the components are mutually consistent while the
counters understate what happened. No component invariant can see that; the
counter invariant does.

### Harness fault detection

A test suite that has never failed proves nothing. Injected defects and the
layer that caught each:

| injected defect | caught by |
|---|---|
| execution at the taker's price | hand-written maker-price tests, and the differential (30 of 32) |
| reversed time priority within a level | differential only (26 of 32) |
| maker never paid | `PLAN_NOT_CONSERVATIVE` inside `plan` |
| taker credited twice | `PLAN_NOT_CONSERVATIVE` inside `plan` |
| order arithmetic corrupted, balances conserving | soak staging-refusal assertion |
| no over-reservation refund | differential (29 of 32) |
| cancellation releasing half | differential (27 of 32) |
| one-unit mutation during planning | purity assertion (19 tests) |

Reversed time priority is the one that matters most: it is invisible to every
conservation and reservation invariant, because the right total moves to the
wrong account. It is the reason the independent reference exists.

## Known limitations carried forward

1. **The empty-book measurement is unresolved.** Non-crossing placement with an
   empty book cost roughly twice the pre-populated variants and warm-up does
   not explain it. Not investigated per review 11; that scenario is no longer
   run and the observation stays recorded in `BENCHMARKS.md`.
2. **Throughput figures vary 10–90% between identical runs** on this container.
   Latency medians are the durable figures; `cmd/s` is an order of magnitude.
3. **Two defensive branches are unreachable** from any caller
   (`QUANTITY_DID_NOT_DECREASE`, and the reduce-to-zero quantity rule), a
   consequence of binding projected records to the staging token. Proven
   unreachable route by route rather than removed.
4. **`NOTIONAL_LIMIT_EXCEEDED` is unreachable** for validated input, since
   `settle(maxAlignedPrice, maxAlignedQuantity)` equals `maxNotional` exactly.
   Kept as a drift assertion between validation and market construction.
5. **The reference shares the settlement formula.** There is no second correct
   way to write `(p * q) / 10^baseDecimals`. A typo would diverge; an error in
   the formula would not. Covered by hand-calculated settlement tests instead.
6. **The reference does not model input-contract validation**, which is tested
   against the production path alone.
7. **Cancellation rejection codes distinguish missing from unauthorised
   orders** and are externally visible, so equal messages are cosmetic rather
   than a confidentiality guarantee. An API-surface decision for the HTTP layer.
