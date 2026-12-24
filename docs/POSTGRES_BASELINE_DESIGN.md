# PostgreSQL transactional baseline — design proposal

**Status: proposal. Not implemented.** Review 11 asks for independent review
before any implementation begins, and none has.

The purpose is a **semantically equivalent, database-authoritative** exchange
that can be compared against the frozen Stage A engine and against the same
independent reference matcher. It is not a straw man: nothing here is made slow
on purpose, and where a choice trades throughput for correctness that is stated.

The historical implementation's financial logic is **not** reused. Its fifteen
catalogued defects — no locked balance, non-durable records published to the
projection, `NaN` passing validation — are exactly what Stage A was rebuilt to
avoid.

## Claims verified against a real server first

Three mechanisms this design rests on were tested on PostgreSQL 16.15 before
being proposed, rather than asserted:

| claim | result |
|---|---|
| `NUMERIC(38,0)` stores 10^30 exactly and returns it losslessly | **exact**; `1e18 * 1e18 = 1e36` exact; `div`/`mod` available for exactness checks in SQL |
| `BIGSERIAL` leaves gaps when a transaction rolls back | **confirmed** — ids 1 and 3, with 2 consumed by the rolled-back transaction |
| `SELECT … FOR UPDATE` under READ COMMITTED re-qualifies after the lock is granted | **confirmed** — a maker taken to `open_qty = 0` by a concurrent transaction was skipped once that transaction committed |

The second is load-bearing and rules out the obvious identifier design.

---

## 1. Domain equivalence

Every Stage A semantic is preserved, because the comparison is worthless
otherwise.

| semantic | how it carries over |
|---|---|
| market configuration | one row in `market`, same `base`, `quote`, `baseDecimals`, `quoteDecimals`, `tickSize`, `lotSize`, with the exactness condition enforced by `CHECK` |
| exact money | `NUMERIC(38,0)`, never `BIGINT` — `MAX_BALANCE` is 10^30 and `BIGINT` tops out at 9.22×10^18 |
| credit / place / cancel | the same three commands, same validation order, same rejection codes |
| maker-price execution | the resting order's price, never the taker's limit |
| price-time priority | `ORDER BY price, order_id` with a gapless, monotonic `order_id` |
| partial and complete fills | `open_qty`, `executed_qty`, `cancelled_qty` with the identity enforced as a `CHECK` |
| full upfront reservation | available → locked before any matching |
| buy over-reservation refund | `settle(limit, executed) − Σ quote_amount`, released to available |
| self-trading | permitted; both legs land on one account, which SQL handles naturally since they are separate rows per asset |
| account existence, aggregate supply | `account` table and `asset_supply` row, both authoritative |
| order / trade / transaction identifiers | gapless counters, see §3 |
| rejection atomicity | `ROLLBACK`, which is strictly stronger than Stage A's "plan, then discard" |
| equivalent returned outcomes | the same `ResolvedTransaction` shape, assembled from the committed rows |

---

## 2. Tables

