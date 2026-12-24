# Stage A — Low-Level Design

**Scope:** a pure, sequential, in-memory exchange engine. No HTTP, no WAL, no
PostgreSQL, no concurrency. A library plus a test harness.

**Status:** design. Not approved. Not implemented.

**Relationship to the previous implementation:** none. This is a clean design.
The previous engine is preserved at commit `e385148` as historical reference.
No file from it is carried forward into Stage A.

---

## A. Domain specification

### A.1 Configured market

Stage A supports exactly one trading pair, fixed at construction.

| Property | Value for the reference pair | Meaning |
|---|---|---|
| `base` | `BTC` | the asset being bought and sold |
| `quote` | `USDT` | the asset paid with |
| `baseDecimals` | 8 | smallest base unit is 1e-8 BTC |
| `quoteDecimals` | 6 | smallest quote unit is 1e-6 USDT |
| `tickSize` | 10_000 quote units | prices must be a multiple (0.01 USDT per BTC) |
| `lotSize` | 10_000 base units | quantities must be a multiple (0.0001 BTC) |

Fees are zero in Stage A. There are no withdrawals and no order amendment.

### A.2 Supported commands

| Command | Effect |
|---|---|
| `CreditBalance` | bootstrap/deposit: increase a user's available balance |
| `PlaceLimitOrder` | GTC limit buy or sell; reserve, match, rest the remainder |
| `CancelOrder` | cancel a resting order by id; release its remaining reservation |

Every command returns a `TransactionResult`. Nothing else mutates state.

### A.3 Trading rules

- **Price-time priority.** Better price first; within a price, earliest arrival first.
- **Maker-price execution.** A trade executes at the resting order's price.
- **Reserve before matching.** The full reservation is taken on acceptance,
  before any matching work begins.
- **Self-trading is permitted** and documented as a known limitation.
  Prevention is a feature, deferred.
- **Partial fills retain arrival priority.** A partially filled resting order
  keeps its original sequence number and does not move to the back of its queue.

### A.4 Order lifecycle

States:

```
            ┌──────────────┐
   (reject) │              │
  ──────────┤  REJECTED    │   terminal; no state change of any kind
            └──────────────┘

   accept ──> OPEN ──┬──> PARTIALLY_FILLED ──┬──> FILLED      (terminal)
                     │                       │
                     ├──> FILLED             ├──> CANCELLED   (terminal)
                     │                       │
                     └──> CANCELLED ─────────┘
```

Legal transitions, and nothing else:

| From | To | Trigger |
|---|---|---|
| OPEN | PARTIALLY_FILLED | a fill that leaves `openQty > 0` |
| OPEN | FILLED | a fill that leaves `openQty == 0` |
| OPEN | CANCELLED | cancel |
| PARTIALLY_FILLED | PARTIALLY_FILLED | another fill leaving `openQty > 0` |
| PARTIALLY_FILLED | FILLED | a fill leaving `openQty == 0` |
| PARTIALLY_FILLED | CANCELLED | cancel of the remainder |

`REJECTED` is not a state an order enters; a rejected command creates no order.
This answers the open product question: **rejected requests produce a request
outcome, not an order record.** Order ids are allocated only on acceptance, so
the id sequence has no gaps from rejections.

### A.5 Quantity identity

For every order, at all times:

```
originalQty == executedQty + openQty + cancelledQty
```

- `openQty > 0`  ⟺  the order is resting in the book
- `cancelledQty > 0`  ⟹  the order is terminal (CANCELLED)
- `executedQty == originalQty`  ⟺  FILLED

Cancellation moves the whole of `openQty` into `cancelledQty` in one step.

---

## B. Financial representation

All monetary and quantity values are `bigint`. `number` is used only for array
indices, order ids, sequence numbers and benchmark timings — never for a value
that represents money or an asset amount.

### B.1 Units

| Term | Definition |
|---|---|
| **base unit** | the smallest indivisible amount of the base asset: `1e-8 BTC` |
| **quote unit** | the smallest indivisible amount of the quote asset: `1e-6 USDT` |
| **quantity** (`q`) | an integer count of base units |
| **price** (`p`) | an integer count of quote units per **one whole unit of base currency** |

So the human price `50 000.25 USDT per BTC` is stored as
`50_000.25 × 10^6 = 50_000_250_000` quote units, and the human quantity
`0.015 BTC` is stored as `0.015 × 10^8 = 1_500_000` base units.

