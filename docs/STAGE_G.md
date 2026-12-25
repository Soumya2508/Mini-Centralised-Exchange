# Stage G — PostgreSQL CQRS read models

## The problem, stated precisely

Every read in Stages A–F goes through the single writer. `balanceOf`,
`allOrders`, `bookSnapshot` and the rest are answered on the same thread that
executes decisions, which is *why* they are consistent — and also a ceiling: a
read costs the writer exactly the attention a decision would.

The reads an exchange's users actually want are the expensive ones. Order-book
depth, a user's open orders, a paginated trade history: a dashboard polling
depth is in direct contention with order execution, and a trade history query
has to walk history the writer holds no index for.

## The constraints that make this design the only one that fits

1. **The log stays authoritative.** Whatever is added must be deletable without
   losing an acknowledged transaction. This rules out moving financial
   decision-making back into PostgreSQL, which is what Stage B did and which is
   retained as a separate benchmark baseline, not as the architecture.
2. **The single-writer invariant must survive.** Nothing may race the writer
   for state. A projector that read engine state would be exactly that race.
3. **Trading must never wait on the read model.** No synchronous PostgreSQL
   dependency may enter the acknowledgement path, or an outage in a derived
   component would stop the exchange.
4. **A projection must be rebuildable.** If it can drift, there must be a way
   to discard and reconstruct it, or divergence becomes permanent.

Given (1)–(3), the projector cannot share the writer's state, cannot be waited
on, and cannot be authoritative. What is left is: **a separate process that
replays resolved WAL records into a derived store, bounded by a boundary the
writer authorises.** Given (4), its position must be persisted with its data,
and bound to the history it came from.

## Structural setup

- **`readmodel/schema.sql`** — a `readmodel` schema holding market metadata,
  accounts, balances, supply, every order with its latest lifecycle state,
  complete trade history, and the projection cursor. Stage B's tables stay in
  `public`, untouched.
- **`apply.ts`** — folds a contiguous batch and writes it with a bounded number
  of statements. Recorded values are absolute, which makes each record
  self-describing but makes ORDER load-bearing: applying decision 7 after
  decision 9 would write an earlier absolute balance over a later one.
- **`cursor.ts`** — the singleton cursor and the history chain,
  `chain(n) = SHA256(chain(n-1) || frame(n))`, advanced with the cursor so a
  batch costs O(its own bytes) rather than O(all history).
- **`reader.ts`** — strictly read-only WAL consumption, enforcing sequence
  continuity at the record layer.
- **`boundary.ts`** — the writer's authorised boundary as one small file.
- **`Projector.ts` / `worker.ts`** — one batch per transaction; the loop,
  backoff and error classification.
- **`queries.ts`** — the read interface, every answer carrying its as-of
  sequence.
- **`rebuild.ts`** — drop and replay, scoped to `readmodel`, under an advisory
  lock.

## The transactional contract

One batch is one PostgreSQL transaction:

1. lock the singleton cursor `FOR UPDATE`
2. verify its sequence, offset and chain against what this batch starts from
3. apply the projection rows
4. advance the cursor to the last fully processed decision and its exact end
   offset, and update the chain
5. commit

Projection data and cursor advancement commit **together**. Separately, a crash
between them would duplicate or lose effects — which is why the cursor is in
PostgreSQL and not in process memory or a side file.

## What the boundary file guarantees, and why it need not be durable

The writer writes it **after** publishing, so the error is one-sided: a stale
file names a boundary already passed, and the projector consumes less than it
could, never more. A lost file means the projector idles. Nothing about being
behind is incorrect, so the file is written atomically but not fsynced.

What the projector must never do is infer the boundary from the log's length. A
frame being present means it was written, not that its fsync returned.
Consuming an unpublished frame would project a decision the exchange has not
acknowledged and might never acknowledge.

## What binds a projection to a history, and what that does not cover

Two mechanisms, with different scopes:

- **The genesis digest** identifies the log's *origin* — the market and initial
  counters it started from. It does **not** identify a log instance: two logs
  created for the same market with the same counters have byte-identical
  genesis frames and identical digests. This is a real limit, not an oversight.
- **The chain over consumed bytes** is what distinguishes histories that share
  an origin. A log that diverged at any consumed record fails verification.

Together they refuse a projection built from another log, a replaced log, or a
rewritten one. They do **not** defend against an adversary who can rewrite both
the log and the cursor row, and they do not establish that the writer derived
the records correctly — only that the bytes consumed are the bytes this log
holds, in that order.

## The history chain, exactly as implemented

    chain(0) = "0" x 64                     (64 ASCII zeros, not 32 zero bytes)
    chain(n) = SHA256( bytes(chain(n-1)) || payload(n) )   -> lowercase hex

where `bytes(...)` is the 32-byte value the hex string decodes to, and
`payload(n)` is the frame's **payload**, not the framed record: the 16-byte
header and 4-byte trailer are excluded. Genesis is frame 1 and advances the
chain like any other, so a cursor that has consumed only genesis still has a
non-initial chain value.

The initial value is the ASCII string of 64 zeros, and the first update hashes
the 32 zero bytes it decodes to, followed by the genesis payload. Verification
on startup recomputes the whole chain from offset 0 to the cursor's offset and
compares; that is the one full pass, and it happens once per start.

Externally replacing WAL files while the writer or projector is running is
explicitly unsupported. What is supported is detecting it afterwards: a
replaced history fails chain verification, and a boundary larger than the log
is refused even when the genesis digest matches.

## Eventual consistency, stated honestly

A read model may be behind or completely caught up. It is **not** "necessarily
behind by at least one batch", and nothing claims so. Since a caller cannot
tell which state it is in, every answer reports the decision sequence it
represents; several answers under one sequence come from a single
`REPEATABLE READ` read-only transaction, because independent `READ COMMITTED`
queries labelled with one sequence would be a claim the reads do not support.

Every balance or order read that a financial decision depends on stays on the
writer. Reserving funds reads balances; that read is the writer's own.

## Measured cost

An **independent projector process** costs the writer about **34%** of its
throughput on this two-vCPU container, with non-overlapping ranges, and roughly
doubles p99. Process separation did not remove that cost: the bottleneck is
shared CPU and one disk, not the event loop, so separation buys architectural
isolation — a projector crash or a PostgreSQL outage cannot touch trading —
without buying performance isolation.

About a third of the gap is the **announcement mechanism** rather than the
projector: running the writer with announcements enabled and no projector at
all costs 11%, also non-overlapping.

Concurrent read queries add no demonstrable further cost. The projector
sustains roughly 8,400 decisions/s and falls behind during a burst, clearing
the remainder in a few hundred milliseconds afterwards; in every run the final
cursor reached the writer's exact published boundary.

Part 10 of the benchmarks has the figures. Part 9 is its superseded
predecessor, which ran the projector in the same process as the exchange and
so measured event-loop contention instead; its raw data is preserved and it is
labelled accordingly.

## What Stage G does not do

No HTTP, no WebSocket, no network layer; no Kafka, Redis or broker; no second
matching engine; no WAL retirement or compaction. The projector does not
re-run matching, re-evaluate decisions, allocate identifiers, write to the WAL,
repair it, or take the writer's ownership lock.