```sql
CREATE TABLE market (                      -- exactly one row
  only_row      BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  base          TEXT    NOT NULL,
  quote         TEXT    NOT NULL CHECK (quote <> base),
  base_decimals SMALLINT NOT NULL CHECK (base_decimals BETWEEN 6 AND 18),
  quote_decimals SMALLINT NOT NULL CHECK (quote_decimals BETWEEN 0 AND 18),
  tick_size     NUMERIC(38,0) NOT NULL CHECK (tick_size > 0),
  lot_size      NUMERIC(38,0) NOT NULL CHECK (lot_size > 0),
  CHECK (mod(tick_size * lot_size, pow(10::NUMERIC, base_decimals)) = 0)
);

CREATE TABLE account (
  user_id    BIGINT PRIMARY KEY CHECK (user_id >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE balance (
  user_id   BIGINT NOT NULL REFERENCES account(user_id),
  asset     TEXT   NOT NULL,
  available NUMERIC(38,0) NOT NULL CHECK (available >= 0),
  locked    NUMERIC(38,0) NOT NULL CHECK (locked    >= 0),
  PRIMARY KEY (user_id, asset),
  CHECK (available + locked <= 1e30)
);

CREATE TABLE asset_supply (
  asset    TEXT PRIMARY KEY,
  credited NUMERIC(38,0) NOT NULL CHECK (credited >= 0 AND credited <= 1e30)
);

CREATE TYPE order_side   AS ENUM ('buy', 'sell');
CREATE TYPE order_status AS ENUM ('OPEN','PARTIALLY_FILLED','FILLED','CANCELLED');

CREATE TABLE order_ (
  order_id      BIGINT PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES account(user_id),
  side          order_side NOT NULL,
  price         NUMERIC(38,0) NOT NULL CHECK (price > 0),
  original_qty  NUMERIC(38,0) NOT NULL CHECK (original_qty > 0),
  open_qty      NUMERIC(38,0) NOT NULL CHECK (open_qty      >= 0),
  executed_qty  NUMERIC(38,0) NOT NULL CHECK (executed_qty  >= 0),
  cancelled_qty NUMERIC(38,0) NOT NULL CHECK (cancelled_qty >= 0),
  status        order_status  NOT NULL,
  created_seq   BIGINT NOT NULL,
  CHECK (original_qty = executed_qty + cancelled_qty + open_qty),
  CHECK ((status = 'FILLED') = (open_qty = 0 AND executed_qty = original_qty))
);

CREATE TABLE trade (
  trade_id        BIGINT PRIMARY KEY,
  transaction_seq BIGINT NOT NULL REFERENCES transaction_log(transaction_seq),
  maker_order_id  BIGINT NOT NULL REFERENCES order_(order_id),
  taker_order_id  BIGINT NOT NULL REFERENCES order_(order_id),
  buyer_user_id   BIGINT NOT NULL REFERENCES account(user_id),
  seller_user_id  BIGINT NOT NULL REFERENCES account(user_id),
  price           NUMERIC(38,0) NOT NULL CHECK (price > 0),
  quantity        NUMERIC(38,0) NOT NULL CHECK (quantity > 0),
  quote_amount    NUMERIC(38,0) NOT NULL CHECK (quote_amount >= 0)
);

CREATE TABLE transaction_log (
  transaction_seq BIGINT PRIMARY KEY,
  kind            TEXT   NOT NULL CHECK (kind IN ('credit','place','cancel')),
  user_id         BIGINT NOT NULL REFERENCES account(user_id),
  applied_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE counters (                    -- exactly one row
  only_row            BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  next_transaction_seq BIGINT NOT NULL CHECK (next_transaction_seq >= 1),
  next_order_id        BIGINT NOT NULL CHECK (next_order_id        >= 1),
  next_trade_id        BIGINT NOT NULL CHECK (next_trade_id        >= 1)
);
```

**The one index that matters.** Matching selects resting orders on one side, in
price-time order:

```sql
CREATE INDEX order_resting_bid ON order_ (price DESC, order_id ASC)
  WHERE side = 'buy'  AND open_qty > 0;
CREATE INDEX order_resting_ask ON order_ (price ASC,  order_id ASC)
  WHERE side = 'sell' AND open_qty > 0;
```

Partial indexes, so they hold only live orders and shrink as orders fill —
the storage analogue of Stage A's OrderBook indexing only what can still
execute, while `order_` as a whole plays OrderStore's role. Plus
`order_(user_id) WHERE open_qty > 0` for the aggregate-reservation invariant.

**Numeric conversion.** `node-postgres` returns `NUMERIC` as a JavaScript
string by default; `BIGINT` likewise. Both are parsed with `BigInt()` and sent
as strings. No value passes through `Number` at any point — a `NUMERIC` parsed
into a double would silently lose precision above 2^53, which is the same class
of bug as `JSON.parse("9007199254740991.1")` found earlier in this project.

---

## 3. Identifier allocation — and why not a sequence

`BIGSERIAL` is the obvious choice and is **wrong here**. Sequences are not
transactional: a rolled-back transaction keeps the value it drew, verified
above as ids 1 and 3 with 2 lost. Stage A guarantees that a rejected command
consumes no order id, and the differential harness compares `nextOrderId` after
every command — so sequence gaps would diverge on the first rejection.

So identifiers come from the single `counters` row, allocated inside the
transaction:

```sql
UPDATE counters
   SET next_transaction_seq = next_transaction_seq + 1,
       next_order_id        = next_order_id + $place,
       next_trade_id        = next_trade_id + $fills
 RETURNING next_transaction_seq - 1, next_order_id - $place, next_trade_id - $fills;
```