### B.2 The settlement equation, and why it is exact

Notional cost in quote units:

```
cost(p, q) = (p * q) / 10^baseDecimals
```

Worked example: `p = 50_000_250_000`, `q = 1_500_000`

```
p * q            = 75_000_375_000_000_000
/ 10^8           =        750_003_750 quote units
                 =            750.00375 USDT        ✓
```

The division must be **exact**, or the exchange silently creates or destroys
value. BigInt division truncates, so this is not a rounding question — it is a
correctness question.

**Exactness condition.** Require every price to be a multiple of `tickSize`
and every quantity a multiple of `lotSize`. Then any product is

```
(k · tickSize) · (m · lotSize) = k·m · (tickSize · lotSize)
```

which is divisible by `10^baseDecimals` for all `k, m` **if and only if**

```
(tickSize * lotSize) mod 10^baseDecimals == 0
```

This is validated once, at market construction, and it makes exactness a
property of the configuration rather than something each calculation has to be
careful about.

For the reference pair: `10_000 × 10_000 = 10^8`, and `10^8 mod 10^8 == 0`. ✓
The finest representable notional is therefore exactly 1 quote unit.

If a future pair is configured that fails this check, construction throws. The
engine cannot be built in an inexact state.

### B.3 Bounds

BigInt cannot overflow, but unbounded values cause two real problems: memory
and CPU exhaustion from adversarial input, and values that cannot be stored in
PostgreSQL later.

| Bound | Value | Reason |
|---|---|---|
| `MAX_PRICE` | `10^18` quote units | far beyond any real price; keeps products small |
| `MAX_QUANTITY` | `10^18` base units | same |
| `MAX_BALANCE` | `10^30` units | any balance must fit `NUMERIC(38,0)` in PostgreSQL |

Largest intermediate: `MAX_PRICE × MAX_QUANTITY = 10^36`, and after division
`10^28` — inside `NUMERIC(38,0)` with room to spare.

Every command is checked against these before any state is read.

### B.4 External representation

External input (HTTP bodies, WAL records, SQL rows) is untrusted text, not
numbers. The boundary rule:

> Financial values cross the boundary as **canonical decimal integer strings**,
> never as JSON numbers.

`JSON.parse` turns a numeric literal into a float64 and the precision is gone
before any validation can run. `"750003750"` survives intact.

Validation and conversion, in order:

1. the value is a string
2. it matches `/^(0|[1-9][0-9]{0,29})$/` — no sign, no decimal point, no
   exponent, no leading zeros, bounded length
3. `BigInt(s)` succeeds
4. the result is within the bound for its field
5. price is a multiple of `tickSize`; quantity is a multiple of `lotSize`

Only after all five does the value become an internal domain value. There is a
distinct TypeScript type for each side of that boundary so untrusted and
validated values cannot be confused:

```ts
type RawOrderRequest = {              // untrusted, from outside
  userId: unknown; side: unknown;
  price: unknown; quantity: unknown;
};

type PlaceLimitOrder = {              // validated, internal
  readonly userId: UserId;
  readonly side: Side;
  readonly price: bigint;             // multiple of tickSize, <= MAX_PRICE
  readonly quantity: bigint;          // multiple of lotSize,  <= MAX_QUANTITY
};
```

**Serialisation out:** `bigint.toString()`. `JSON.stringify` throws on a
BigInt, which is a feature — it makes accidental serialisation a loud failure
rather than a silent one. Every outbound financial value is converted
explicitly.

**Future PostgreSQL:** `NUMERIC(38,0)`, read back as a string and converted
with `BigInt()`. Never `bigint`/`int8` (too narrow) and never `float8`.

### B.5 Settlement equations

Let `L` be the order's limit price, `p` the execution (maker) price, `q` the
filled quantity, `r` a remaining quantity, `D = 10^baseDecimals`.

**Reservation on acceptance**

| Side | Asset reserved | Amount |
|---|---|---|
| buy | quote | `L * originalQty / D` |
| sell | base | `originalQty` |

**Fill of `q` at price `p` — buyer**

```
locked.quote    -= L * q / D            release the full slice reserved
available.quote += (L - p) * q / D      price improvement returned
available.base  += q
```

Cash actually paid: `L·q/D − (L−p)·q/D = p·q/D`. ✓

**Fill of `q` at price `p` — seller**

```
locked.base     -= q
available.quote += p * q / D
```

A sell reserves a quantity, which does not depend on price, so a sell never has
an improvement refund. For a resting sell, `p == L` always.

