# Stage A — Low-Level Design

**Scope:** a pure, sequential, in-memory exchange engine. No HTTP, no WAL, no
PostgreSQL, no concurrency. A library plus a test harness.

**Status:** revision 3, addressing Independent Technical Review 04. Sections
A-D approved; `domain/units.ts` and `domain/validate.ts` approved for
implementation. All other modules remain design-only.

**Relationship to the previous implementation:** none. This is a clean design.
The previous engine is preserved at commit `e385148` as historical reference.
No file from it is carried forward.

---

## Change log — revision 3

| # | Change | Source |
|---|---|---|
| 16 | Crossing condition now checked before the head node of **every** level, including the first | Review 04 §2A |
| 17 | Idempotency claim corrected — absolute values do not grant it; sequence verification, unique ids, duplicate handling and an atomic cursor do | Review 04 §2B |
| 18 | Documented that `MAX_BALANCE` is unreachable by ordinary trading while it equals `MAX_SUPPLY`; boundary tests must use a reduced test market | Review 04 §2C |
| 19 | Apply sequence now includes credited supply, captures `previousOpenQty` before writing, adjusts cached level totals, and checks the **combined** balance limit | Review 04 §2D |
| 20 | Counter exhaustion reclassified from poison to tier-1 rejection; a counter may only be allocated if the resulting value stays safe; stale plan distinguished from post-mutation failure | Review 04 §2E |

## Change log — revision 2

| # | Change | Source |
|---|---|---|
| 1 | `TransactionPlan` restructured: every accepted order now produces an `orderCreated` record independent of whether it rests | Review §2 |
| 2 | Order id and arrival sequence merged into one counter — they always advanced together, so two fields were redundant and could contradict | Review §2 (redundancy), §4 |
| 3 | `MAX_BALANCE` / regex digit-count inconsistency resolved; the regex is now a syntax pre-filter only and numeric bounds are authoritative | Review §3 |
| 4 | Resulting balances validated during planning, not just command inputs; a bound breach rejects the whole command | Review §3 |
| 5 | Full market-configuration validation, with the config copied and frozen | Review §3 |
| 6 | New section E.0: counter ownership. The planner receives counters read-only and returns allocations; counters advance only on successful apply | Review §4 |
| 7 | Transaction sequence verified as next-expected at apply time | Review §4 |
| 8 | Failure handling split into three tiers; a poisoned engine refuses ordinary reads, not just commands | Review §5 |
| 9 | New section A.6: account bootstrap, with `CreditBalance` on a separate administrative entry point | Review §6 |
| 10 | New section D.2: explicit state-ownership table; one canonical `Order` object referenced by the book node, never copied | Review §7 |
| 11 | Matching cursor made explicit and monotonic in E.2 so an exhausted maker or level is never rediscovered | Review §8 |
| 12 | Fourteen invariants added, including linked-list structural checks and cycle detection; fingerprint requirements specified | Review §9 |
| 13 | The reference matcher now implements its own arithmetic and shares no code with production | Review §9 |
| 14 | Sorted-array-over-skip-list restated as an unverified hypothesis with a measurement plan | Review §1 |
| 15 | Roadmap: process lock precedes any shared-WAL deployment; no compaction before safe recovery and projection rebuild; a fresh PostgreSQL baseline is required before any comparative claim | Review §10 |

---

## A. Domain specification

### A.1 Configured market

Stage A supports exactly one trading pair, fixed at construction.

| Property | Reference value | Meaning |
|---|---|---|
| `base` | `BTC` | the asset being bought and sold |
| `quote` | `USDT` | the asset paid with |
| `baseDecimals` | 8 | smallest base unit is 1e-8 BTC |
| `quoteDecimals` | 6 | smallest quote unit is 1e-6 USDT |
| `tickSize` | 10_000 quote units | prices must be a multiple (0.01 USDT per BTC) |
| `lotSize` | 10_000 base units | quantities must be a multiple (0.0001 BTC) |

Fees are zero. There are no withdrawals and no order amendment.

**Configuration validation.** The constructor rejects a configuration unless
all of the following hold. The engine cannot be built in an invalid state.

1. `base` and `quote` are non-empty strings of `[A-Z0-9]{1,16}`
2. `base !== quote`
3. `0 <= baseDecimals <= 18` and `0 <= quoteDecimals <= 18`
4. `tickSize > 0` and `lotSize > 0`, both `bigint`
5. `(tickSize * lotSize) % 10^baseDecimals === 0` — the exactness condition (B.2)
6. `tickSize <= MAX_PRICE` and `lotSize <= MAX_QUANTITY`
7. the largest representable notional stays inside `MAX_BALANCE` (B.3)

The constructor takes a **structural copy** of the configuration and
`Object.freeze`s it. A caller mutating the object it passed in cannot change
market semantics afterwards.

### A.2 Supported commands

| Command | Entry point | Effect |
|---|---|---|
| `CreditBalance` | `executeAdmin()` | create the account if unknown; increase available balance |
| `PlaceLimitOrder` | `execute()` | GTC limit buy or sell: reserve, match, rest the remainder |
| `CancelOrder` | `execute()` | cancel a resting order; release its remaining reservation |

Every command returns a `TransactionResult`. Nothing else mutates state.

### A.3 Trading rules

- **Price-time priority.** Better price first; within a price, earliest arrival first.
- **Maker-price execution.** A trade executes at the resting order's price.
- **Reserve before matching.** The full reservation is taken on acceptance.
- **Self-trading is permitted** and documented as a known limitation.
- **Partial fills retain arrival priority.** A partially filled resting order
  keeps its arrival number and does not move to the back of its queue.

### A.4 Order lifecycle

```
   accept ──> OPEN ──┬──> PARTIALLY_FILLED ──┬──> FILLED      (terminal)
                     │                       │
                     ├──> FILLED             ├──> CANCELLED   (terminal)
                     │                       │
                     └──> CANCELLED ─────────┘
```

Legal transitions, and nothing else:

| From | To | Trigger |
|---|---|---|
| OPEN | PARTIALLY_FILLED | a fill leaving `openQty > 0` |
| OPEN | FILLED | a fill leaving `openQty == 0` |
| OPEN | CANCELLED | cancel |
| PARTIALLY_FILLED | PARTIALLY_FILLED | another fill leaving `openQty > 0` |
| PARTIALLY_FILLED | FILLED | a fill leaving `openQty == 0` |
| PARTIALLY_FILLED | CANCELLED | cancel of the remainder |

An incoming order that fills completely on arrival goes **straight to FILLED**
without ever being OPEN or entering the book. It still gets a complete order
record (see E.3).

`REJECTED` is not an order state. A rejected command creates no order and
consumes no identifier, so the id sequence has no gaps from rejections.

### A.5 Quantity identity

```
originalQty == executedQty + openQty + cancelledQty
```

- `openQty > 0`  ⟺  the order is resting in the book
- `cancelledQty > 0`  ⟹  the order is terminal (CANCELLED)
- `executedQty == originalQty`  ⟺  FILLED

Cancellation moves the whole of `openQty` into `cancelledQty` in one step.

### A.6 Accounts and bootstrap

**User identifiers.** Integers, `1 <= userId <= Number.MAX_SAFE_INTEGER`.
**Zero is not a valid user id.** This is stated rather than left implicit
because the previous implementation excluded user 0 by accident, through a
falsy check, and nobody had decided whether it was legal.

**Asset identifiers.** Only the two configured assets are valid. Any other
string is rejected with `UNKNOWN_ASSET`. There is no asset registry.

**Account existence.** An account exists once it has been credited at least
once. There is no registration command and no authentication in Stage A.

| Command | Unknown user |
|---|---|
| `CreditBalance` | creates the account with `available = amount`, `locked = 0` |
| `PlaceLimitOrder` | rejected, `UNKNOWN_ACCOUNT` |
| `CancelOrder` | rejected, `UNKNOWN_ACCOUNT` |

**`CreditBalance` semantics.** `amount > 0` strictly; crediting zero is
rejected. It increases `available` only and never touches `locked`. It also
increases the engine's `creditedSupply` tally for that asset, which is what the
conservation invariant (F4) is checked against.

**Why it sits on a separate entry point.** `CreditBalance` mints assets. When
Stage H exposes the engine over HTTP, only `execute()` is wired to the public
API; `executeAdmin()` is not reachable from it. A client therefore cannot
credit its own balance regardless of what it sends. This is a structural
separation rather than a permission check, so there is no flag to get wrong.