Gapless, rollback-safe, and comparable with the reference. **The cost is
explicit:** every transaction takes a row-exclusive lock on one row, so
transactions serialise on it. For the sequential baseline that is free. For the
concurrent configuration it is the dominant constraint, and §5 lists it as the
main unresolved decision rather than hiding it.

---

## 4. Execution

One SQL transaction per command. Matching logic stays in **TypeScript**, not
PL/pgSQL — see §5 for the trade-off.

**Placement:**

```
BEGIN ISOLATION LEVEL READ COMMITTED;
  SELECT … FROM market;                                   -- cached after first read
  SELECT … FROM counters FOR UPDATE;                      -- allocate, and serialise
  SELECT 1 FROM account WHERE user_id = $u;               -- existence
  SELECT available, locked FROM balance
    WHERE user_id = $u AND asset = $spend FOR UPDATE;     -- reserve target
  -- reject here if underfunded: nothing has been written
  SELECT order_id, user_id, price, open_qty FROM order_
    WHERE side = $opposite AND open_qty > 0
      AND price <= $limit                                 -- or >= for a sell
    ORDER BY price ASC, order_id ASC                      -- DESC for a sell
    FOR UPDATE;                                           -- lock the makers
  -- compute fills in TypeScript, exactly as the Stage A planner does
  SELECT … FROM balance WHERE (user_id, asset) IN (…) ORDER BY user_id FOR UPDATE;
  UPDATE balance … ;                                      -- absolute values
  UPDATE order_  … ;                                      -- absolute values
  INSERT INTO order_ …;                                    -- the taker's own order
  INSERT INTO transaction_log …; INSERT INTO trade …;
COMMIT;
```

Two details worth naming. The maker `SELECT … FOR UPDATE` is **not** given a
`LIMIT`: the taker's quantity decides how deep it goes, and a `LIMIT` guessed
up front would either lock too little (a second round trip mid-match) or too
much (needless contention). A cursor is the refinement if depth becomes a
problem. And balance rows are locked **in ascending `user_id`** after the match
set is known, which is what makes deadlock impossible (§5).

**Cancellation** locks the order row `FOR UPDATE`, re-reads `open_qty`, and
releases exactly `settle(price, open_qty)` — so a fill that committed in between
is seen, and the release matches what is actually still reserved.

**Rejection** is a `ROLLBACK`. This is strictly stronger than Stage A, where a
rejected command is a plan that was never applied: here even a failure
*mid-write* unwinds, which is the one guarantee PostgreSQL gives that the
in-memory engine cannot.

---

## 5. Concurrency

The initial baseline is **sequential**: one connection, one command at a time.
It establishes database-authoritative semantics and a latency floor. The
concurrent configuration is a later variant of the same schema.

| anomaly | how it is excluded |
|---|---|
| **double-spending** | the taker's balance row is locked `FOR UPDATE` before the reserve; two concurrent orders from one account serialise on that row, and the second re-reads the reduced `available` |
| **double execution of a maker** | maker rows are locked `FOR UPDATE`; a second taker blocks, and on acquiring the lock PostgreSQL re-qualifies the row against `open_qty > 0` and drops it if it is now filled — verified above |
| **lost balance updates** | every balance write is an absolute value to a row read under `FOR UPDATE` in the same transaction; there is no read-modify-write window |
| **price-time priority** | the ordering is `(price, order_id)` over a gapless monotonic id, so makers are consumed in priority order. Precisely: priority is a guarantee about the order **makers** are consumed, not about the order concurrent **takers** are served — that is scheduling, and no exchange guarantees it |
| **inconsistent reservation release** | cancellation and fills contend on the same order row, so a release is always computed from the committed `open_qty` |
| **deadlock** | a single global lock order: `counters`, then balances in ascending `user_id`, then orders in price-time order within one side. Opposite-side takers lock disjoint order sets; same-side takers lock in the same order; balance locks are taken after the match set is known, so there is no cycle |
| **unbounded retries** | with lock-based exclusion there are no serialisation failures to retry. Deadlock retries are capped (3, with jittered backoff) and an exhausted retry is **reported as a failure**, never looped |