**Cancellation of remaining `r`**

| Side | Effect |
|---|---|
| buy | `locked.quote -= L*r/D`; `available.quote += L*r/D` |
| sell | `locked.base -= r`; `available.base += r` |

**Self-trade.** Buyer and seller are the same user, so the buyer's quote slot
and the seller's quote slot are the same slot. Applying the two sides
sequentially can dip a balance negative at the intermediate step even though
the net is correct. The planner therefore accumulates **net deltas per
`(userId, asset)`** and applies each slot once. Self-trade is then correct by
construction rather than by careful ordering.

**Conservation.** For each asset, summed over all users:

```
Σ (available + locked) == Σ credited
```

Trading moves value between accounts; only `CreditBalance` changes the total.

**Worked example — multi-level sweep with improvement**

Book (asks): Eve 0.01 @ 49 900, Bob 0.01 @ 50 000 (10:00), Charlie 0.01 @ 50 000 (10:02).
Alice: buy 0.025 @ 50 000. All quantities × 10^8, prices × 10^6.

| Step | Maker | q (base units) | p (quote units) | cost |
|---|---|---|---|---|
| reserve | — | — | — | `50_000_000_000 × 2_500_000 / 10^8 = 1_250_000_000` locked |
| fill 1 | Eve | 1_000_000 | 49_900_000_000 | 499_000_000 |
| fill 2 | Bob | 1_000_000 | 50_000_000_000 | 500_000_000 |
| fill 3 | Charlie | 500_000 | 50_000_000_000 | 250_000_000 |

Improvement released on fill 1: `(50_000_000_000 − 49_900_000_000) × 1_000_000 / 10^8 = 1_000_000` quote units (1.00 USDT).
Total locked consumed: `1_249_000_000 + 1_000_000 = 1_250_000_000`. ✓ Alice is fully filled, nothing rests.

---

## C. Data structures

Chosen for actual V8 and TypeScript behaviour, not translated from another
language. Every structure sits behind an interface so it can be replaced after
measurement.

### C.1 Ordered price levels

JavaScript has no ordered map. `Map` preserves **insertion** order, not sort
order, so it cannot answer "what is the best price" on its own.

| Option | Best price | Insert level | Remove level | Code |
|---|---|---|---|---|
| sorted array of prices + `Map<price, Level>` | **O(1)** | O(log P) search + O(P) `splice` | O(P) `splice` | ~40 lines |
| skip list | O(1) | O(log P) | O(log P) | ~200 lines |
| red-black tree | O(1) | O(log P) | O(log P) | ~300 lines |
| unsorted `Map` + scan | O(P) | O(1) | O(1) | ~10 lines |

**Chosen: sorted array of prices plus a `Map` from price to level.**

`splice` is O(P), which looks worse than a tree. It is a native memmove of a
contiguous array — for the hundreds-to-low-thousands of distinct price levels a
single-pair book actually holds, it is faster in wall-clock terms than chasing
pointers through a hand-written skip list, and it is forty lines instead of two
hundred.

Two arrays, one per side: `bidPrices` descending, `askPrices` ascending, so
`prices[0]` is the best price on both sides and the matching loop never
branches on side.

`bigint` is a valid `Map` key — `Map` uses SameValueZero, and two BigInts of
equal value are the same key — so prices need no string encoding.

This is a measured-later decision, recorded as such. If profiling shows level
insertion dominating, the interface allows a skip list to replace it without
touching the matcher.

### C.2 FIFO queue within a price level

Cancellation must remove an arbitrary order from the middle of a queue without
disturbing the others. An array cannot: `splice` from the middle shifts every
later element, and any stored index becomes wrong.

**Chosen: a hand-written doubly linked list of nodes.**

```ts
interface OrderNode {
  order: Order;
  prev: OrderNode | null;
  next: OrderNode | null;
}

interface PriceLevel {
  price: bigint;
  head: OrderNode | null;      // oldest — matches first
  tail: OrderNode | null;      // newest — new arrivals append here
  count: number;
  totalOpen: bigint;           // cached sum of node.order.openQty
}
```

`push_back` O(1), `front` O(1), unlink from anywhere O(1).

Worth noting explicitly: in C++ this design requires care about ownership and
iterator invalidation. In TypeScript object references are stable and the
garbage collector handles lifetime, so **the dangling-reference class of bug
does not exist here.** The cost is GC pressure from one node object per order,
which is a measurement question for a later stage, not a correctness one.