`CreditBalance` is still a first-class command with a plan and a transaction
sequence, so it is loggable and replayable when the WAL arrives.

---

## B. Financial representation

All monetary and quantity values are `bigint`. `number` is used only for user
ids, order ids, trade ids, array indices, counters and benchmark timings —
never for a value representing money or an asset amount.

### B.1 Units

| Term | Definition |
|---|---|
| **base unit** | smallest indivisible amount of the base asset: `1e-8 BTC` |
| **quote unit** | smallest indivisible amount of the quote asset: `1e-6 USDT` |
| **quantity** (`q`) | integer count of base units |
| **price** (`p`) | integer count of quote units per **one whole unit of base currency** |

`50 000.25 USDT per BTC` is stored as `50_000_250_000`.
`0.015 BTC` is stored as `1_500_000`.

### B.2 The settlement equation, and why it is exact

```
cost(p, q) = (p * q) / 10^baseDecimals
```

Worked: `p = 50_000_250_000`, `q = 1_500_000`

```
p * q  = 75_000_375_000_000_000
/ 10^8 =        750_003_750 quote units  =  750.00375 USDT   ✓
```

BigInt division truncates, so the division must be **exact** or the exchange
silently creates or destroys value.

**Exactness condition.** Require every price to be a multiple of `tickSize` and
every quantity a multiple of `lotSize`. Any product is then

```
(k · tickSize) · (m · lotSize) = k·m · (tickSize · lotSize)
```

which is divisible by `10^baseDecimals` for all `k, m` **if and only if**

```
(tickSize * lotSize) mod 10^baseDecimals == 0
```

Validated once at construction. Exactness becomes a property of the
configuration rather than something each calculation must be careful about.

Reference pair: `10_000 × 10_000 = 10^8`, and `10^8 mod 10^8 == 0` ✓. The
finest representable notional is exactly 1 quote unit.

This is a real restriction: some tick/lot combinations cannot be configured.
That is deliberate — refusing to build an inexact market is preferable to
rounding silently.

### B.3 Bounds

BigInt cannot overflow, but unbounded values cause memory and CPU exhaustion
from adversarial input, and produce values that will not fit in PostgreSQL.

| Bound | Value | Applies to |
|---|---|---|
| `MAX_PRICE` | `10^18` | a single order's limit price |
| `MAX_QUANTITY` | `10^18` | a single order's quantity, and a single credit amount |
| `MAX_BALANCE` | `10^30` | **`available + locked` combined**, per `(user, asset)` |
| `MAX_SUPPLY` | `10^30` | `creditedSupply` per asset |

Largest intermediate: `MAX_PRICE × MAX_QUANTITY = 10^36`; after division,
`10^28`. Inside `NUMERIC(38,0)` with room to spare.

**The regex and the bounds have different jobs.** Revision 1 conflated them and
the digit counts contradicted. Corrected:

- the **regex** is a syntax pre-filter: it rejects malformed strings and
  absurdly long input before `BigInt()` is called on it. It allows up to 40
  digits, which is comfortably above every bound.
- the **numeric bounds** are authoritative and are checked after conversion.

So nothing is accepted because the regex allowed it, and nothing is rejected
because the regex was too narrow.

**Input bounds are not sufficient.** A command can be individually valid and
still produce an out-of-range result. All three of these must be rejected
*before* any mutation:

- an account at `MAX_BALANCE` receiving one more unit
- a seller whose proceeds would push `available + locked` past `MAX_BALANCE`
- a buyer whose received base assets would do the same

The planner therefore validates every **resulting** balance, not just the
command inputs. Because planning is pure and produces the complete set of
deltas before anything is applied, a breach rejects the **entire command** —
there is no partially settled state to unwind. A sweep that would overflow a
maker on its seventh fill rejects all seven, not six.

A balance cap is a system limit, not a market condition, so stopping the sweep
early and resting the remainder would be wrong: it would silently convert an
internal limit into a trading outcome.

**Zero rules.** `quantity > 0`, `price > 0`, `creditAmount > 0`, all strictly.
Zero is rejected for each, with a distinct code, and each has a test.

**A constraint the bounds imply: `baseDecimals >= 6`.** Discovered while
implementing `units.ts`, not during design. The largest notional a market can
produce is `maxAlignedPrice * maxAlignedQuantity / baseScale`, which is at most
`10^18 * 10^18 / 10^baseDecimals = 10^(36 - baseDecimals)`. For that to stay
within `MAX_BALANCE` of `10^30`, `baseDecimals` must be at least 6.

A market with fewer base decimals is syntactically valid and passes the
exactness condition, but cannot exist — `createMarket` rejects it with
`MAX_NOTIONAL_ABOVE_BALANCE_LIMIT`. Note that **a larger `lotSize` does not
help**: alignment constrains granularity, not magnitude, since
`maxAlignedQuantity = floor(MAX_QUANTITY / lotSize) * lotSize` stays close to
`MAX_QUANTITY` whatever the lot size is. Only additional base precision, or
lower global bounds, changes the outcome.

**Reachability of the balance limit, stated honestly.** `MAX_SUPPLY` and
`MAX_BALANCE` are both `10^30`. Under the conservation invariant (F4) the total
of an asset across all accounts equals `creditedSupply`, so no single account
can ever hold more than the total supply. With the two limits equal,
**exceeding `MAX_BALANCE` through an ordinary trade is unreachable.** Reaching
it by credits is also impractical: `MAX_QUANTITY` caps a single credit at
`10^18`, so it would take `10^12` credit commands.

The limit check is therefore a defence against a future configuration where the
two bounds differ, or against a bug, not a business path that ordinary
operation can reach. Boundary tests for it must use a **deliberately reduced
test market** with small limits, or construct state directly as a fixture. No
test may claim to have exercised the limit through ordinary trading, because it
cannot be done.

### B.4 External representation

External input is untrusted text, not numbers.

> Financial values cross process boundaries as **canonical decimal integer
> strings**, never as JSON numbers.

`JSON.parse` turns a numeric literal into a float64 and the precision is gone
before validation can run. `"750003750"` survives intact.

Validation order:

1. the value is a string
2. it matches `/^(0|[1-9][0-9]{0,39})$/` — no sign, no decimal point, no
   exponent, no leading zeros, bounded length
3. `BigInt(s)` succeeds
4. the result is within the bound for its field
5. price is a multiple of `tickSize`; quantity is a multiple of `lotSize`
6. the field's zero rule is satisfied

Distinct types either side of the boundary:

```ts
type RawOrderRequest = {              // untrusted
  userId: unknown; side: unknown;
  price: unknown; quantity: unknown;
};

type PlaceLimitOrder = {              // validated
  readonly userId: UserId;
  readonly side: Side;
  readonly price: bigint;             // multiple of tickSize, 0 < p <= MAX_PRICE
  readonly quantity: bigint;          // multiple of lotSize,  0 < q <= MAX_QUANTITY
};
```

**Serialisation out:** `bigint.toString()`. `JSON.stringify` throws on a BigInt
— verified — which makes accidental serialisation a loud failure rather than a
silent one.

**Future PostgreSQL:** `NUMERIC(38,0)`, read back as a string and converted
with `BigInt()`. Never `int8`, never `float8`.

### B.5 Settlement equations

`L` = limit price, `p` = execution (maker) price, `q` = filled quantity,
`r` = remaining quantity, `D = 10^baseDecimals`.

**Reservation on acceptance**

| Side | Asset | Amount |
|---|---|---|
| buy | quote | `L * originalQty / D` |
| sell | base | `originalQty` |

**Fill of `q` at `p` — buyer**

```
locked.quote    -= L * q / D            release the full slice reserved
available.quote += (L - p) * q / D      price improvement returned
available.base  += q
```

Cash paid: `L·q/D − (L−p)·q/D = p·q/D` ✓

**Fill of `q` at `p` — seller**

```
locked.base     -= q
available.quote += p * q / D
```

A sell reserves a quantity, which does not depend on price, so a sell never has
an improvement refund.

**Cancellation of remaining `r`**

| Side | Effect |
|---|---|
| buy | `locked.quote -= L*r/D`; `available.quote += L*r/D` |
| sell | `locked.base -= r`; `available.base += r` |

**Self-trade.** Buyer and seller are the same user, so the buyer's quote slot
and the seller's quote slot are the same slot. The planner accumulates **net
deltas per `(userId, asset)`** and applies each slot once, so self-trading is
correct by construction rather than by careful ordering.

