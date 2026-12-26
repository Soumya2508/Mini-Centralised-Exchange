# What the measurements support

Four claims the evidence in `docs/BENCHMARKS.md` Part 13 will stand behind,
each with the measurement that backs it and the limit of what it shows. Every
figure is reproducible with `npm run bench:final`,
`npm run bench:projection-final` and `npm run bench:http-final` on commit
`8165074`; raw results are in `bench/results/final-*.json`.

A note on how these are worded. Each states what was measured and on what,
because a throughput ratio without its workload, its concurrency and its
machine is not a result. Where an earlier draft overstated something, the
correction is noted — the claims below are the corrected ones.

---

## 1. Moving authoritative matching out of PostgreSQL

> Profiled a PostgreSQL-authoritative matching engine and found **97.2% of
> non-idle backend samples waiting on heavyweight locks** — 93% on a single
> serialization row — against **0.1%** on WAL synchronisation; replaced it
> with a single-writer in-memory engine, measuring **114×** throughput on an
> identical workload (246 → 28,100 accepted orders/s at 25 clients), or
> **48×** with crash durability retained.

**Backing.** Experiment 1. `pg_stat_activity` sampled every 4 ms during the
timed window: 28,575 samples, 27,450 non-idle. Throughput **peaks at one
client** (308/s) and falls to 191/s at 50 while p50 latency grows 56×, which
is the shape a global gate produces.

**Limits.** Those are samples of backend state, not a share of request
execution time, and must not be described as one. The gate exists for a
correctness reason — against an empty book, maker-row locking cannot stop two
transactions resting a crossed pair — so this is not a story about a badly
written baseline. The historical project measured 54.2% on a different
mechanism (head-of-book row contention); that figure did not recur and was not
expected to.

---

## 2. Group commit

> Built a write-ahead log whose per-decision fsync cost **89.7%** of
> non-durable throughput, then recovered **4.11×** of it with group commit —
> **24× fewer fsyncs for identical WAL bytes**, mean batch 23.8, p95 latency
> 12.43 ms → 4.04 ms — reaching **42.4%** of non-durable throughput while
> remaining crash-durable.

**Backing.** Experiment 2, 12,000 commands at 25 clients, 5 repeats, all three
configurations through one `CommandBus` differing only in its journal.

**Limits.** The recovered fraction (C−B)/(A−B) is **35.7%**, not the ~96% the
original project reported, and the difference is in the denominator: the
original drove the engine through HTTP, giving a non-durable ceiling of
3,380/s that was nearly all recoverable, while this measures the bus directly
at 28,100/s. **Why the remaining gap exists was not measured.** An earlier
draft asserted a "storage-imposed ceiling of ~8,400 accepted/s" from a flush
rate times a batch size; that was withdrawn because the same configuration
sustained 11,907/s with 483–517 flushes/s in the primary runs, contradicting
it. At one client group commit is slightly *slower* than per-decision fsync,
which is the correct shape when there is nothing to amortise. These are
process-crash figures: storage is mounted `nobarrier`, so no figure here
demonstrates power-loss durability.

---

## 3. CQRS projection batching

> Batched a PostgreSQL read-model projection **23.75×** (277 → 6,587
> decisions/s over an identical 6,086-decision history), cutting transactions
> 533×, top-level SQL statements 420× and row writes 4.1×, with both
> configurations agreeing on **every one of 12 aggregate measures and the
> cursor**.

**Backing.** Experiment 3. One history built by the real exchange and
committed once, then projected into two fresh isolated read models by the same
`Projector` and the same `applyBatch`, differing only in
`maxDecisionsPerBatch`.

**Limits.** This is **not** an isolation of SQL batching: setting the bound to
1 changes transaction frequency, statement count and row coalescing together,
and all three are reported rather than one being credited. The equivalence is
**aggregate**, not row-level — row counts, summed quantities, summed values,
balances and the cursor all agree, but no per-row checksum or content diff was
taken, so an earlier draft's "byte-identical" claimed more than was measured.
Alongside a live writer the read model does **not** keep up at full rate
(writer 6,959/s against projection 4,645/s); lag grows during a burst and is
worked off after — 2,441 decisions in 448 ms, reaching 6,086 of 6,086. What
lags is freshness, not correctness.

---

## 4. Measurement discipline

> Re-established the project's performance narrative under one controlled
> contract and **corrected six reporting defects in my own measurements**,
> including a recovered-throughput figure that disagreed with the original
> project's and was explained by finding the real denominator rather than
> tuned toward the expected number.

**Backing.** The defects, each found by the numbers disagreeing with something
rather than by inspection:

1. **Latency quoted from the wrong run.** Median throughput was printed beside
   the *last* run's latency. The non-durable row published a p95 of 1.08 ms
   from a 32,876/s run while its median run, at 28,100/s, had a p95 of 2.55 ms.
   The harness now selects the median-throughput run and quotes its latency.
2. **A ceiling that contradicted the data.** "Roughly 8,400 accepted/s" was
   arithmetic on one sweep's flush rate, below the 11,907/s measured in the
   same experiment. Withdrawn.
3. **Lock waits not separated by weight.** 97.5% combined heavyweight `Lock`
   waits with lightweight `LWLock` contention; the figure corresponding to the
   gate is **97.2%**.
4. **Aggregate equivalence described as byte-identical.** Corrected.
5. **`pg_stat_database` tuple counters read zero** for sub-second runs: they
   publish per backend on a delay, and `pg_stat_force_next_flush()` flushes
   only the calling backend, not the pooled clients the projector writes
   through. Replaced with `applyBatch`'s own counts.
6. **`pg_stat_statements` under `track=all` counted PostgreSQL's own
   referential-integrity trigger checks** — one
   `SELECT 1 FROM ONLY readmodel.orders WHERE order_id = $1` per referencing
   row — rather than the projector's SQL, making a batched run appear to issue
   thousands of statements. Switched to top-level tracking.

Two further errors were mine and were caught by the test suite rather than by
me: an invariant asserting that a WAL offset and a decision sequence are zero
together, which rejected every freshly opened exchange, and creating
`pg_stat_statements` in `template1`, which made every new database inherit its
views and broke a schema assertion.

**Limits.** This is a claim about method, not about performance. It is worth
making only alongside the numbers it governs.

---

## Environment, and what none of these figures show

Two shared vCPUs, one storage device for both the write-ahead log and
PostgreSQL, ext4 mounted `nobarrier` — so fsync issues no device cache flush.
Absolute rates are not predictive of other hardware; the ratios between rows
measured in the same session are what these experiments establish.

No figure in this repository demonstrates power-loss durability. The crash
tests demonstrate process death, which is a different guarantee.

Engine figures and HTTP figures are never combined. The application benchmark
(1,378 HTTP req/s at 25 clients, 100% match rate, zero failures over 36,000
requests, with the independent projector running) measures the deployed
application; the 8.6× gap to the engine covers JSON, decimal conversion,
Express, the Node HTTP stack, an in-process client and a projector sharing two
cores, none of which was measured separately.