### C.3 Order-id index

```ts
ordersById: Map<OrderId, OrderNode>     // resting orders only
```

Cancel is: look up the node O(1), unlink O(1), decrement `totalOpen`, delete
from the index O(1), and if `count` reaches zero remove the level from the
`Map` and its price from the sorted array O(P).

Order ids are `number`, not `bigint` — they are counters, not money, and
`Number.MAX_SAFE_INTEGER` is 9 × 10^15.

### C.4 Price-level removal

An empty level must never remain, or the best-price lookup returns a level with
nothing behind it and the book advertises liquidity it does not have. Removal
happens inside the same private helper that unlinks the last node, so there is
no code path that can remove an order and forget the level.

### C.5 Order and trade history

The previous engine kept unbounded arrays of every order and every trade, which
grew for the process lifetime.

**Chosen: the engine keeps no trade history at all.** Each command returns a
`TransactionResult` containing the trades it produced. Tests accumulate them;
the future projector consumes them. History is not the engine's responsibility.

The engine does keep `Map<OrderId, Order>` covering orders in all states,
because cancel must distinguish "unknown id" from "already filled". This map
grows with the number of orders ever placed. For Stage A — in-memory, bounded
by the test workload — that is acceptable and recorded as a known growth
characteristic. The fix belongs with snapshots in a later stage.

---

## D. Module responsibilities

Six modules. Each owns a clearly delimited piece of state or none at all.

| Module | Owns | Pure? |
|---|---|---|
| `domain/units.ts` | nothing | pure — unit types, bounds, `cost()`, exactness check |
| `domain/validate.ts` | nothing | pure — untrusted input → validated command, or rejection |
| `state/Accounts.ts` | all balances | mutable, but only via `apply` |
| `state/OrderBook.ts` | resting orders, levels, index | mutable, but only via `apply` |
| `engine/Planner.ts` | nothing | **pure — reads state, returns a plan, never mutates** |
| `engine/Engine.ts` | sequence counters, poisoned flag | orchestrates validate → plan → apply |

Public surface:

```ts
class ExchangeEngine {
  constructor(market: MarketConfig);

  execute(cmd: RawCommand): TransactionResult;   // the only mutating entry point

  // read-only inspection, for tests and future read paths
  snapshotState(): StateFingerprint;
  bestBid(): bigint | null;
  bestAsk(): bigint | null;
  balanceOf(userId: UserId, asset: AssetId): { available: bigint; locked: bigint };
  checkInvariants(): InvariantReport;            // throws nothing; reports
}
```

Authoritative state lives in exactly two places: `Accounts` and `OrderBook`.
Nothing else holds a mutable copy.

---

## E. Transaction planner

The review requires: command validation → deterministic transaction planning →
state application, with planning not mutating authoritative state.

### E.1 Phase 1 — Validate

A pure function of `(rawCommand, market)`. Shape, types, bounds, tick and lot
multiples, side enum. No state is read, so this phase cannot be affected by the
book.

A second validation step reads state: does the user exist, is the order id
known, does the caller own it, is `available` sufficient for the reservation.

Both produce either a validated command or a `Rejection { code, message }`.

### E.2 Phase 2 — Plan

A pure function of `(validatedCommand, Accounts, OrderBook)` returning a
`TransactionPlan`. It reads authoritative state and writes none of it.

**The multi-level sweep, and how earlier fills in the same command are accounted for.**

A taker crossing several levels consumes makers one at a time. Each fill
changes the maker's remaining quantity, and the planner must see that change
when it looks at the same maker again — but it is forbidden from writing to the
book.

It therefore maintains a **provisional overlay**, local to the one command:

```ts
const provisionalOpen = new Map<OrderId, bigint>();   // orderId -> remaining
const effectiveOpen = (o: Order) => provisionalOpen.get(o.id) ?? o.openQty;
```

The walk:

```
remaining := taker.quantity
while remaining > 0 and the best opposing level crosses the taker's limit:
    node := head of that level
    makerOpen := effectiveOpen(node.order)
    fillQty  := min(remaining, makerOpen)
    record a trade at node.order.price for fillQty
    provisionalOpen.set(node.order.id, makerOpen - fillQty)
    accumulate net balance deltas for both parties
    remaining -= fillQty
    advance to the next node, or the next level when this one is exhausted
if remaining > 0:
    plan a new resting order for `remaining`
```