**Conservation.** For each asset, summed over all users:

```
Σ (available + locked) == creditedSupply
```

Trading moves value between accounts; only `CreditBalance` changes the total.

**Worked example — multi-level sweep with improvement** *(verified numerically)*

Asks: Eve 0.01 @ 49 900, Bob 0.01 @ 50 000 (earlier), Charlie 0.01 @ 50 000 (later).
Alice: buy 0.025 @ 50 000.

| Step | Maker | q | p | cost |
|---|---|---|---|---|
| reserve | — | — | — | `1_250_000_000` locked |
| fill 1 | Eve | 1_000_000 | 49_900_000_000 | 499_000_000 |
| fill 2 | Bob | 1_000_000 | 50_000_000_000 | 500_000_000 |
| fill 3 | Charlie | 500_000 | 50_000_000_000 | 250_000_000 |

Improvement on fill 1: `1_000_000` quote units (1.00 USDT).
`spent + released = 1_249_000_000 + 1_000_000 = 1_250_000_000 == reserved` ✓
Alice fully filled; nothing rests.

---

## C. Data structures

Chosen for actual V8 behaviour, not translated from another language. Each sits
behind an interface so it can be replaced after measurement.

### C.1 Ordered price levels

JavaScript has no ordered map. `Map` preserves **insertion** order, not sort
order, so it cannot answer "what is the best price" on its own.

| Option | Best price | Insert level | Remove level | Code |
|---|---|---|---|---|
| sorted price array + `Map<price, Level>` | O(1) | O(log P) search + O(P) `splice` | O(P) `splice` | ~40 lines |
| skip list | O(1) | O(log P) | O(log P) | ~200 lines |
| red-black tree | O(1) | O(log P) | O(log P) | ~300 lines |

**Chosen: sorted price array plus a `Map` from price to level.**

Two arrays, one per side: `bidPrices` descending, `askPrices` ascending, so
`prices[0]` is the best price on both sides and the matching loop never
branches on side. `bigint` is a valid `Map` key — `Map` uses SameValueZero and
two BigInts of equal value are the same key — so prices need no encoding.

**This choice rests on an unverified hypothesis.** The claim is that
`Array.prototype.splice` — a native memmove over a contiguous array — beats a
hand-written skip list in wall-clock terms at the few hundred to few thousand
distinct price levels a single-pair book holds, despite being O(P) rather than
O(log P). That has **not** been measured and must not be stated as a result.

Measurement plan, at Stage I: a microbenchmark inserting and removing levels at
P = 100, 1 000, 10 000 and 100 000, against a skip-list implementation behind
the same interface. If the crossover sits below realistic book depth, the skip
list replaces it and nothing else changes.

Until then, the justification is "simple and sufficient", not "faster".

### C.2 FIFO queue within a price level

Cancellation must remove an arbitrary order from the middle of a queue without
disturbing the others. An array cannot: `splice` from the middle shifts every
later element and any stored index becomes wrong.

**Chosen: a hand-written doubly linked list.**

```ts
interface OrderNode {
  readonly orderId: OrderId;
  order: Order;                  // reference to the canonical record (D.2)
  prev: OrderNode | null;
  next: OrderNode | null;
}

interface PriceLevel {
  readonly price: bigint;
  head: OrderNode | null;        // oldest — matches first
  tail: OrderNode | null;        // newest — arrivals append here
  count: number;
  totalOpen: bigint;             // cached Σ node.order.openQty
}
```

Append O(1), read head O(1), unlink from anywhere O(1).

In C++ this design demands care about ownership and iterator invalidation. In
TypeScript, object references are stable and the collector handles lifetime, so
**the dangling-reference class of bug does not exist here.** The cost is one
node object per order, which is a GC-pressure question for a later measurement
stage, not a correctness one.

### C.3 Resting-order index

```ts
restingNodes: Map<OrderId, OrderNode>     // resting orders only
```

Cancel: look up O(1), unlink O(1), decrement `totalOpen`, delete from the index
O(1), and if `count` reaches zero remove the level from the `Map` and its price
from the sorted array O(P).

### C.4 Price-level removal

An empty level must never remain, or the best-price lookup returns a level with
nothing behind it. Removal happens inside the same private helper that unlinks
the last node, so no code path can remove an order and forget the level.

### C.5 Order and trade history

**The engine keeps no trade history.** Each command returns a
`TransactionResult` containing its trades. Tests accumulate them; the future
projector consumes them.

The engine does keep `orders: Map<OrderId, Order>` covering all states, because
cancel must distinguish "unknown id" from "already filled". This grows with
total orders placed. For Stage A — in-memory, bounded by the test workload —
that is acceptable and recorded as a known growth characteristic. The fix
belongs with snapshots at Stage F.

---

## D. Modules and state ownership

### D.1 Modules

| Module | Owns | Pure? |
|---|---|---|
| `domain/units.ts` | nothing | pure — unit types, bounds, `cost()`, exactness check |
| `domain/validate.ts` | nothing | pure — untrusted input → validated command, or rejection |
| `state/Accounts.ts` | balances, credited supply | mutable, only via `apply` |
| `state/OrderBook.ts` | levels, nodes, resting index | mutable, only via `apply` |
| `state/OrderStore.ts` | canonical order records | mutable, only via `apply` |
| `engine/Planner.ts` | nothing | **pure — reads state, returns a plan, never mutates** |
| `engine/Engine.ts` | counters, tx sequence, poisoned flag | orchestrates validate → plan → apply |

### D.2 Authoritative state ownership

| State | Owner | Notes |
|---|---|---|
| `available`, `locked` per `(user, asset)` | `Accounts` | |
| `creditedSupply` per asset | `Accounts` | conservation is checked against this |
| canonical `Order` records (all states) | `OrderStore` | one object per order id, for its lifetime |
| price levels and linked-list nodes | `OrderBook` | |
| `restingNodes` index | `OrderBook` | |
| `nextOrderId`, `nextTradeId` | `Engine` | |
| `nextTxSequence` | `Engine` | |
| market configuration | `Engine` | frozen copy taken at construction |
| `poisoned` flag | `Engine` | |

**One canonical object, never a copy.** `OrderNode.order` holds a **reference**
to the same object `OrderStore` holds. There is no second representation, so
the historical record and the resting node cannot diverge — not because
application code is careful, but because there is only one object.

Invariant B9 asserts this by **identity**, not equality:
`restingNodes.get(id).order === orderStore.get(id)`.

**Nothing mutable escapes.** `readonly` in TypeScript is erased at compile time
and enforces nothing at runtime. Every public read method and every returned
`TransactionResult` therefore returns a **structural copy**, deep-frozen with
`Object.freeze`. A caller mutating a returned object cannot affect engine
state. G.1 includes a test that attempts exactly that.

---

## E. Command processing

### E.0 Counters and sequencing

Four counters existed in revision 1. **Order id and arrival sequence always
advanced together and were always equal**, which made them redundant and
capable of contradicting each other. They are now one counter.

| Counter | Type | Advances on | Owner |
|---|---|---|---|
| `nextOrderId` | number | each accepted `PlaceLimitOrder`, by 1 | `Engine` |
| `nextTradeId` | number | each trade produced, by the number of trades | `Engine` |
| `nextTxSequence` | number | each **applied** transaction, by 1 | `Engine` |

**Arrival priority is the order id.** Both are allocated at the same instant
from the same counter, so time priority is "ascending order id". One source of
truth, no possible disagreement.

| Command | `nextOrderId` | `nextTradeId` | `nextTxSequence` |
|---|---|---|---|
| `CreditBalance` | — | — | +1 |
| `PlaceLimitOrder` accepted | +1 | + number of fills | +1 |
| `CancelOrder` accepted | — | — | +1 |
| any rejected command | — | — | — |

**The planner never advances a counter.** It receives the current values as
read-only input, allocates identifiers deterministically from them, and returns
the resulting values in `countersAfter`. **Counters advance only when a plan is
successfully applied.** A plan that is built and discarded leaves no trace.

**Sequence verification at apply.** `apply` rejects any plan whose `sequence`
is not exactly the engine's current `nextTxSequence`. A duplicated or
out-of-order plan cannot be applied twice.

In Stage A, with one synchronous caller and the plan applied immediately after
it is built, this check can never fail in normal operation. It exists because
Stage D will queue plans, and it is the sequencing boundary the architecture
needs preserved. G.1 exercises it by constructing a stale plan deliberately.