**Isolation: READ COMMITTED with explicit row locks, not SERIALIZABLE.**
Recommended because the anomalies above are excluded by locking, and
SERIALIZABLE would add `40001` serialisation failures whose retry loops are
exactly what review 11 warns against. The cost is that correctness depends on
every load-bearing read being a *locking* read — a discipline the code must
hold, so each such `SELECT` carries a comment saying why it locks.

---

## 6. Comparison

**Shared workloads.** The `Command` type, the deterministic scenarios and the
seeded generators move into a shared module that the in-memory differential
harness, the feedback-driven driver and the PostgreSQL harness all import. The
same seeds then produce byte-identical command sequences for every
implementation.

**The same oracle.** The approved reference matcher judges PostgreSQL exactly
as it judges the engine: after every command, compare acceptance and rejection
code, trades and execution order with every identifier, balances, supply, order
lifecycle, best prices, the full book, and all three counters. The reference
stays in memory and is not ported.

**Three-way differential.** Engine vs reference, PostgreSQL vs reference, and
engine vs PostgreSQL. The third is redundant when both agree with the reference
but localises a disagreement when they do not.

**Benchmark categories**, reported with the same outcome-category buckets Stage
A now uses:

| configuration | durability | execution boundary |
|---|---|---|
| in-memory, Stage A | **none** | one process, one thread, no I/O |
| PostgreSQL sequential, `synchronous_commit = off` | buffered, lost on crash | one connection, one command at a time |
| PostgreSQL sequential, `synchronous_commit = on` | **durable, fsync per commit** | as above |
| PostgreSQL concurrent, `synchronous_commit = on` | durable | N connections |
| future WAL-durable in-memory | durable, group commit | one writer |

**The honest framing.** Stage A's figures and durable PostgreSQL's are not
comparable as architectures: one survives a crash and the other does not, and
the difference is mostly one fsync. Running PostgreSQL with
`synchronous_commit = off` as well gives a like-for-like non-durable point, so
the comparison separates *"what does a database cost"* from *"what does
durability cost"* — two questions the previous implementation's 181 ord/s
figure conflated.

Recorded per run: `synchronous_commit`, `fsync`, `wal_level`,
`full_page_writes`, `commit_delay`, `shared_buffers`, `max_connections`, server
version, and whether the data directory is on the same filesystem as the
workspace.

---

## 7. Unresolved decisions — for the reviewer

**(a) Gapless identifiers versus real concurrency.** The `counters` row
serialises every transaction, so "concurrent PostgreSQL" would be concurrent
only in its read and validate phases. Options: keep it and measure the cost,
making the concurrency claim a modest one; or allocate from sequences and
accept gaps, which breaks comparability with the reference. **I recommend
keeping the counters row**, because comparability is the entire point of the
exercise and a throughput number that cannot be checked against an oracle is
not worth having. The cost is that the concurrent configuration will likely
show little gain, which should be predicted in advance rather than discovered
and explained away. This is the decision I would most like reviewed.

**(b) Matching in TypeScript or in PL/pgSQL.** TypeScript reuses the verified
Stage A planner logic; PL/pgSQL would cut round trips but is a third
implementation of the matching rules to verify. **I recommend TypeScript**, and
mitigating round trips by batching all writes into one multi-statement command.
Cost: several round trips per command even over a Unix socket, which will
dominate the sequential latency figure — so that figure measures the
architecture, not the matching.

**(c) `CHECK` constraints as a backstop.** They duplicate guarantees the
application already makes, and a violation aborts with a less informative error
than a planner rejection. **I recommend keeping them**, because they are the
only part of this design that would catch a TypeScript bug writing an
impossible row, and that is precisely the failure the whole exercise is meant
to detect.

**(d) Where the taker's order row is inserted.** Before matching gives a stable
`order_id` for trade foreign keys; after matching avoids writing a row that may
be immediately filled. The identifier is already allocated from the counters
row either way, so **I recommend inserting after matching**, in the same write
batch. Open only because it interacts with the `trade.taker_order_id` foreign
key being `DEFERRABLE` or not.

**(e) Whether `balance` rows should exist for zero balances.** Stage A
normalises them away. Keeping zero rows in PostgreSQL would avoid an
`INSERT … ON CONFLICT` on first credit; deleting them matches Stage A's
fingerprint. **I recommend matching Stage A** and deleting, so the two
implementations' `knownAccounts` and supply reconciliation agree without a
special case.