Each maker is visited at most once in strict priority order and quantities only
decrease, so the overlay holds one entry per maker touched — it is O(fills),
not O(book). **No state is copied.** The review's concern about cloning the
whole exchange per command is addressed by never cloning anything: the overlay
is the only extra memory, and it is proportional to the work actually done.

Balance deltas accumulate into `Map<"userId:asset", {available, locked}>`,
which is what makes self-trading correct — the two sides net out in one slot
before anything is applied.

### E.3 The transaction plan

```ts
interface TransactionPlan {
  readonly sequence: number;
  readonly trades: ReadonlyArray<{
    tradeId: number; price: bigint; quantity: bigint;
    makerOrderId: OrderId; takerOrderId: OrderId;
    makerUserId: UserId;  takerUserId: UserId;
  }>;
  readonly orderChanges: ReadonlyArray<{
    orderId: OrderId;
    executedDelta: bigint;
    newStatus: OrderStatus;
    removeFromBook: boolean;
  }>;
  readonly newRestingOrder?: Order;
  readonly balanceDeltas: ReadonlyArray<{
    userId: UserId; asset: AssetId;
    availableDelta: bigint; lockedDelta: bigint;
  }>;
}
```

Everything is resolved. No decision remains for the apply phase.

**This is deliberately also the shape of the future WAL record.** The
implications the review asked about:

| | Command logging (old design) | Result logging (this design) |
|---|---|---|
| Record size | tiny — one order | larger; a 50-fill sweep is a large record |
| Recovery | re-executes the matcher | applies resolved results |
| Matcher change | **invalidates every old log** | old logs still replay correctly |
| Projector | needs a replica engine | applies results directly |
| Schema versioning | version must gate matcher behaviour | version gates only the record format |

Result logging is the right trade: records are bigger, but recovery becomes
deterministic in a much stronger sense, and the projector stops depending on
the engine. Stage A does not implement any of this — it only ensures the plan
carries enough information that Stage C can serialise it unchanged.

### E.4 Phase 3 — Apply

Takes a plan, mutates `Accounts` and `OrderBook`. Order of operations:

1. compute every new balance value into a staging map
2. assert every staged `available` and `locked` is `>= 0`
3. commit the staged values in one pass
4. apply order changes and book mutations

Balances are therefore effectively atomic without copying anything: if step 2
finds a negative, nothing has been written yet.

**What if apply fails anyway?** By construction it can only fail on a
programming error, because every business condition was decided in phases 1
and 2. If one occurs the engine's state may be partially mutated and is no
longer trustworthy. The policy is **fail-stop**:

- throw a distinct `InvariantViolationError`
- set `poisoned = true`
- every subsequent `execute()` rejects immediately without touching state

No rollback is attempted. A partial rollback of a buggy apply is itself
unreliable, and silently continuing on corrupt financial state is the worst
available option. In Stage A, fail-stop ends the process. From Stage E onward,
the process exits and recovery rebuilds clean state from the log — which is
exactly why the fail-stop is safe to adopt now.

**Rejection atomicity.** A rejected command never reaches phase 3, so no
mutation is possible. This is structural, and it is tested by fingerprinting
state before and after.

---

## F. Invariants

Checked by `checkInvariants()` after every command in test builds.

**Financial**

| # | Invariant |
|---|---|
| F1 | `available >= 0` for every `(user, asset)` |
| F2 | `locked >= 0` for every `(user, asset)` |
| F3 | `locked(u, a)` equals the sum of outstanding reservations of `u`'s resting orders in `a` |
| F4 | for each asset, `Σ(available + locked)` over all users equals `Σ credited` |
| F5 | a resting buy's reservation is exactly `L * openQty / D`; a resting sell's is exactly `openQty` |
| F6 | a rejected command leaves the state fingerprint byte-identical |

**Order**

| # | Invariant |
|---|---|
| O1 | `originalQty == executedQty + openQty + cancelledQty` |
| O2 | all four quantities `>= 0`, and `executedQty <= originalQty` |
| O3 | `openQty > 0` if and only if the order is in the book |
| O4 | status agrees with the quantities |

**Order book**

| # | Invariant |
|---|---|
| B1 | after any completed command, `bestBid < bestAsk` — no crossed book remains |
| B2 | `bidPrices` strictly descending, `askPrices` strictly ascending, both matching the level `Map` keys exactly |
| B3 | no price level has `count == 0` |
| B4 | no resting order has `openQty == 0` |
| B5 | `ordersById.size` equals the number of resting orders, and every entry resolves to a node whose order has that id |
| B6 | `level.totalOpen` equals the sum of its nodes' `openQty` |
| B7 | within a level, nodes are in strictly ascending arrival sequence |
| B8 | a partially filled resting order's arrival sequence is unchanged |