**Safe-integer exhaustion.** A counter may be allocated only if the value it
would advance *to* is still safe. Concretely, allocation requires
`nextX + requiredAllocations <= Number.MAX_SAFE_INTEGER`. The largest safe
integer is therefore allocatable only when nothing further would be needed;
**no authoritative counter is ever left in an unsafe state.**

Revision 2 said exhaustion poisons the engine. That contradicted the three-tier
policy, because exhaustion is detected during *planning*, which is pure and
mutates nothing. Corrected: exhaustion is a **tier 1 business rejection**
(`COUNTER_EXHAUSTED`) — the command fails, no state changes, and the engine
stays usable for reads and for cancels, which need no new identifiers.

At one million orders per second `Number.MAX_SAFE_INTEGER` is roughly 285 years
away. The behaviour is defined rather than left undefined.

**Stale plan versus failure after mutation.** These are different tiers and
must not be conflated. A plan whose `sequence` does not match is detected at
step 1 of apply, *before any mutation*, and is a **tier 1 rejection**. Only a
failure at step 5 or later — after writing has begun — is tier 3 and poisons
the engine.

### E.1 Phase 1 — Validate

A pure function of `(rawCommand, market)`: shape, types, syntax, bounds, tick
and lot multiples, zero rules, side enum. No state is read.

A second step reads state: does the account exist, is the order id known, does
the caller own it, is `available` sufficient for the reservation.

Both produce a validated command or `Rejection { code, message }`.

### E.2 Phase 2 — Plan

A pure function of `(validatedCommand, Accounts, OrderStore, OrderBook,
counters)` returning a `TransactionPlan`. It reads authoritative state and
writes none of it. It does not mutate book nodes or links.

**The matching cursor.** Revision 1 described a provisional overlay but left
traversal implicit, which would have allowed an exhausted maker to be
rediscovered from the unchanged authoritative state. The cursor is now explicit
and strictly monotonic:

```
levelIdx  := 0
node      := null
remaining := taker.quantity

loop:
    if node is null:                            // need a level: first, or current exhausted
        if levelIdx >= prices.length:    break  // book side exhausted
        if prices[levelIdx] does not cross the taker's limit: break
        node := head of level at prices[levelIdx]
        levelIdx += 1
        continue

    makerOpen := provisional.get(node.orderId) ?? node.order.openQty
    if makerOpen == 0:                          // defensive; B4 forbids this
        node := node.next
        continue

    fillQty := min(remaining, makerOpen)
    record a trade at node.order.price for fillQty
    provisional.set(node.orderId, makerOpen - fillQty)
    accumulate net balance changes for both parties
    remaining -= fillQty

    if makerOpen - fillQty == 0:  node := node.next     // maker consumed
    if remaining == 0:            break                 // taker satisfied
```

The crossing condition is evaluated **before the head node of every level,
including the first.** Revision 2 checked it only when advancing, which would
have let a buy at 100 match an ask at 110 if that ask were the best. The
condition is `price <= limit` for a buy and `price >= limit` for a sell.

When the walk ends with `remaining > 0`, a resting order is planned for it.

The cursor only ever moves forward through nodes and forward through the price
array. An exhausted maker or level is passed once and never revisited. The
`provisional` map holds one entry per maker touched, so it is O(fills), not
O(book). **No state is copied** — the overlay is the only extra memory and it
is proportional to the work actually done.

Balance changes accumulate into `Map<"userId:asset", {available, locked}>`,
which is what makes self-trading correct: the two sides net out in one slot
before anything is applied.

**Resulting-value validation.** After the walk, before the plan is returned,
every resulting balance is checked against `MAX_BALANCE` and against zero, and
`creditedSupply` against `MAX_SUPPLY`. A breach returns a `Rejection` and the
plan is discarded whole (B.3).

### E.3 The transaction plan

```ts
interface TransactionPlan {
  readonly sequence: number;                   // must equal engine.nextTxSequence
  readonly command: "credit" | "place" | "cancel";

  /** Present for every accepted PlaceLimitOrder, whether or not it rests.
   *  Carries the order's COMPLETE final state after this transaction. */
  readonly orderCreated?: OrderRecord;

  /** Pre-existing orders changed here: makers, or a cancel target.
   *  Never contains orderCreated.orderId. */
  readonly orderUpdates: ReadonlyArray<OrderStateAfter>;

  /** Book membership. Insert is absent when the order fully filled on arrival. */
  readonly bookInsert?: { orderId: OrderId; side: Side; price: bigint };
  readonly bookRemovals: ReadonlyArray<OrderId>;

  readonly trades: ReadonlyArray<TradeRecord>;
  readonly balanceChanges: ReadonlyArray<BalanceAfter>;
  readonly supplyChanges: ReadonlyArray<{ asset: AssetId; supplyAfter: bigint }>;

  readonly countersAfter: { nextOrderId: number; nextTradeId: number; nextTxSequence: number };
}

interface OrderRecord {              // the full identity of an order
  readonly orderId: OrderId;         // also its arrival priority
  readonly userId: UserId;
  readonly side: Side;
  readonly price: bigint;
  readonly originalQty: bigint;
  readonly executedQty: bigint;
  readonly openQty: bigint;
  readonly cancelledQty: bigint;
  readonly status: OrderStatus;
}

interface OrderStateAfter {          // the mutable subset of OrderRecord
  readonly orderId: OrderId;
  readonly executedQty: bigint;
  readonly openQty: bigint;
  readonly cancelledQty: bigint;
  readonly status: OrderStatus;
}

interface BalanceAfter {
  readonly userId: UserId; readonly asset: AssetId;
  readonly availableAfter: bigint; readonly lockedAfter: bigint;
}
```

**What the review's correction fixes.** Revision 1 had `newRestingOrder?: Order`,
which carried the incoming order only when it rested. An order that filled
completely on arrival appeared nowhere — its id, owner, side, limit price and
original quantity were unreconstructable from the plan, so the projector could
not have built its record without re-running the matcher. `orderCreated` is now
present for **every** accepted order and carries its complete final state
regardless of whether it ever touched the book.

The five distinct facts the review asked to separate are now separate:

| Fact | Where |
|---|---|
| an accepted order record was created | `orderCreated` |
| it was inserted into the book | `bookInsert` |
| an existing order changed | `orderUpdates` |
| an order left the book | `bookRemovals` |
| an order reached a terminal state | `status` in either record |

**Absolute values, not deltas.** Every quantity, balance and supply figure is
the value *after* the transaction, not a change to it. The reason is that a
delta is only meaningful against a specific prior value, so a misapplied delta
corrupts silently, whereas an absolute either matches the record's sequence or
does not.

**This is not idempotency, and revision 2 claimed too much.** Re-applying an
absolute balance is harmless only if nothing *newer* has been applied since;
replaying an old record after a later one restores stale state. Inserting the
same trade twice, or re-inserting an order into the book, are duplicate side
effects that absolute values do nothing about.

Idempotent projection needs four things, none of which are the value encoding:
sequence verification so a record out of order is refused, unique identifiers
so duplicate rows can be detected, explicit duplicate handling on insert, and
an atomic cursor update committed with the data it accounts for. Those belong
to Stage G. Absolute values make that machinery simpler; they do not replace
it.

**This is also the future WAL record.** Implications:

| | Command logging (old) | Result logging (this) |
|---|---|---|
| Record size | tiny | larger; a 50-fill sweep is a large record |
| Recovery | re-executes the matcher | applies resolved results |
| Matcher change | **invalidates every old log** | old logs still replay |
| Projector | needs a replica engine | applies results directly |
| Schema versioning | version must gate matcher behaviour | version gates only the record format |

Stage A implements none of this. It only guarantees the plan carries enough to
serialise unchanged at Stage C.

### E.4 Phase 3 — Apply, and failure handling

```
1. verify plan.sequence === nextTxSequence            else REJECT, no mutation
2. compute every new balance into a staging map
3. assert each staged available >= 0, locked >= 0,
   AND (available + locked) <= MAX_BALANCE            the combined limit, not each part
4. compute staged creditedSupply and assert <= MAX_SUPPLY
5. commit staged balances and supply in one pass
6. for each order change, capture previousOpenQty BEFORE writing,
   then write the absolute quantities and status
7. adjust each touched level's totalOpen by (newOpenQty - previousOpenQty)
8. apply book removals, then the book insert
9. advance counters to plan.countersAfter
```

Balances are effectively atomic without copying: if step 3 or 4 finds a
violation, nothing has been written.

Three details the review required, each with a reason:

- **Step 3 checks `available + locked` together**, not each component. Checking
  them individually would let a balance pass with each half under the limit
  while the total is over it.
- **Step 4 applies credited-supply changes.** Revision 2's sequence omitted
  them, which would have broken the conservation invariant on every credit.
- **Step 6 captures `previousOpenQty` before writing.** Because a book node
  references the canonical mutable order record (D.2), writing the new absolute
  quantity first destroys the old one, and `level.totalOpen` can then no longer
  be adjusted. This is the specific hazard of sharing one object between the
  store and the book, and the ordering above is how it is avoided. A partially
  filled order that stays resting is exactly the case: its node is not removed,
  so only the cached total changes.

**Three tiers of failure.**

| Tier | Condition | Mutation | Engine after |
|---|---|---|---|
| 1 — business rejection | a validation or planning rule said no | none | **fully usable**; commands and reads both work |
| 2 — unexpected error during **planning** | a bug in pure code | none, because planning never writes | command fails; engine **remains usable** |
| 3 — unexpected error during **apply** | a bug after mutation began | possibly partial | **poisoned** |

Tier 2 is a meaningful distinction: because planning is pure, a planner bug
cannot corrupt state, so it does not justify poisoning the engine.

**Poisoned behaviour.** `poisoned = true`, and from that point:

- `execute()` and `executeAdmin()` throw `EnginePoisonedError` immediately
- **every ordinary read method also throws** — `bestBid`, `bestAsk`,
  `balanceOf`, `snapshotState`. A poisoned engine must not serve authoritative
  reads, because the state behind them may be partially mutated.
- `diagnosticSnapshot()` remains available and is explicitly documented as
  **potentially inconsistent**, for debugging only. It is not an authoritative
  read and nothing may be built on it.

Apply is wrapped so no exception can escape without setting the flag first:

```ts
try { this.#applyUnchecked(plan); }
catch (e) { this.#poisoned = true; throw new EnginePoisonedError(e); }
```

**No rollback is attempted**, and **fail-stop is not equivalent to rollback or
transaction atomicity.** It is a strictly weaker guarantee: it promises only
that a possibly corrupt state stops being used, not that it is repaired. A
partial rollback of a buggy apply is itself unreliable, and continuing on
corrupt financial state is worse than stopping.

**Stage A loses all state on process failure.** There is no durability of any
kind. From Stage E onward the process exits and recovery reconstructs state
from the WAL, which is what makes fail-stop safe to adopt now.

**Rejection atomicity.** A rejected command never reaches phase 3, so mutation
is structurally impossible. Tested by fingerprint comparison, including
counters.

---

## F. Invariants

Checked by `checkInvariants()` after every command in test builds.

**Financial**

| # | Invariant |
|---|---|
| F1 | `available >= 0` for every `(user, asset)` |
| F2 | `locked >= 0` for every `(user, asset)` |
| F3 | `locked(u,a)` equals the sum of outstanding reservations of `u`'s resting orders in `a` |
| F4 | for each asset, `Σ(available + locked)` over all users equals `creditedSupply` |
| F5 | a resting buy reserves exactly `L * openQty / D`; a resting sell exactly `openQty` |
| F6 | a rejected command leaves the fingerprint — **including counters** — byte-identical |
| F7 | `available + locked <= MAX_BALANCE` for every `(user, asset)` |
| F8 | `creditedSupply <= MAX_SUPPLY` for every asset |

**Order**

| # | Invariant |
|---|---|
| O1 | `originalQty == executedQty + openQty + cancelledQty` |
| O2 | all four quantities `>= 0`; `executedQty <= originalQty` |
| O3 | `openQty > 0` ⟺ the order is in the book |
| O4 | status agrees with the quantities |
| O5 | an order that filled completely on arrival has status `FILLED`, `openQty == 0`, and never appears in `restingNodes` |
| O6 | order ids are unique and strictly increasing; trade ids likewise |
| O7 | every resting price is a multiple of `tickSize`; every resting quantity a multiple of `lotSize` |

**Order book**

| # | Invariant |
|---|---|
| B1 | after a completed command, `bestBid < bestAsk` — no crossed book remains |
| B2 | `bidPrices` strictly descending, `askPrices` strictly ascending, both exactly matching the level `Map` keys |
| B3 | no price level has `count == 0` |
| B4 | no resting order has `openQty == 0` |
| B5 | `restingNodes.size` equals the number of resting orders, and membership agrees **in both directions** — every indexed id is reachable by traversing the book, and every traversed node is in the index |
| B6 | `level.totalOpen` equals the sum of its nodes' `openQty` |
| B7 | within a level, nodes are in strictly ascending order id |
| B8 | a partially filled resting order's order id is unchanged |
| B9 | `restingNodes.get(id).order === orderStore.get(id)` — **identity**, not equality |
| B10 | `level.head.prev === null`, `level.tail.next === null`, and for every node `n.next.prev === n` and `n.prev.next === n` |
| B11 | traversing a level forward visits exactly `count` nodes, and backward from the tail visits the same nodes in reverse |
| B12 | no cycles — forward traversal terminates within `count` steps |
| B13 | `bestBid()` and `bestAsk()` return `null`, not an error, when their side is empty; B1 is vacuously satisfied then |

**Sequencing**

| # | Invariant |
|---|---|
| S1 | `nextTxSequence` increases by exactly 1 per applied transaction and never otherwise |
| S2 | every counter is `< Number.MAX_SAFE_INTEGER` |

### F.1 State fingerprint

Must cover all authoritative state and use deterministic serialisation:

- balances, as `(userId, asset) → (available, locked)`, keys sorted
- `creditedSupply` per asset, sorted
- every order record in full, sorted by order id
- the book: for each side, levels in price order, and within each level the node
  order ids in FIFO order — so a reordering is detected, not just a membership change
- all three counters
- the poisoned flag

BigInt is serialised as a decimal string. Object key order is normalised by
sorting. The fingerprint is a string, compared with `===`.

Trade results are deliberately not engine state, so the harness accumulates
them separately and compares them as its own sequence.

---

## G. Testing

**Framework: `node:test` with `node:assert/strict`.** Built into Node, zero
dependencies, zero configuration.

### G.1 Deterministic tests

- Every settlement equation in B.5, with expected values **written as literals
  computed by hand**, never derived by calling engine code.
- Price priority, time priority, multi-level sweep, exact level exhaustion,
  sweep larger than the whole book, partial fill then cancel, immediate full
  fill (O5).
- Boundary values: `quantity == lotSize`, `price == tickSize`, values at
  `MAX_PRICE` / `MAX_QUANTITY`, one unit over, non-multiples of tick and lot,
  zero for each of price / quantity / credit amount.
- Resulting-balance limits: an account at `MAX_BALANCE` receiving one unit; a
  seller whose proceeds would breach it mid-sweep — assert the **whole command**
  rejects and nothing settled.
- Validation: JSON number instead of string, negative, decimal point, exponent,
  leading zeros, empty string, `null`, `undefined`, 41-digit string.
- Account bootstrap: unknown user placing an order, user id 0, unknown asset.
- Configuration: every clause of A.1's validation list, plus mutating the config
  object after construction and asserting market semantics are unchanged.
- **External mutation:** mutate a returned `TransactionResult` and a returned
  order record, then assert engine state and the fingerprint are unchanged.
- **Stale plan:** build a plan, apply it, then apply the same plan again and
  assert it is refused on the sequence check with no mutation.
- Rejection atomicity: fingerprint, run each rejection class, compare.

### G.2 Property-based tests

A seeded generator produces random command sequences. After **every** command,
all invariants in F are checked.

**Hand-written generator with an explicit PRNG** (xorshift32, about five lines)
rather than `fast-check`: zero dependencies, the seed is printed on every run,
and a failing seed reproduces the sequence exactly. The cost is no automatic
shrinking — failing cases arrive at full length. If that becomes painful we add
`fast-check` then, with the experience as justification.

**The generator must produce meaningful activity, not mostly rejections.** It
therefore: credits accounts generously before trading; biases prices toward the
current spread so orders actually cross; deliberately reuses the same user on
both sides to exercise self-trading; issues cancels against known live order
ids rather than random ones; and emits multi-level sweeps by occasionally
sizing an order well above the best level's depth. Invalid commands are
injected at a fixed low rate — around 5% — so rejection paths are covered
without crowding out fills. A run reports a histogram of outcomes, and the
suite fails if the fill rate falls below a floor.