B1 is the one that catches a broken matcher most reliably: if the engine ever
stops short of a fill it should have made, the book is left crossed.

---

## G. Testing

**Framework: `node:test` with `node:assert/strict`.** Built into Node, zero
dependencies, zero configuration. Cost: fewer conveniences than Jest or Vitest
(no snapshot testing, thinner mocking) — neither of which this project needs.

### G.1 Deterministic tests

- Every settlement equation in section B.5, with hand-computed expected values
  written as literals in the test, not derived by calling engine code.
- Price priority, time priority, multi-level sweep (the A/B/C/D case), exact
  level exhaustion, sweep larger than the whole book, partial fill then cancel.
- Boundary values: `quantity == lotSize`, `price == tickSize`, values at
  `MAX_PRICE` and `MAX_QUANTITY`, one unit over each bound, non-multiples of
  tick and lot.
- Validation: every malformed input shape — JSON number instead of string,
  negative, decimal point, exponent notation, leading zeros, empty string,
  `null`, `undefined`, oversize string.
- Rejection atomicity: fingerprint, run an expected rejection, compare.

### G.2 Property-based tests

A seeded generator produces random command sequences — credit, buy, sell,
cancel, with occasional deliberately invalid commands. After **every** command,
all invariants in section F are checked.

**Hand-written generator with an explicit PRNG** (xorshift32, about five lines)
rather than `fast-check`. Zero dependencies, the seed is printed on every run,
and a failing seed reproduces the exact sequence. The cost is no automatic
shrinking — a failing case arrives at full length rather than minimised. If
that becomes painful in practice we add `fast-check` then, with that experience
as the justification.

### G.3 Differential testing

A **reference matcher** written independently of the real engine:

- a single flat array of resting orders
- matching by sorting the array on `(price, sequence)` and scanning linearly
- no price levels, no linked list, no index, no caching
- O(n²) and obviously correct by inspection

It must share **no code** with the real engine beyond the unit arithmetic in
`domain/units.ts`, and it is written from the specification in this document
rather than from the engine's source.

The same generated command sequences run through both. After each command the
full state fingerprints — balances, resting orders with quantities and
sequences, trades emitted — must be identical.

This is the strongest check in the suite: it has no shared assumptions with the
optimised implementation, so a bug would have to occur identically in two
independently written matchers to escape.

### G.4 Regression

Every defect found gets a named test reproducing it, with the seed if it came
from a property run. Expected outcomes are never edited to make an
implementation pass.

---

## H. Roadmap after Stage A

Conceptual only; each stage is designed and reviewed when reached.

| Stage | Content | Why it comes here |
|---|---|---|
| **A** | in-memory engine, accounting, planner, tests | nothing is meaningful until matching and money are correct |
| **B** | single-writer command processor; command queue; idempotency keys and outcome cache | ordering and duplicate handling must exist before anything is logged |
| **C** | WAL: result-logged records, length + CRC32 framing, append/durable/applied sequence tracking | the plan from Stage A is already the record payload |
| **D** | group commit; explicit durable watermark published between processes | only meaningful once per-record fsync is measured first |
| **E** | crash recovery; genesis as record 0; exclusive process lock | recovery is untestable without a log and a watermark |
| **F** | snapshots and log compaction; bounded order history | needed once replay time grows |
| **G** | PostgreSQL projection applying resolved results, respecting the durable watermark | the D2 defect is designed out rather than patched |
| **H** | HTTP command API and read API | the engine must be correct before it is exposed |
| **I** | fresh benchmarks: in-process engine throughput, then end-to-end, per durability mode | no number is claimed before the thing it measures is correct |
| **J** | optional frontend | never at the expense of backend correctness |

---

## Known limitations of Stage A, stated plainly

1. Self-trading is permitted.
2. No market orders, IOC, FOK, post-only, or amendment.
3. No fees.
4. One trading pair.
5. `Map<OrderId, Order>` grows with total orders placed; no eviction.
6. No durability of any kind — a crash loses everything. By design.
7. No concurrency. A single synchronous caller is assumed.
8. Fail-stop on unexpected apply failure, with no rollback.