### G.3 Differential testing

A **reference matcher** written independently:

- one flat array of resting orders
- matching by sorting on `(price, orderId)` and scanning linearly
- no price levels, no linked list, no index, no caching
- O(n²) and obviously correct by inspection

It shares **no code with production — including `domain/units.ts`.** Revision 1
allowed the arithmetic to be shared; the review is right that this would let a
bug in `cost()` appear identically in both and cancel out. The reference
implements its own arithmetic from the equations in B.5, and the deterministic
tests in G.1 use hand-computed literals, so a shared arithmetic bug has two
independent ways to be caught.

The same generated sequences run through both; after each command the full
fingerprints must be identical.

### G.4 Regression

Every defect found gets a named test reproducing it, with the seed if it came
from a property run. Expected outcomes are never edited to make an
implementation pass.

---

## H. Roadmap after Stage A

Conceptual only; each stage is designed and reviewed when reached.

| Stage | Content |
|---|---|
| **A** | in-memory engine, accounting, planner, tests |
| **B** | single-writer command processor; command queue; idempotency keys and outcome cache |
| **C** | WAL: result-logged records, length + CRC32 framing, append/durable/applied sequences |
| **D** | group commit; explicit durable watermark published between processes |
| **E** | crash recovery; genesis as record 0; **exclusive process lock** |
| **F** | snapshots; bounded order history |
| **G** | PostgreSQL projection applying resolved results, respecting the durable watermark |
| **H** | HTTP command API and read API |
| **I** | fresh benchmarks |
| **J** | optional frontend |

**A future API concern, recorded now and deliberately not fixed yet.**

Numeric JSON identifiers lose their original representation before any
validation can see them. `JSON.parse("9007199254740991.1")` yields the integer
`9007199254740991`, and `JSON.parse("1.0")` and `JSON.parse("1e2")` yield `1`
and `100` — all verified. So a caller can send a fractional or
exponent-notation identifier and our validator will accept the rounded integer,
because by the time it runs the original text is gone.

This is the same class of problem the canonical-string rule already solves for
money. The fix, when the HTTP boundary arrives at Stage H, is to accept
identifiers as canonical integer strings too. Internal identifiers are not
being redesigned now — inside the process they are allocated by the engine and
never parsed from text.

Separately, and more importantly: the public API must derive the acting user
from **authenticated context**, never from a `userId` the client supplies. A
validated identifier is still an identifier the caller chose.

Constraints carried from the review:

- The **exclusive process lock must exist before** a durable engine is allowed
  to write to a shared WAL in any supported deployment. It is not a later
  hardening step; without it two processes interleave records and destroy
  ordering.
- **No WAL compaction** until safe recovery and complete PostgreSQL read-model
  rebuilding are both designed. Compaction discards the only copy of history.
- Benchmarks run **incrementally, after** the relevant implementation passes
  its correctness checks — never before.
- The historical 181 ord/s PostgreSQL figure is **not** comparable to the
  redesigned engine. A **new** transactional PostgreSQL baseline, implementing
  the same domain rules as the new engine, must be built and measured before
  any comparative claim is made. Until then no improvement over that
  architecture may be stated.

---

## Known limitations of Stage A, stated plainly

1. Self-trading is permitted.
2. No market orders, IOC, FOK, post-only, or amendment.
3. No fees.
4. One trading pair.
5. `orders` grows with total orders placed; no eviction until Stage F.
6. **No durability of any kind — a crash loses all state.** By design.
7. No concurrency; a single synchronous caller is assumed.
8. Fail-stop on unexpected apply failure, with no rollback. This is weaker than
   atomicity and is not a substitute for it.
9. The sorted-array price index is an unverified performance hypothesis.
10. `nextTxSequence` verification is unexercised in normal Stage A operation and
    exists for Stage D.


---

## Revision 4 change log — independent review 09, part 1

### 1. Batch validation was quadratic

`OrderBook.stage` validated projected records against resolved operations with
`resolved.find(...)` inside the loop — O(K²) for a K-order batch, contradicting
the "proportional to the work actually done" claim above. Now indexed by order
id in a `Map`, giving O(K).

### 2. Component tokens did not constrain each other

A book token was bound only to the book's own revision. That was deliberate —
OrderStore is expected to commit in between — but it was too weak. Four
sequences were reproduced against commit `c59692c`, all accepted:

| | sequence | outcome |
|---|---|---|
| A | book commits before the store | book rested an order the store had never heard of |
| B | a different store batch commits in between | book rested an uncommitted order; the committed one was absent from the book |
| C | an extra store mutation afterwards | a `FILLED` order left resting |
| D | projected records from another `OrderStore` | book rested an order while its own store held none |

**Correction.** `stage` now takes OrderStore's whole `StoreAccepted` rather
than its `recordsAfter` alone. Pairing one batch's records with another
batch's token is then impossible — there is only one argument. The token
records that exact batch and the store's revision at staging time.

Staging rejects a batch belonging to a different `OrderStore` instance
(`FOREIGN_STORE_BATCH`) or one already committed
(`STORE_BATCH_ALREADY_COMMITTED`). Commit additionally requires:

1. the book's own revision is unchanged;
2. `store.hasCommitted(token)` — that exact batch went through;
3. `store.revision === storeRevisionAtStage + 1` — exactly one commit since,
   so nothing intervened.

`OrderStore.ownsBatch` and `OrderStore.hasCommitted` are reads, not
capabilities: they answer a yes/no question and expose none of the token's
contents.

**What this does and does not give.** It detects a broken sequence; it cannot
undo one. Cases A, B and D are caught before any mutation. Case C is caught
before the *book* mutates, but the store has already committed twice by then —
the engine is left inconsistent and must fail-stop. Whole-engine atomicity
remains the Engine's responsibility: stage every component, let nothing
intervene, apply synchronously.

### 3. Complexity documentation corrected

The header of `OrderBook.ts` now carries a table distinguishing:

- insertion into an **existing** level — O(1), map lookup then list append;
- insertion creating a **new** level — O(log P) search plus an O(P) `splice`;
- removal where the level **survives** — O(1) unlink;
- removal that **empties** the level — unlink plus an O(P) `splice`;
- `stage` **validation** — O(K), separate from the per-level splice costs paid
  at commit;
- `checkInvariants` cross-component pass — O(N + H), where H is every order
  OrderStore has ever held, because it walks historical active ids. Diagnostic
  only, never on the transaction path.

A batch creating or emptying many distinct levels is therefore O(K · P), not
O(K). Accepted for now: P is small for a single pair, and the structure is not
to be replaced before it has been measured.

---

## Revision 5 — the Planner (independent review 09, part 3)

### The token contradiction

Review 09 observed that a planner described as token-free yet returning tokens
is contradictory. It is. Two functions:

| | purity | job |
|---|---|---|
| `plan(market, state, command, options)` | reads only | all arithmetic, matching, accounting |
| `prepare(state, plan)` | stages | calls each component's `stage()`, collects tokens |

`plan` has no staging whatever, so its purity is mechanically checkable: every
fingerprint must be byte-identical afterwards. `prepare` contains no arithmetic
of its own, so a bug there can only be a wiring bug, never a financial one.

`prepare` stages OrderStore **before** OrderBook, because the book's token is
bound to the store's batch and verifies at commit that the store went first.

### Determinism

No clock, no randomness, no output that depends on iteration order. The new
order's id is an **input** (`options.newOrderId`), not something the Planner
allocates — allocating would make it stateful. The same command against the
same state produces the same plan byte for byte, asserted by test 4.

### Reserve before matching

The taker's worst-case cost moves from available to locked before the book is
consulted:

| side | reserve | asset |
|---|---|---|
| buy | `settle(limitPrice, quantity)` | quote |
| sell | `quantity` | base |

A taker who cannot afford their own limit is rejected with no matching
attempted (tests 5, 6). This is what keeps the accounting safe across a sweep:
the money was set aside at the worst price the order could possibly pay.

### Who can receive price improvement — provably one party

The taker on a **buy**, and nobody else:

- A buy taker reserves at their limit and executes at maker prices at or below
  it. The difference is over-reservation and is released.
- A sell taker reserves `quantity` in **base**, which is exact at any execution
  price. Nothing is over-reserved; they simply receive more quote (test 13).
- A maker always executes at their own price — the price they reserved
  against. Never over-reserved.

The released amount is `settle(limit, executed) − Σ quoteAmount`. Because
`settle` is exactly distributive over lot-aligned quantities,
`settle(limit, quantity) = settle(limit, executed) + settle(limit, resting)`,
so the locked remainder is exactly the reserve for what still rests —
verified by hand in tests 14 and 16.

### The provisional overlay

Balances are read through a copy-on-read overlay keyed `userId|asset`, seeded
lazily from Accounts. Without it, a taker sweeping two orders from the same
maker would compute both fills against that maker's original balance and the
second would overwrite the first (test 20). Every read and write during
planning goes through it, so each step sees the effects of the ones before.

`updates()` emits absolute post-transaction values in first-touch order, and
omits accounts whose balance did not actually change.

### Counters are read, never advanced

`plan` checks revision headroom on all three components and that the new order
id is free, so `prepare` cannot fail for those reasons after planning has
already succeeded. Test 26 covers the duplicate id; the soak (test 31) asserts
the property directly — any `prepare` failure after an accepted plan is a test
failure, not a business outcome.

### Self-trade

Rejected outright (`SELF_TRADE`), so the taker's intent is never silently
altered. Real venues offer cancel-newest, cancel-oldest and cancel-both
instead; those need a policy input and are deferred, not forgotten.

### Three findings from reviewing the tests

All twenty-three numbered tests passed on the first run, which is the moment to
distrust the tests rather than the code. Reviewing them produced three
corrections.

**1. The purity assertion was unverified.** Injecting a one-unit credit into
the planning path fails 19 tests with "plan must not mutate authoritative
state". The check is not vacuous.

**2. `NOTIONAL_LIMIT_EXCEEDED` is unreachable.** Validation bounds price at
`maxAlignedPrice` and quantity at `maxAlignedQuantity`, and `createMarket`
derives `maxNotional` such that

```
settle(maxAlignedPrice, maxAlignedQuantity) === maxNotional
```

**exactly** — confirmed for `baseDecimals` 8 and for 6, the smallest the
exactness condition permits, where it also saturates `MAX_BALANCE`. That is
the earlier `baseDecimals >= 6` derivation confirmed from the other direction.
The guard stays as a tier-2 assertion against validation and market
construction drifting apart; test 29 documents why it cannot fire from
outside, rather than pretending it is a reachable rejection.

**3. Seven paths were untested.** Sell-side partial resting, sell-side
sweeping, duplicate order ids, cancelling a partially-filled order, cancelling
something with nothing open, and the two limit guards. Tests 24 to 30.

### Verified fault detection

A test suite that has never failed proves nothing, so four defect classes were
injected and each was caught by a different layer:

| injected defect | caught by |
|---|---|
| execution at the taker's price | hand-written maker-price tests (7 failures) |
| maker never paid | `PLAN_NOT_CONSERVATIVE` inside `plan` (15) |
| taker credited twice | `PLAN_NOT_CONSERVATIVE` inside `plan` (15) |
| order arithmetic corrupted, balances still conserving | the soak's staging-refusal assertion, `QUANTITY_IDENTITY_VIOLATED` (5) |

The fourth matters most: it conserves every balance perfectly and is still
invalid — review 07's lesson, now with a test that enforces it.

### The soak

Test 31 runs 4,000 random-but-valid commands against five funded accounts,
committing 2,605 of them, and after **every** committed transaction
re-verifies all three components' invariants (including the cross-component
pass) plus a global audit that no asset was created or destroyed. A seeded
xorshift PRNG makes any failure reproducible. The test also asserts that a
meaningful number of transactions actually committed, so it cannot pass by
bouncing off rejections.

---

## Revision 6 — Planner corrections (independent review 10, part 1)

Five defects reproduced against `42da394` before being corrected.

### 1. Self-trading restored

The Planner rejected a maker whose `userId` matched the taker's. Stage A
permits self-trading; the rejection was an unapproved product change and is
gone. The provisional overlay was already sufficient - both legs land on one
account and accumulate.

The reviewer's worked example now matches to the unit. Alice holds 1000 USDT
available and 2 BTC locked behind a sell at 90, then buys 5 BTC at 110:

```
reserve settle(110,5) = 550          available 450, locked 550
fill 2 @ 90, pay settle(90,2) = 180  locked 370
  ... and receive it as the seller   available 630
refund settle(110,2) - 180 = 40      available 670, locked 330
```

leaving 670 available, 330 locked (= `settle(110,3)`, the resting 3 BTC), 2 BTC
available and 0 locked. Tests 21 to 25 cover the worked example, a fully
executed self-trade, a partial self-trade with a resting remainder, both taker
sides, a sweep spanning self-owned and another user's orders, and an unrelated
reservation on the same account.

Two properties the self-trade tests surfaced, both correct and worth naming:

- **A self-trade's quote leg nets out exactly.** The taker pays itself and is
  paid, so the quote balance ends where it began and the overlay correctly
  emits no update for it. The strongest form of "an unrelated reservation was
  untouched" is therefore that no update exists at all - not even a rewrite to
  the same value.
- **The base legs do not cancel.** Sold base leaves *locked* while bought base
  arrives in *available*, so a self-trading sell taker of 3 with 1 filled ends
  at 3 available / 2 locked, not 2 / 2.

### 2. Complete resolved transaction

`TransactionPlan` became `ResolvedTransaction`, covering credit, place and
cancel: transaction sequence and expected predecessor, the complete accepted
order record, existing order updates, full trade records (trade id, buyer and
seller, maker and taker order references, maker price, quantity, quote
amount), absolute balance updates, supply updates, created accounts, book
operations, and the resulting counters.

Counters are owned by the Engine and passed **in**. Allocating provisional
identifiers from values handed to it does not make the Planner stateful: it
reads, derives, returns, and holds nothing between calls. Allocation rules:
every accepted command consumes one transaction sequence; a placement consumes
one order id; each fill consumes one trade id; credits and cancellations
consume neither. Safe-integer headroom is checked for each.

Credit is planned by asking `Accounts.stageCredit` what its intent-based
staging would produce and not committing, so credit semantics stay in one
place (review 07's split exists precisely so credit cannot be re-expressed as
a balance rewrite). `prepare` re-stages the original intent and verifies the
staged result agrees with the plan field by field, rejecting
`CREDIT_PLAN_DISAGREES` otherwise.

### 3. Stale plan preparation prevented

Staging tokens protect staging-to-commit. They said nothing about
planning-to-staging, and the gap was real: plan an order needing 100 more
locked, cancel an unrelated order, apply the cancellation, prepare the stale
plan. It was accepted, leaving **200 locked behind orders requiring 0** -
conserving perfectly and still false.

`plan` now returns a `PlanContext` alongside the transaction: the three
component instances and the revision each was at, plus the counters. It is
runtime-only and never enters the transaction, which stays serializable WAL
data. `prepare` requires it and refuses `STALE_PLAN` unless every instance is
identical, every revision unchanged and the counters still match.

### 4. The notional guard was dimensionally wrong

It compared the reserve against `maxNotional` regardless of side, but a sell
reserve is denominated in **base** units and `maxNotional` in **quote**. In a
market with `baseDecimals: 18`, `tickSize: 3e17`, `lotSize: 10`, the bound
(9e17 quote) is smaller than `maxAlignedQuantity` (1e18 base), so a fully
funded sell of the maximum quantity was rejected. Restricted to buys, where it
is dimensionally meaningful - and still unreachable there, as revision 5
established. Test 30 regresses the reviewer's market.

### 5. Token and records now cannot disagree

`StoreAccepted` is an ordinary object holding both the token and the records,
so a caller could build one containing token A and records B - and did, in the
reproduction. `OrderBook.stage` now takes the **token alone** and reads the
projected records from `OrderStore.recordsFor`. With one argument there is
nothing left to mismatch.

`hasCommitted` reported `consumed`, which is set *before* the writes begin, so
it could claim success for a batch that failed mid-write. There are now two
flags: `consumed` still rises before the writes to prevent replay,
`committed` only after they finish, and `hasCommitted` reports the latter.

The three token classes were structurally empty, so TypeScript accepted any
object where a token was expected - which is why the mismatched wrapper
typechecked. Each now carries a private `#brand` field, making them nominal.
Branding immediately surfaced 21 call sites in the existing tests that had
been passing wrappers where tokens were expected.

**A cost worth recording.** Binding records to the token removed a test seam
along with the defect. Two defensive branches are now unreachable from any
caller: `QUANTITY_DID_NOT_DECREASE`, and the quantity rule for a reduce-to-zero
on a still-live record. Test 25 proves the unreachability by showing every
route closed (`NO_CHANGE`, `QUANTITY_IDENTITY_VIOLATED`, `DUPLICATE_ORDER_ID`)
rather than quietly dropping the coverage. Both branches stay as defence in
depth.

### 6. Deep immutability

The plan was shallowly frozen, so `balanceUpdates[0].availableAfter = ...` and
`bookOperations.push(...)` both succeeded - the values staged, committed,
returned and eventually logged could diverge by ordinary assignment.
`deepFreeze` now walks the whole graph. `readonly` is erased at runtime and
guarantees nothing once the value leaves the compiler.

**Replay idempotency corrected.** Absolute post-transaction values do *not* by
themselves make replay idempotent, and the previous comment implying so was
wrong. Applying a transaction twice would advance counters twice and could
re-create an order. Sequence checking and duplicate suppression remain
necessary; they belong to the WAL, not to the shape of this record.

### 7. Clarifications

- **Unknown accounts** are rejected explicitly (`UNKNOWN_ACCOUNT`) rather than
  falling through to `INSUFFICIENT_BALANCE` on a zero balance.
- **Faults are no longer rejections.** `PlanResult` has three arms:
  `PlanAccepted`, `PlanRejected` (`fault: false` - a legitimate refusal) and
  `PlanInternalFailure` (`fault: true` - a broken invariant, tier 2, nothing
  mutated). Conservation and sign violations are faults; limit breaches are
  rejections. The test helpers assert the distinction.
- **Terminology.** `priceImprovement` became `overReservationRefund`. A sell
  taker can receive a *better execution price*; only a buy taker is *refunded*,
  because only a buy taker over-reserves.
- **Revision bounds** come from each component's configured `limits`, not a
  hardcoded constant. Passing them does not guarantee staging will succeed -
  `prepare` validates again - and that is now stated rather than implied.
- **`stagedBalances`** is typed `StagedBalances`, not a conditional type.
  `stagedOrders` and `stagedBook` are nullable, because a credit stages
  neither and the previous code faked a token with a cast.
- **Cancellation messages** match for missing and unauthorised orders, but the
  *codes* differ and are externally visible, so this is cosmetic rather than a
  confidentiality guarantee. Said plainly.

### Soak, strengthened

Test 40 now also reconstructs, after every committed transaction, each
account's **required reservations** from its own open orders - locked base
against open sell quantities, locked quote against exact buy reservations -
and asserts the committed book is never crossed. Review 10 is right that
conservation never checked whether locked amounts corresponded to anything.

A representative run: 2,954 transactions committed, 2,166 fills, 651
multi-maker sweeps, 365 self-trades, 544 over-reservation refunds. The test
asserts minimum counts for each, so it cannot pass by bouncing off rejections.

---

## Revision 7 — the Engine, and independent verification (review 10, parts 2-3)

### Public interface

```ts
class ExchangeEngine {
  constructor(marketInput: unknown, initialCounters?: Counters)

  execute(raw: unknown): ExecutionOutcome        // trading
  executeAdmin(raw: unknown): ExecutionOutcome   // credit only

  // ordinary reads - all refused when poisoned
  get market(): Market
  get counters(): Counters
  balanceOf(userId, asset): BalanceView
  supplyOf(asset): bigint
  orderOf(orderId): OrderRecord | undefined
  bestBid() / bestAsk(): bigint | null
  bookSnapshot(side): readonly LevelView[]
  knownAccounts(): readonly UserId[]
  allOrders(): readonly OrderRecord[]

  // diagnostics - available when poisoned, which is their purpose
  get poisoned(): boolean
  diagnosticSnapshot(): DiagnosticSnapshot
  checkInvariants(): readonly string[]
}
```

`ExecutionOutcome` is one of four shapes: accepted (carrying the resolved
transaction), `rejected`, `internal`, `poisoned`. No component instance and no
staging token is reachable through any of it.

### Execution and failure flow

```
validate -> plan -> prepare  │  commit accounts -> store -> book -> counters
            (pure)  (stages) │
   reversible by discarding  │  not reversible at all
```

| what happened | authoritative state | identifiers | engine |
|---|---|---|---|
| business rejection | untouched | none consumed | usable |
| fault before application | untouched | none consumed | usable, fault reported |
| anything thrown after the first commit | partially applied | sequence not advanced | **poisoned** |

Poisoned refuses `execute`, `executeAdmin` and every ordinary read, because
those reads implicitly promise invariants the state no longer satisfies. Only
`diagnosticSnapshot()` and `checkInvariants()` survive, and the snapshot
carries `potentiallyInconsistent: true` unconditionally - a snapshot is a
warning by nature. **No rollback is claimed.**

`PoisonRecord` records `completed: ApplyStep[]` and `failedAt`, not a single
phase. A phase field could not answer the question forensics asks: recording
"accounts" left it ambiguous between the accounts commit failing and it
succeeding while the next step failed.

### Counter ownership

The Engine owns all three counters; the Planner is stateless and receives
them. Allocation:

| command | transaction seq | order id | trade id |
|---|---|---|---|
| credit | 1 | 0 | 0 |
| cancel | 1 | 0 | 0 |
| place, no fill | 1 | 1 | 0 |
| place, n fills | 1 | 1 | n |

Counters advance only after every component has committed, so a rejected
command consumes nothing and the next accepted placement takes the id the
rejection did not. Exhaustion is a **rejection**, not a fault, and the three
counters fail independently: an exhausted sequence stops everything including
credits, an exhausted order id stops only placements, an exhausted trade id
stops only a placement that would fill.

The constructor's optional `initialCounters` is initial state, not a mutation
hook - it cannot change a running engine. A resumed engine will need exactly
it, and meanwhile it makes exhaustion testable without issuing 2^53 commands.

### The ten integrated invariants

1-3 delegate to Accounts, OrderStore and OrderBook (the last with
`crossComponent: true`). Then:

4. each account's **locked base** equals the summed open quantity of its
   active sells;
5. each account's **locked quote** equals the summed exact reservations of its
   active buys;
6. the committed book is not crossed;
7. counters are positive safe integers, never below a high-water mark, and no
   stored order id reaches `nextOrderId`;
8. every active order belongs to an existing account;
9. lifecycle representation - open means resting, terminal means not, and the
   quantity identity closes;
10. credited supply equals everything held.

4 and 5 are the ones conservation could never give. Conservation says no asset
was created; it says nothing about whether locked amounts correspond to any
outstanding obligation. These rebuild the obligation from the orders
themselves. The check is full-state and deliberately off the transaction path.

### Fault injection

`src/engine/faults.ts` is the entire capability: it can make a commit throw at
one named step and can do nothing else. No balance, order or counter is
reachable through it, and no production path imports it.

### Independent verification

`test/reference/ReferenceExchange.ts` is a second implementation written to be
obviously correct rather than efficient, sharing no code with the first: a flat
array of orders re-sorted on demand instead of sorted price arrays with linked
FIFO queues and cached totals; a plain balance map mutated in place with no
staging, tokens, two-phase commit or overlay; its own validation and lifecycle
handling.

**One thing is not independent, and the file says so.** The settlement formula
is `(p * q) / 10^baseDecimals` and there is no second correct way to write it.
The reference derives it from the market parameters without importing anything,
so a typo would diverge - but an error in the formula itself would be shared.
That risk is covered by the hand-calculated settlement tests, not by this.

The differential harness compares, after **every** command: acceptance or
rejection and the code, trades and execution order with every identifier, the
accepted order id, executed and resting quantities, the refund, created
accounts, every account's available and locked balance in both assets,
credited supply, every order's lifecycle state, best bid and ask, the full book
level by level with order ids in time order, and all three counters.

Six permanent deterministic scenarios plus five workload shapes across five
seeds: 10,170 commands, 6,599 accepted, 4,451 fills, 1,252 multi-maker sweeps,
279 cancellations, 1,160 self-trades, 787 refunds, 3,571 rejections over seven
codes. Minimum counts are asserted so the suite cannot pass by bouncing off
rejections.

**The harness was verified to fail.** Four injected defects were each caught:
execution at the taker's price (30 of 32 tests failed), reversed time priority
within a price level (26), no over-reservation refund (29), cancellation
releasing half the reservation (27). The time-priority case is the one that
matters most: it is invisible to every conservation and reservation invariant,
because the right total moves to the wrong account. That is precisely the class
of defect a production-checks-production oracle cannot see, and the reason this
reference exists.
