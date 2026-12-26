# Component benchmarks

Two full runs are recorded below (A and B). Run with `npm run bench`, or `npm run bench -- orderbook` for one suite. Raw
results land in `bench/results/<commit>-<timestamp>.json` and are never edited;
every figure below is derived from a file in that directory.

## What these are not

**These are not exchange throughput figures.** They measure individual
components in isolation, in one process, with no I/O, no durability, no
network, no concurrency and no Engine. Nothing here can be compared with the
`181 ord/s` and `3,000+ ord/s` figures from the previous implementation: those
were end-to-end measurements of a different system, and they are retained in
the repository's history as historical evidence only.

A component benchmark answers one question — does this operation cost what the
design says it costs — and no other.

## Environment

| | |
|---|---|
| CPU | Intel Xeon @ 2.10 GHz, 2 vCPU |
| Memory | 7.8 GiB |
| OS | Linux 6.18.44 |
| Node | v22.23.5 |
| V8 | 12.4.254.21-node.57 |
| Commit | `f023f08` (run B) and `26409b0` (run A) |

This is a **shared virtualised container**, not dedicated hardware. Absolute
nanosecond figures will not reproduce elsewhere and should not be quoted as
properties of the code. What survives the environment is the *shape* of each
curve and the *ratio* between two measurements taken in the same run — and
those are what the conclusions below rest on.

## Method

Two modes, because the operations span five orders of magnitude.

- **throughput** — the operation is faster than the clock can resolve, so a run
  of many iterations is timed as a unit and the per-operation cost derived.
  15 runs. Reported percentiles are over **run means**, so they describe how
  stable the measurement is, not how a single operation's tail behaves.
- **latency** — the operation is slow enough to time individually, so every
  sample is recorded and p50/p95/p99 are real order statistics over
  **individual operations**.

Which basis applies is recorded in every result as `percentileBasis`, so the
distinction survives into the raw data rather than living only in this prose.

Other conventions: a deterministic seeded PRNG, so every run uses identical
data; warm-up iterations discarded before timing; per-sample state built in
`setup`, which is not timed; results assigned to an exported `sink` so V8
cannot eliminate them; the headline figure is the **median**, not the mean,
because a few preempted samples on a shared vCPU drag a mean somewhere nothing
actually ran; measurements with a relative standard deviation above 25% are
flagged `!noisy` in the console output and should be read as order-of-magnitude
only.

Where a benchmark changes the state it measures — committing insertions grows
the level count — the sample count is bounded and the drift is recorded in the
result's `config`.

---

## 1. The quadratic validation defect

Independent review 09 identified `resolved.find(...)` inside a loop over
projected records: O(K²) for a K-order batch. The corrected implementation
indexes by order id.

Measured against a **frozen copy of the pre-fix implementation** (`c59692c`,
vendored at `bench/baseline/OrderBook.c59692c.ts` with its exports renamed so
both run in one process), with identical operations, identical projected
records and an identical protocol:

Two independent runs are reported, because the difference between them is
itself informative. Run A was taken on a working tree with uncommitted
changes; run B on the clean tree at `f023f08`.

| K | corrected (A / B) | baseline (A / B) | speedup (A / B) |
|---:|---:|---:|---:|
| 1 | 1.6 / 1.5 us | 1.1 / 1.3 us | 0.71x / 0.92x |
| 10 | 7.6 / 7.4 us | 5.7 / 5.8 us | 0.76x / 0.79x |
| 100 | 49.4 / 55.4 us | 37.5 / 55.0 us | 0.76x / 0.99x |
| 500 | 260 / 231 us | 336 / 350 us | 1.29x / 1.52x |
| 1,000 | 435 / 461 us | 809 / 979 us | 1.86x / 2.13x |
| 2,000 | 1.12 / 0.89 ms | 3.36 / 2.95 ms | 2.99x / 3.33x |
| 4,000 | 2.04 / 2.42 ms | 11.25 / 9.44 ms | **5.51x / 3.89x** |

Log-log slope, by range (1.0 = linear, 2.0 = quadratic):

| range | corrected (A / B) | baseline (A / B) |
|---|---:|---:|
| K = 10 to 100 | 0.81 / 0.88 | 0.82 / 0.98 |
| K = 1,000 to 4,000 | 1.12 / 1.20 | **1.90 / 1.63** |

**What the two runs disagree about, and what they do not.** The headline
speedup at K=4,000 moved from 5.51x to 3.89x, and the baseline's top-octave
slope from 1.90 to 1.63. So the *magnitude* is not reproducible to better than
about 40% on this hardware, and any single figure quoted from one run would be
misleading. What both runs agree on, unambiguously: the baseline's slope is
materially above 1 while the correction's sits at 1.1 to 1.2; the crossover is
near K=500; and below K=100 the baseline is as fast or faster. Those are the
claims this section supports. The 5.5x is not one of them.

This is what an O(K²) term sitting above linear work looks like. At small K the
linear work dominates and the two are indistinguishable. At large K the
quadratic term takes over and the baseline's slope approaches 2 while the
corrected implementation stays at 1. Per order at K=4,000: 511 ns corrected,
2,813 ns baseline.

**The honest qualification.** Below roughly K=100 the baseline is about 30%
*faster* — building a Map costs more than scanning a short array. The crossover
is near K=500. A typical transaction affects one to a few dozen orders, which
is squarely in the range where the fix costs a little rather than saving
anything.

So this correction is not a throughput win for ordinary traffic. It removes a
**cliff**: a single large sweep, which an adversary can provoke by resting many
small orders at one price, previously cost quadratic validation work on the
critical path. Paying 30% on common batches to remove a super-linear worst case
is the right trade for an exchange, and it is the reason the fix is worth
having — not the 5.5x headline.

---

## 2. Settlement arithmetic

| operation | median | min |
|---|---:|---:|
| `settle(price, quantity)` | 116 ns | 96 ns |
| `priceImprovement(limit, exec, quantity)` | 260 ns | 250 ns |
| `settle`, operands near 1e22 notional | 440 ns | 342 ns |

`settle` is a BigInt multiply, divide and modulo plus alignment validation.
`priceImprovement` is two settlements and a subtraction, and costs roughly
twice `settle`, as expected.

Large operands cost about 3.8x small ones, so BigInt is leaving its single-limb
fast path at realistic magnitudes. Worth knowing before anyone proposes
settlement arithmetic as a bottleneck: at ~100 ns it is not one, but it is also
not free, and it is not constant in operand size.

## 3. Accounts

| operation | median (A / B) |
|---|---:|
| `balanceOf`, 100 accounts | 162 / 143 ns |
| `balanceOf`, 10,000 accounts | 211 / 130 ns |
| `balanceOf`, 100,000 accounts | 538 / 429 ns |

(Run B puts 10,000 *below* 100, which is noise: those two points are within
each other's spread and the suite should not be read as resolving them. The
100,000 point is 3x the others in both runs, which is outside the noise.)

**This contradicted its own hypothesis.** `balanceOf` is a `Map.get`, which
should not care how large the Map is. The benchmark's own note predicted a flat
line and the measurement refused to be flat — 3.3x across the range.

A control experiment settles it. Holding the Map fixed at 100,000 accounts and
varying only the **working set**:

| accounts in Map | hot subset touched | median (A / B) |
|---:|---:|---:|
| 100,000 | 100 | 111 / 108 ns |
| 100,000 | 1,000 | 133 / 144 ns |
| 100,000 | 100,000 | 416 / 443 ns |

The Map's size is irrelevant; the number of distinct keys touched is
everything. That **rules out Map size** as the cause and establishes the lookup
is O(1) as designed. It is **consistent with** a memory-hierarchy explanation
but does not isolate one: no hardware counters were read, and allocation and
pointer-chasing effects were not separated from locality. Calling it "the
memory hierarchy" outright, as an earlier revision did, claimed more than the
experiment supports. This is also mild good news: a live order book
touches a hot subset of accounts, which is the fast end of that table.

Staging and commit, at 100,000 accounts:

| affected accounts | `stageTrade` | `commit` |
|---:|---:|---:|
| 1 | 1.98 us | 375 ns |
| 10 | 7.10 us | — |
| 100 | 101 us | 15.7 us |
| 1,000 | 1.27 ms | 625 us |

Both are linear in the affected count, which is the design intent: cost is
proportional to the work done, not to the size of the account set. Staging
costs roughly 5x commit, because staging validates and allocates while commit
writes already-validated values.

## 4. OrderStore

Creation staging is flat in accumulated history — 3.01 us at 1,000 stored,
2.37 us at 100,000, 2.39 us at 1,000,000 — confirming that nothing scans the
historical order set on the transaction path.

Batch staging is linear: 1.99 us at 1 creation, 14.9 us at 10, 210 us at 100,
868 us at 1,000. Updates behave the same (4.09 us / 16.9 us / 155 us / 1.29 ms).

## 5. OrderBook

**Insertion staging is flat in the level count**, 1.7 to 2.4 us from P=10 to
P=10,000, for both existing and new levels — because staging only validates.
The structural cost is paid at commit, and that is where it shows up:

| commit | P=100 (A / B) | P=10,000 (A / B) | growth |
|---|---:|---:|---:|
| insert into an **existing** level | 292 / 343 ns | 352 / 496 ns | 1.2x / 1.45x |
| insert creating a **new** level | 614 / 809 ns | 2.62 / 1.93 us | 4.3x / 2.4x |

The existing-level path is *near*-flat rather than flat: it grew 1.2x in run A
and 1.45x in run B across a hundredfold increase in P, which is residual cache
behaviour over a larger structure, not a search. The new-level path grew 2.4x
to 4.3x over the same range, because the price must be spliced into a sorted
array. The gap between the two paths is the point, and it is consistent across
both runs. This is the cost the corrected complexity documentation now states;
it had previously been described as O(1).

Cancellation shows the same split: 2.17 us to stage a removal whose level
survives, 2.01 us to commit one that empties its level and splices the price
out.

**Level depth does not matter.** With 1, 10 and 100 orders already resting on
the target level: 1.25 us, 1.53 us, 1.80 us. Appending to a FIFO tail does not
walk the queue, as the linked-list design requires.

**Lazy traversal is proportional to what it consumes**, not to what exists.
Walking a book of 50,000 resting orders:

| orders taken | median (A / B) |
|---:|---:|
| 1 | 191 / 293 ns |
| 10 | 717 / 801 ns |
| 100 | 6.33 / 5.98 us |

against `snapshot("buy")` over 10,000 levels at **2.70 ms / 3.11 ms** — roughly
400x to 500x the cost of walking 100 orders. This is the measurement that justifies `walk`
existing at all, and the reason the planner must use it rather than
`snapshot`.

---

## Reading these honestly

1. No figure here is an exchange throughput number, and none can become one by
   arithmetic. Throughput requires the Engine, durability and I/O, none of
   which exist yet.
2. Absolute figures belong to this container, and not very firmly: two runs of
   the same suite on the same box disagreed by up to 40% on the headline
   speedup. Both runs are reported above rather than the prettier one. Ratios
   within a run travel further than nanoseconds, and a direction that holds
   across both runs travels furthest.
3. Several measurements are flagged noisy (relative standard deviation above
   25%) on 2 shared vCPUs. They are reported rather than re-run until they
   looked tidy, and they should be read as order-of-magnitude.
4. The one confirmed algorithmic correction is the validation fix in §1, and
   even that is a worst-case guarantee rather than a gain on typical traffic.
5. `balanceOf` is the standing reminder that a benchmark can refute the note
   written above it. It did, and the control experiment is in the suite so the
   next person does not have to re-derive the answer.

---

# Part 2 — the integrated engine baseline

Added at review 10. Everything above measures one component in isolation; this
measures whole commands through `ExchangeEngine`'s public API, validation
included. Run C, commit `4e699ab`, same container as runs A and B.

## Methodology corrections made first

Four changes to how measurements are recorded, before any new figures were
taken:

1. **Individual samples are preserved.** Every result now carries `samplesNs`,
   each timing in measurement order, alongside the summary. A median is a
   claim; these are the evidence for it, and they let anyone re-derive or
   dispute the summary. Run C's file is 1.51 MiB and holds 104,015 samples.
2. **Setup-inclusive metrics say so.** `totalDurationMs` became
   `totalDurationIncludingSetupMs`, and likewise for CPU and heap. For a
   benchmark with expensive setup those numbers are dominated by setup and say
   nothing about the operation. The samples themselves never include setup.
3. **Measured throughput is distinguished from a reciprocal estimate.** The old
   `opsPerSecond` was `1 / median latency` — what throughput would be if
   operations were the only thing happening. It is now named
   `reciprocalOfMedianLatencyPerSecond`, and a genuine
   `measuredThroughputPerSecond` (commands ÷ wall time) appears only where one
   was actually measured, which is the engine suite.
4. **Two earlier claims qualified.**
   - The `balanceOf` working-set experiment **rules out Map size** as the cause
     and is **consistent with** a memory-hierarchy explanation. It does not
     conclusively isolate cache behaviour: no hardware counters were read, and
     allocation and pointer-chasing effects were not separated from locality.
     The earlier text overstated this.
   - The OrderBook pre-fix comparison changes **more than the validation loop**.
     The frozen baseline also performs different token and record validation,
     because it accepts a wrapper while the corrected version resolves records
     from the token. So §1's figures measure "the corrected implementation
     versus the pre-fix one", not "a Map versus a `find`" in isolation. The
     slope evidence still holds — token validation is O(1) either way and
     cannot produce a slope of 1.9 — but the constant factor is not attributable
     to the Map alone.

## What this baseline is not

In-process, single-threaded, **non-durable**. No write-ahead log, no database,
no network, no client, no concurrency. Nothing here is client-facing
throughput, and none of it is comparable with the previous implementation's
181 ord/s or 3,000+ ord/s — those measured a durable system doing work this one
does not yet do. The fresh PostgreSQL baseline and the durable WAL comparison
come later.

Workload generation, engine construction, book pre-population and invariant
checking all sit **outside** the timed section: commands are built into an
array first, warm-up runs on a throwaway engine, the timer wraps only the
dispatch loop, and `checkInvariants()` runs after it stops.

## Results

| scenario | p50 | p99 | cmd/s | trades/s |
|---|---:|---:|---:|---:|
| non-crossing placement, 0 resting | 15.94 us | 71.64 us | 27,775 | 0 |
| non-crossing placement, 1,000 resting | 9.79 us | 44.00 us | 73,354 | 0 |
| non-crossing placement, 10,000 resting | 8.17 us | 35.39 us | 81,120 | 0 |
| non-crossing placement, 50,000 resting | 7.96 us | 32.74 us | 79,153 | 0 |
| single-maker execution | 15.83 us | 74.81 us | 36,411 | 18,206 |
| sweep consuming 5 makers | 7.26 us | 69.97 us | 37,958 | 31,632 |
| sweep consuming 25 makers | 7.30 us | 90.91 us | 67,769 | 65,162 |
| sweep consuming 100 makers | 8.66 us | 214.36 us | 59,462 | 58,873 |
| cancellation | 12.72 us | 132.74 us | 52,770 | 0 |
| mixed workload, 1,000 resting | 10.37 us | 67.10 us | 56,809 | 35,094 |
| mixed workload, 20,000 resting | 11.40 us | 163.66 us | 35,499 | 27,876 |
| placement, 10,000 historical orders | 7.90 us | 44.20 us | 72,934 | 0 |
| placement, 100,000 historical orders | 13.12 us | 50.95 us | 53,649 | 0 |
| administrative credit | 5.83 us | 33.55 us | 90,625 | 0 |
| rejected placement | 1.85 us | 3.45 us | 448,947 | 0 |

Accepted and rejected rates are recorded separately in the raw file. Only the
two mixed workloads and the rejection scenario have a non-zero rejected rate
(7,257/s, 4,499/s and 448,947/s respectively); every other scenario is
constructed so that every command is accepted.

For the sweep rows, `cmd/s` counts the resting placements too — one sweep per
*makers + 1* commands — so `trades/s` is the figure of interest there.

## What the numbers say

**Placement cost is flat in resting ORDER count — at a fixed number of distinct
price levels.** 9.79, 8.17 and 7.96 us across 1,000, 10,000 and 50,000 resting
orders, all within a 20-tick band either side of the mid, so the level count
was roughly constant throughout. A fiftyfold increase in orders costs nothing,
which is what a FIFO queue per level predicts.

This says **nothing** about scaling in the number of distinct prices, and the
component suite shows that is not flat: new-level insertion grew 2.4x to 4.3x
from P=100 to P=10,000 because the price must be spliced into a sorted array.
An earlier revision wrote "flat in resting-book size", which readers could
reasonably take to cover both. It does not.

**Sweep depth is close to free per trade.** Consuming 25 makers in one command
yields 65,162 trades/s against 31,632 at 5 makers: deeper sweeps amortise the
fixed per-command cost over more fills. At 100 makers the p99 reaches 214 us,
an order of magnitude above the median — one command doing a hundred fills is
genuinely a long command, and a latency-sensitive caller would feel it.

**Refusal is about 5x cheaper than acceptance** — 1.85 us against roughly 8 to
10 us. A rejected command does validation and planning but no staging and no
commit, so this is the expected shape and confirms rejections are not
accidentally doing work.

**Historical orders cost something, but not much.** 7.90 us at 10,000 stored
versus 13.12 us at 100,000, with a book of comparable size in both. The
transaction path does not scan history, so this is the same working-set effect
§3 found in `balanceOf`, now visible end to end.

## The anomaly, unexplained

The 0-resting row is 15.94 us against roughly 8 us for every pre-populated
variant — twice the cost for *less* work.

It is not simple warm-up. Discarding the first 10% of samples moves the median
only from 15.94 to 15.67 us, so the cost is not concentrated at the start.
Quartile medians across that run are 17.14, 16.21, 14.96, 14.57 us: a gentle
decline across the whole run rather than a cold start, and it never reaches the
pre-populated figure.

The plausible explanation is that in this scenario the engine's internal maps
grow from empty **during** the timed section, whereas in every other scenario
that growth happened during setup. The declining quartiles fit a structure
rehashing progressively less often. **That is a hypothesis, not a finding** —
no allocation profiling was done and the suite does not isolate it. It is
recorded rather than smoothed away because the row is a real measurement and
the next person deserves to know it is not understood.

Within-run variation is substantial on this hardware generally: the
cancellation scenario's quartile medians run 9.18, 13.32, 14.27, 9.95 us
without any change in what it is doing. Treat single figures here as carrying
roughly the same ±40% that runs A and B showed, and the shapes and ratios as
the durable part.


---

# Part 3 — categorised engine measurements (review 11)

Run D, commit `ccbd30d`. The earlier engine figures (run C) are superseded for
latency; their throughput numbers stand.

## Why the earlier latencies were wrong

Run C reported one distribution per scenario. For `sweep consuming 100
makers`, that scenario issues 100 maker placements for every sweeping taker, so
**one timed command in 101** was the operation the scenario is named after. The
reported p50 of 8.66 us described the maker placements.

Every command is now classified by what it actually did:

| category | definition |
|---|---|
| non-crossing placement | accepted place, no trades |
| single-maker execution | accepted place, exactly one trade |
| multi-maker execution | accepted place, two or more trades |
| cancellation | accepted cancel |
| administrative credit | accepted credit |
| business rejection | expected refusal |

An internal failure or poisoned outcome is **not** a category. It throws and
voids the run — a benchmark that silently measured a broken engine would be
worse than none. Setup commands are verified to succeed, and the resting-order
count, distinct level count, historical order count and funding are asserted
before the timer starts; the assertions are recorded in the result.

## Sweep latency, isolated

| makers consumed | sweep p50 | sweep p99 | maker placement p50 | marginal |
|---:|---:|---:|---:|---:|
| 5 | 29.74 us | 96.44 us | 10.43 us | — |
| 25 | 61.49 us | 188.74 us | 7.93 us | 1.59 us/maker |
| 100 | 322.68 us | 3.82 ms | 9.19 us | 3.48 us/maker |

The sweeping command costs roughly 1.6 to 3.5 us per maker consumed, on top of
a fixed per-command cost of around 8 to 10 us. Run C's pooled figure for the
100-maker scenario was 8.66 us; the sweep itself is **322.68 us** — an
understatement of about thirty-seven times.

The p99 at 100 makers is 3.82 ms, over ten times its own median. A command
doing a hundred fills is a genuinely long command, and the tail is where a
latency-sensitive caller would feel it.

## All categories, pooled across three runs

| scenario | category | n | p50 | p99 |
|---|---|---:|---:|---:|
| mixed, 1,000 resting | business rejection | 1,533 | 2.36 us | 9.15 us |
| | cancellation | 360 | 15.74 us | 68.18 us |
| | non-crossing placement | 5,535 | 11.92 us | 66.11 us |
| | single-maker execution | 2,460 | 18.85 us | 103.38 us |
| | multi-maker execution | 2,112 | 26.52 us | 100.78 us |
| administrative credit | credit | 12,000 | 5.98 us | 32.04 us |
| rejected placement | business rejection | 12,000 | 1.83 us | 3.50 us |
| cancellation | cancellation | 6,000 | 8.85 us | 46.04 us |

The mixed workload is the one worth reading: it is the only scenario where
every category occurs together, and the ordering is sensible — a refusal (2.4
us) costs far less than a placement (11.9 us), which costs less than a
single-maker fill (18.9 us), which costs less than a sweep (26.5 us).

## Run-to-run spread

Three runs of each scenario, each preserved individually:

| scenario | cmd/s per run | spread |
|---|---|---:|
| non-crossing placement, 1,000 resting | 39,206 / 87,313 / 79,494 | 61% |
| non-crossing placement, 10,000 resting | 67,690 / 54,289 / 62,388 | 21% |
| non-crossing placement, 50,000 resting | 54,960 / 76,985 / 60,524 | 36% |
| single-maker execution | 36,297 / 59,260 / 57,613 | 40% |
| sweep consuming 25 makers | 68,864 / 62,715 / 62,950 | 10% |
| cancellation | 66,038 / 88,261 / 102,373 | 41% |
| mixed workload, 20,000 resting | 49,291 / 65,059 / 61,407 | 26% |
| placement, 10,000 historical | 51,721 / 76,443 / 48,160 | 55% |
| administrative credit | 88,823 / 121,779 / 90,064 | 37% |
| rejected placement | 251,486 / 241,260 / 466,517 | **90%** |

This is the most important table here. Throughput on this container varies by
10 to 90% between identical runs of identical work. Any single throughput
figure quoted from this suite is worth roughly as much as its spread allows —
which for the rejection scenario is almost nothing. **Latency medians are far
more stable than throughput**, because a median over thousands of samples
absorbs scheduling noise that a wall-clock total does not. Read the p50s;
treat cmd/s as an order of magnitude.

Raw: `bench/results/ccbd30d-*.json`, 11.13 MiB, 279,600 preserved samples
across the engine scenarios plus the component suite's own.

## The empty-book observation

Run C found non-crossing placement with an empty book costing roughly twice the
pre-populated variants, not explained by warm-up. Per review 11 it has **not**
been investigated further and the scenario is no longer run — the pre-populated
variants are the meaningful comparison. The observation is preserved in Part 2
above as an unresolved measurement, not as a finding.

---

# Part 4 — PostgreSQL baseline (Stage B)

Run E, commit `c850c71`. PostgreSQL 16.15, `fsync=on` throughout,
`wal_level=replica`, `full_page_writes=on`, `wal_sync_method=fdatasync`,
`shared_buffers=128MB`, data directory on the container filesystem. Same
2 vCPU Xeon as every earlier run. 28 scenarios, 2 runs each, 33,280 preserved
samples, raw at `bench/results/pg-c850c71-*.json`.

## A measurement bug the benchmark found

The first run reported round trips per command rising from 7.4 at one
connection to **80.7 at sixteen** — for work that is identical per command.
The counter was instance-level: each command snapshotted it before and
subtracted after, so with concurrent commands interleaving every one absorbed
the others' queries. The sequential figures were right and the concurrent ones
were noise. Fixed to a per-command counter; it now reads a flat **7.4 at every
concurrency level**, which is what it should always have said.

This is the hazard the review named — claiming a round-trip count the driver
does not demonstrate. The claim was wrong, the benchmark caught it, and the
corrected figure is reported.

## What durability costs — sequential

| scenario | sync=on | sync=off | ratio | txn p50 on / off |
|---|---:|---:|---:|---:|
| non-crossing placement, 1,000 resting | 397 cmd/s | 639 | 1.61x | 2.57 / 1.57 ms |
| non-crossing placement, 10,000 resting | 479 | 516 | 1.08x | 1.96 / 1.83 ms |
| single-maker execution | 388 | 466 | 1.20x | 2.39 / 2.15 ms |
| sweep consuming 25 makers | 437 | 529 | 1.21x | 2.19 / 1.90 ms |
| cancellation | 497 | 618 | 1.24x | 1.96 / 1.63 ms |
| administrative credit | 738 | 1,153 | 1.56x | 1.27 / 0.93 ms |
| business rejection | 2,538 | 2,481 | **0.98x** | — |
| mixed workload, 1,000 resting | 439 | 495 | 1.13x | 2.44 / 2.08 ms |
| placement, 20,000 historical orders | 460 | 517 | 1.13x | 2.30 / 1.81 ms |

Waiting for the WAL flush costs 8% to 61%, clustering around 15–25% on trading
commands. The rejection row is the control: a refused command rolls back and
commits nothing, so durability costs it nothing (0.98x is noise), and that it
came out at ~1.0 is evidence the two configurations differ in the way claimed
and not in some other way.

**`synchronous_commit = off` is not an in-memory engine.** WAL is still
written and persistent state is still managed; the flush is simply not waited
for. Recent acknowledged commits can be lost after a crash. And
`synchronous_commit = on` is not "one physical fsync per transaction" — but see
below for why that matters less here than it normally would.

## What the global gate costs — concurrency

Mixed workload, 1,000 resting orders, identical seed:

| connections | sync=on cmd/s | sync=off cmd/s | trips/accepted | gate wait p50 | gate p99 | txn p50 |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 433 | 471 | 7.4 | 0.17 ms | 0.52 ms | 2.40 ms |
| 2 | 400 | 456 | 7.4 | 2.72 ms | 6.45 ms | 5.85 ms |
| 4 | 437 | 408 | 7.4 | 6.63 ms | 19.73 ms | 9.42 ms |
| 8 | 393 | 416 | 7.4 | 16.38 ms | 50.61 ms | 19.62 ms |
| 16 | 355 | 433 | 7.3 | 38.35 ms | 137.44 ms | 42.48 ms |

**Concurrency buys nothing, and this was predicted.** Throughput is flat to
mildly declining from 1 to 16 connections — 433 down to 355 at `sync=on` —
while latency grows almost exactly linearly with connection count: the gate
measurement roughly doubles per doubling of clients (0.17, 2.72, 6.63, 16.38,
38.35 ms).

Two qualifications on reading that, both material:

- **"Gate wait" is the gate STATEMENT's round trip, not pure server lock
  waiting.** It is timed on the client around `SELECT … FOR UPDATE`, so it
  includes the request, the server's execution and the response alongside any
  time blocked on the lock. At one connection it reads 0.17 ms with nothing to
  wait for, which is the floor: that 0.17 ms is overhead, not contention.
- **38 ms of 42 ms is not "90% of each command queues".** Those are two
  medians over different distributions, and the ratio of medians is not the
  median of ratios. What the numbers support is that at sixteen connections
  the gate statement dominates the transaction, not a precise per-command
  percentage.

With those stated: at sixteen connections the gate statement accounts for most
of a transaction that does roughly 2 ms of work at one connection.

That is textbook serialisation, and it is the cost the design proposal named in
advance: keeping gapless identifiers means every transaction takes a
row-exclusive lock on one row, so the concurrent configuration is concurrent
only in its validate phase. The proposal said this should be predicted rather
than discovered and explained away. It was predicted; here it is measured.

**The gate limits group-commit opportunities among exchange writers.**
PostgreSQL amortises WAL flushes across transactions committing at the same
moment; with the gate held, two exchange transactions do not commit
concurrently, so exchange writers cannot amortise against each other. That is
a limit on the opportunity, **not** a demonstration that each transaction
causes its own physical flush — other activity on the server can still share
flush work, and nothing here measures flush counts. So the usual expectation
that `synchronous_commit = on` gets cheaper per transaction as concurrency
rises should not be assumed for this architecture; it is not shown either way.
The on/off gap at 16 connections (433 vs 355) does not resolve cleanly in two
runs and is not claimed as a finding.

## Latency by operation category, sequential, `sync=on`

| category | p50 | p99 |
|---|---:|---:|
| business rejection | 339 us | 1.26 ms |
| administrative credit | 1.13 ms | 2.76 ms |
| cancellation | 1.60 ms | 3.16 ms |
| non-crossing placement | 1.88 ms | 4.50 ms |
| single-maker execution | 2.56 ms | 5.44 ms |
| multi-maker execution (25 makers) | 4.21 ms | 8.59 ms |

The ordering is sensible and matches Stage A's shape: refusal cheapest, then
credit, cancellation, resting placement, one fill, a sweep. A refusal is about
**7x** cheaper than a resting placement, because it stops before the write
phase entirely.

## Against Stage A — what can and cannot be compared

| | Stage A in-memory | PostgreSQL `sync=off` | PostgreSQL `sync=on` |
|---|---:|---:|---:|
| non-crossing placement p50 | 8.17 us | ~1.8 ms | ~1.9 ms |
| mixed workload | ~56,000 cmd/s | 495 cmd/s | 439 cmd/s |
| durability | none | WAL written, flush not awaited | WAL flushed before ack |

Roughly **230x** on latency and **110x** on throughput. These are **not
controlled same-session comparisons**: the two were measured by different
harnesses, in different processes, at different times, and they draw their
boundaries in different places — Stage A times one synchronous call, while
PostgreSQL times a transaction spanning a socket, a server and a WAL write.
Read them as order-of-magnitude context, not as a controlled experiment. Three
cautions:

1. **These are not equivalent architectures.** Stage A loses everything on
   process exit. Even `sync=off` PostgreSQL survives a process exit, and
   `sync=on` survives a crash. The comparison measures what a
   database-authoritative design costs, not what durability costs; the
   `sync=on` versus `sync=off` column is the durability question, and it is a
   15–25% effect, not a 100x one.
2. **Each command makes 7.4 driver query calls.** That is a count of calls,
   measured from the driver — it does **not** separate communication overhead
   from server-side execution, and neither does anything else here. The
   implication that round trips rather than PostgreSQL dominate the 2 ms is a
   hypothesis consistent with the count, not a measurement: isolating the two
   would need server-side timing this suite does not collect. A design that
   pushed matching into PL/pgSQL would reduce the call count at the cost of a
   third implementation of the matching rules to verify — a trade the design
   proposal declined deliberately.

The historical implementation's 181 ord/s figure is **not** compared with any
of this.

## Limitations

- Two runs per scenario. Throughput on this container varied 10–90% between
  identical runs in the Stage A suites, and nothing here suggests it is
  steadier; treat single figures as order-of-magnitude.
- Figures are specific to this schema, this gate design, this hardware and
  this PostgreSQL configuration. They **do not generalize to all PostgreSQL
  architectures** — a design without a global gate would behave completely
  differently under concurrency.
- The data directory is on the container filesystem, not a dedicated or
  characterised disk. Absolute flush costs reflect that.
- Round trips are counted per accepted command. A rejected command is cheaper
  and is excluded from that average; its latency appears in its own bucket.

# Part 5 — single-writer command bus (Stage C)

Measures the difference between calling the Stage A engine directly and reaching
it through the command bus. The matching algorithm is identical in both, so the
difference is validation, canonical identity, queueing, promise settlement and
consumer scheduling.

Run with `npm run bench:queue` (`REPEATS=n` to change the repeat count).

## Three methodological corrections

Each of these invalidated a figure the benchmark had already printed. They are
recorded because the corrected numbers below only mean something alongside what
they replaced.

**Backpressure was reported for refusals that never happened.** Each submitter
holds exactly one outstanding submission, so the queue can never exceed the
submitter count: 64 submitters against a queue of 64 refuse nothing, however
small the capacity looks in the configuration. Depth comes from pipelining, not
from submitter count. Backpressure is now measured only by bursts fired without
awaiting.

**Single runs could not support the conclusions drawn from them.** Part 1 had
already measured a 10–90% run-to-run spread on this container, and the
one-submitter overhead duly came out as 20% in one run and 1% in the next. Every
configuration is now repeated and reported as a median with its observed range,
and **a difference smaller than the overlap between two ranges is reported as
unmeasurable, not as a result.**

**The submission overhead cannot be read from the direct-vs-bus medians**,
because those ranges overlap too. It is taken from paired interleaving instead.

## Results

| benchmark | submitters | executions/s median (min–max) | attempted/s | engine service p50 | queue wait p50 | high-water |
|---|---|---|---|---|---|---|
| `direct-stage-a` | 0 | 89,165 (63,773–94,137) | 89,165 | 6.90 us | - | 0 |
| `bus-noncrossing-1-submitters` | 1 | 62,471 (58,985–65,768) | 62,471 | 7.51 us | 1.07 us | 1 |
| `bus-noncrossing-2-submitters` | 2 | 66,214 (52,219–70,179) | 66,214 | 7.44 us | 7.53 us | 2 |
| `bus-noncrossing-4-submitters` | 4 | 65,247 (63,526–74,598) | 65,247 | 7.51 us | 17.14 us | 4 |
| `bus-noncrossing-8-submitters` | 8 | 64,884 (59,186–73,385) | 64,884 | 7.84 us | 38.35 us | 8 |
| `bus-noncrossing-16-submitters` | 16 | 70,605 (66,378–73,051) | 70,605 | 7.21 us | 76.51 us | 16 |
| `bus-noncrossing-32-submitters` | 32 | 58,795 (55,160–67,180) | 58,795 | 8.08 us | 190.09 us | 32 |
| `bus-noncrossing-64-submitters` | 64 | 64,565 (61,185–69,872) | 64,565 | 7.76 us | 551.30 us | 64 |
| `bus-noncrossing-8-submitters-unobserved` | 8 | 70,215 (54,613–75,154) | 70,215 | - | - | 8 |
| `bus-noncrossing-8-submitters-keyed` | 8 | 52,639 (45,706–62,647) | 52,639 | 7.72 us | 41.59 us | 8 |
| `bus-duplicates-8-submitters` | 8 | 1,845 (1,706–1,865) | 576,697 | 7.27 us | 16.18 us | 8 |
| `bus-mixed-8-submitters` | 8 | 69,081 (56,298–79,670) | 69,081 | 7.76 us | 35.34 us | 8 |
| `burst-20000-into-capacity-64` | 20000 | 1,004 (948–1,343) | 313,730 | 11.51 us | 56.4 ms | 64 |
| `burst-20000-into-capacity-1024` | 20000 | 14,745 (12,440–19,742) | 287,994 | 10.29 us | 57.8 ms | 1,024 |
| `burst-20000-into-capacity-8192` | 20000 | 44,901 (43,782–48,245) | 109,622 | 7.90 us | 107.7 ms | 8,192 |
| `burst-20000-into-capacity-32768` | 20000 | 49,129 (44,982–52,394) | 49,129 | 8.64 us | 207.4 ms | 20,000 |
| `bus-yield-every-1` | 8 | 60,390 (55,178–64,090) | 60,390 | 7.88 us | 78.30 us | 8 |
| `bus-yield-every-8` | 8 | 66,371 (57,771–73,327) | 66,371 | 7.68 us | 38.43 us | 8 |
| `bus-yield-every-32` | 8 | 62,796 (60,254–70,224) | 62,796 | 7.93 us | 39.07 us | 8 |
| `bus-yield-every-256` | 8 | 61,504 (47,643–68,491) | 61,504 | 7.96 us | 39.10 us | 8 |

- **1 submitter**: direct 241.5 ms, bus 338.1 ms, difference 104.0 ms (43.1%, **5.20 µs/command**), bus slower in **20 of 20** pairs
- **8 submitters**: direct 254.2 ms, bus 314.2 ms, difference 37.1 ms (14.6%, **1.85 µs/command**), bus slower in **18 of 20** pairs

In the `burst-*` rows the submitters column shows the offered count, not a
number of senders: a burst fires every submission without awaiting, so there is
one logical sender with 20,000 outstanding. Those rows are the only ones in
which the queue exceeds the submitter count, and the only ones that exercise
backpressure.

## What the submission layer costs — paired interleaving

Comparing a block of direct runs against a block of bus runs does not work here:
the ranges overlap completely. Alternating the two arms within one process
cancels drift common to both, so the per-pair *difference* is measurable even
when neither absolute figure is. Both arms execute the identical command
sequence against a freshly funded engine, and the arm order is swapped on
alternate pairs.


repeats per configuration: 5; commit `556efd4`; node v22.23.5; 2 vCPU; total 55.5 s

So roughly **3.35 µs is per-command scheduling** that amortises as the consumer
drains batches, and roughly **1.85 µs is the bus's own work**. The
near-unanimous pair counts (20/20 and 18/20) are the evidence that this is a
real difference rather than noise; the medians alone are not.

## What is measurable, and what is not

**Submitter counts: no trend, and only one separation.** Adjacent counts are
indistinguishable — their ranges overlap — and there is no monotonic trend
across 1 → 64. The one pair that does separate is 1 submitter (58,985–65,768)
against 16 (66,378–73,051), by about 600 commands/s, under 1%.

An earlier run had all seven ranges overlapping, so **this separation is at the
edge of what this container can resolve and should not be quoted as a
throughput law.** It does point the same way as the paired measurement below:
one submitter pays the full per-command scheduling cost, several amortise it
across a drained batch. What is *not* in the data is any gain from concurrency
beyond that — the engine is a single writer, and more submitters buy queue depth
rather than matching throughput.

**Not measurable: the timing instrumentation's own cost.** The unobserved
8-submitter run's range overlaps the observed one's, so the three `hrtime` reads
per command cost no more than the noise floor. This was measured rather than
assumed, which is why the observer is opt-in.

**Stable: engine service time, 7–8 µs in every configuration**, direct execution
included. The submission layer does not slow the engine; it adds queue wait.

**Structural: queue wait.** 1.07 µs at depth 1, rising to 196 ms at depth 20,000.
It reports how deep the queue was, which is a property of the submitting loop,
not of the exchange.

## Duplicate service is the only path that can exceed the engine's rate

The duplicate workload records 576,697 attempted submissions/s against 1,845
executions/s — a factor of 313 — because 19,936 of 20,000 submissions were
cached retries served without touching the engine.

Reporting the first figure as throughput would inflate the headline by whatever
duplicate rate a workload happens to carry. **A cached retry is not another
processed order**, which is why attempted submissions, unique executions,
accepted, rejected, refused, duplicates served and trades are recorded as seven
separate rates rather than one.

## A synchronous burst is admitted to exactly the queue capacity

| capacity | offered | executed | refused | queue wait p50 |
|---|---|---|---|---|
| 64 | 20,000 | **64** | 19,936 | 56 ms |
| 1,024 | 20,000 | **1,024** | 18,976 | 58 ms |
| 8,192 | 20,000 | **8,192** | 11,808 | 108 ms |
| 32,768 | 20,000 | 20,000 | 0 | 207 ms |

Executed equals capacity exactly. Nothing drains while a burst is still pushing,
because admission is synchronous and the consumer is scheduled on its own turn.

This is the direct consequence of the scheduling fix, and the trade is worth
stating in full: draining inline instead refuses nothing on such a burst, but
blocks the event loop for the entire backlog — measured at 97 ms for 2,000
commands, with the queue never exceeding one entry and the yield counter
resetting on every re-entry, so no yield ever occurred. Responsiveness was
chosen over burst admission.

A network-fed server should not produce this shape, since each request arrives on
its own I/O callback and the consumer interleaves between them. **That is an
expectation to verify under a real HTTP front end, not something these figures
establish.** Until then, queue capacity must be sized to the largest synchronous
burst a caller can produce.

## Limitations

- Node is single-threaded. "Submitters" are logical senders interleaving on one
  event loop, not threads or cores. No submitter count can raise the rate at
  which commands match, because the engine is a single writer by construction.
- **Nothing here is durable.** No write-ahead log, no database, no network, no
  client. These are not client-facing throughput figures and must not be
  compared with the previous implementation's durable numbers.
- `queueWait`, `engineService` and `admissionToCompletion` are measured inside
  the consumer. They exclude the caller's own promise settlement and the
  macrotask a submission waits for before any drain begins, so
  `admissionToCompletion` is **not** the latency a caller observes. The paired
  wall-clock difference is the honest end-to-end cost.
- Shared virtualised container with 2 vCPUs. Absolute figures are not
  reproducible elsewhere; the comparisons within one run are the useful part.
- The mixed workload's cancellations target order ids that may already be filled
  or cancelled, so a share of them are legitimately rejected. Accepted and
  rejected are counted separately; neither is an error.
- Every run asserts the Stage A invariants afterwards and throws if any fail, so
  no figure above was produced by an engine in a broken state.

# Part 6 — per-decision durable WAL (Stage D)

Run with `npm run bench:wal` (`REPEATS` / `COMMANDS` to change the shape).

Three architectures on the **identical** command sequence against identical
funded starting state, in one process and container: direct Stage A, Stage C
queued and non-durable, Stage D queued and per-decision durable.

## Record sizes, from real transactions

The Stage D proposal probed with a 102-byte synthetic record. Review 14 asked
for actual sizes, and they are an order of magnitude larger:

| shape | trades | payload | frame |
|---|---|---|---|
| rejected decision | 0 | 277 B | 297 B |
| administrative credit | 0 | 654 B | 674 B |
| cancellation | 0 | 731 B | 751 B |
| resting placement | 0 | 857 B | 877 B |
| single-maker execution | 1 | 1,292 B | 1,312 B |
| 4-maker sweep | 4 | 2,181 B | 2,201 B |
| 16-maker sweep | 16 | 5,851 B | 5,871 B |
| 64-maker sweep | 64 | 20,460 B | 20,480 B |

The common crossing case is **13× the probe**. A record grows with its fill
count, so the sweep rows bound what one decision can cost. Frame overhead is a
flat 20 bytes.

## Component latencies, measured directly

Each timed individually against real work, **not** derived from the end-to-end
total:

| component | p50 | p99 | share of the sum |
|---|---|---|---|
| **fsync** | **234.37 µs** | 735.98 µs | **82.2%** |
| engine plan + prepare | 25.57 µs | 89.39 µs | 9.0% |
| append | 11.80 µs | 54.58 µs | 4.1% |
| encode payload | 9.27 µs | 16.84 µs | 3.3% |
| encode frame | 1.51 µs | 3.28 µs | 0.5% |
| engine apply | 1.79 µs | 12.69 µs | 0.6% |
| checksum payload | 668 ns | 1.15 µs | 0.2% |
| sum | 284.98 µs | — | |

The sum is reported as a sum, and the difference between it and the end-to-end
figure is **not** attributed to any one component.

## Architecture comparison

| architecture | wall ms | attempted/s | accepted txn/s | durable decisions/s | trades/s | WAL B/s | service p50 | queue wait p50 |
|---|---|---|---|---|---|---|---|---|
| direct Stage A | 61 | 32,956 | 29,990 | 0 | 20,416 | 0 | 19.95 µs | — |
| Stage C queued | 58 | 34,545 | 31,436 | 0 | 21,401 | 0 | 13.77 µs | 1.59 µs |
| **Stage D durable** | 1,118 | 1,789 | **1,628** | **1,789** | 1,109 | 2,008,361 | 413.70 µs | 5.47 µs |

**Durability costs 19.3×** on accepted transactions per second, at 2.0 MB/s of
log. `durableDecisionsPerSecond` exceeds `acceptedTransactionsPerSecond`
because it counts business rejections too: both are recorded and fsynced, and
roughly 10% of this workload is deliberately unaffordable.

Four fifths of the cost is one barrier per decision, and everything else is
already cheap — which is the entire argument of
`docs/STAGE_E_GROUP_COMMIT_PROPOSAL.md`.

## The limitation these figures cannot escape

The benchmark records the mount options of the directory it writes to. On this
container:

```
ext4  rw,relatime,discard,nobarrier,...
```

**`nobarrier`.** fsync does not issue a device cache flush here, so 234 µs is a
floor and **no figure in this part demonstrates power-loss durability.** This
was a suspicion in the Stage D proposal; it is now a measurement.

The crash tests do not close the gap either. SIGKILL destroys the process but
leaves the kernel's page cache intact, so bytes appended and not yet fsynced
still reach the file — demonstrated directly in test X10, where an
appended-but-unsynced frame survives the kill. What the crash tests establish is
correct behaviour under *process* failure; device-level durability is not
established by anything here.

## Limitations

- Group commit is deliberately absent. Stage D is a correct per-decision
  baseline; group commit is a separate architectural change to be measured
  against it in Stage E.
- fsync figures are for this container's filesystem with barriers disabled. On
  hardware honouring a real barrier, fsync is commonly 0.5–10 ms and would
  dominate every other component by an order of magnitude.
- A cached duplicate lookup is never counted as a newly processed transaction.
  This workload issues no duplicates, so attempted and unique rates coincide
  here by construction rather than by measurement.
- Invariants are checked after every run, outside the timed section. A run that
  broke them aborts the benchmark rather than reporting a figure.
- Absolute figures are not reproducible elsewhere; the comparison between the
  three architectures, which share a workload, a process and a container, is the
  useful part.

# Part 7 — group commit (Stage E)

Run with `npm run bench:gc` (`REPEATS` / `COMMANDS` to change the shape).
Measured against the corrected Stage D baseline at `7737fc0`, on identical
workloads, starting state, runtime and storage, in the same process.

## Batch size sweep — mixed workload, pipelined

**These figures replace an earlier run that was measured wrongly.** What
changed is recorded below under "Methodology corrections"; the earlier numbers
are preserved in `bench/results/groupcommit-191354c-*.json` and should not be
quoted.

| configuration | accepted txn/s | durable decisions/s | syncs/s | mean per sync | largest achieved | latency p50 | p95 |
|---|---|---|---|---|---|---|---|
| per-decision (baseline) | 2,305 | 2,720 | 2,720 | 1.0 | 1 | 313.8 ms | 569.2 ms |
| group, max 1 | 1,970 (**0.85×**) | 2,322 | 2,322 | 1.0 | 1 | 330.9 ms | 637.5 ms |
| group, max 4 | 5,105 (2.2×) | 6,010 | 1,502 | 4.0 | 4 | 125.1 ms | 242.3 ms |
| group, max 8 | 7,111 (3.1×) | 8,376 | 1,050 | 8.0 | 8 | 97.0 ms | 173.1 ms |
| group, max 16 | 10,018 (4.3×) | 11,804 | 740 | 16.0 | 16 | 72.7 ms | 123.9 ms |
| group, max 32 | 11,641 (5.0×) | 13,705 | 489 | 28.0 | 32 | 61.3 ms | 101.5 ms |
| group, max 64 | **12,185 (5.3×)** | 14,335 | 435 | 33.0 | 45 | 55.7 ms | 101.0 ms |

**A cap of 1 is slower than per-decision, not equal to it.** Both pay one
barrier per decision; group commit additionally parks the outcome, tracks the
phase and publishes. The earlier run put this at 1.1× and the top of the sweep
at 8.8×, which was wrong in both directions — see below.

## Methodology corrections

Five defects in the previous harness, each of which moved a reported figure:

1. **Cached retries were counted as fresh executions.** A duplicate returns the
   original outcome, trades included, so both the accepted rate and the trade
   rate were inflated by whatever duplicate rate the workload carried.
2. **The duplicate workload measured no duplicates.** It varied the user and
   the price under a shared key, so those submissions were idempotency
   *conflicts*: the recorded run shows `duplicatesServed: 0` and 124 outcomes in
   an unread "other" bucket. Corrected, it executes 200 commands and serves 600
   retries, reported as separate rates (6,226/s executed against 18,677/s
   served).
3. **Setup funding was inside the batch statistics**, so sixteen credits
   appeared as sixteen batches of one in every distribution.
4. **The observer reported every parked decision as accepted**, so a batch of
   rejections was telemetered as a batch of acceptances.
5. **The per-decision mode reported zero barriers.** It performs exactly one per
   decision, and now counts them through the same counters, which is what makes
   `syncs/s` comparable across modes rather than absent for one.

Unexpected internal or durability failures now **invalidate a run** rather than
incrementing a counter nobody reads.

**Latency falls as the cap rises** — 199 ms to 26.6 ms at p50 — because the
pipelined backlog clears roughly nine times faster. This is a property of a
backlog, not of a lone request; see the submission shapes below.

## Submission shape decides whether batching helps

Crossing workload, batch cap 32:

| shape | per-decision | group commit | change |
|---|---|---|---|
| sequential | 2,950 | 2,732 | **0.93× — slower** |
| concurrent, 8 submitters | 3,427 | 7,575 | 2.2× |
| pipelined | 3,422 | 14,513 | 4.2× |

**Sequential submission is slower under group commit.** A lone command finds an
empty queue, flushes at a batch of one, and pays the batching machinery for a
barrier it would have paid for anyway. Nothing is deliberately delayed to fill a
batch, so this is the honest cost of the mode when there is no concurrency to
exploit — and it is the reason the per-decision mode is retained rather than
replaced.

## Workload shapes, pipelined, batch cap 32

| workload | mode | accepted txn/s | durable decisions/s | trades/s | WAL B/s |
|---|---|---|---|---|---|
| non-crossing | per-decision | 3,745 | 3,745 | 0 | 3,328,454 |
| non-crossing | group 32 | 18,015 | 18,015 | 0 | 16,011,656 |
| crossing | per-decision | 3,422 | 3,422 | 1,630 | 3,763,634 |
| crossing | group 32 | 14,513 | 14,513 | 6,912 | 15,962,006 |
| multi-maker sweep | per-decision | 2,691 | 2,691 | 2,368 | 3,342,235 |
| multi-maker sweep | group 32 | 11,601 | 11,601 | 10,209 | 14,410,214 |
| rejections | per-decision | 0 | 4,118 | 0 | 1,358,462 |
| rejections | group 32 | 0 | **23,453** | 0 | 7,737,146 |
| duplicates | per-decision | 3,075 | 3,075 | 0 | 2,738,567 |
| duplicates | group 32 | 12,455 | 12,455 | 0 | 11,092,586 |

The rejection row shows `accepted` at zero and `durable decisions` at 23,453,
which is the point of keeping them as separate rates: every rejection is
recorded and fsynced, none allocates a financial identifier, and a single rate
would have hidden one or the other. Rejections are also the fastest workload
because their record is the smallest (297 bytes).

## Achieved batch size is not the configured maximum

At a cap of 64 the mean achieved batch is 21.5 and the largest observed is 45.
The suggested 1 ms age threshold binds first, at roughly 70 µs of construction
per decision — so a batch cannot reach 64 within its age allowance on this
hardware. Observed distribution at that setting:

```
{"1":16, "20":1, "30":1, "31":1, "32":3, "33":1, "34":1, "35":1,
 "36":2, "38":2, "39":3, "42":4, "43":1, "45":1}
```

The sixteen batches of one are the tail of the run, where the queue empties.

A related measurement error is worth recording: batch age was first measured
with `Date.now()`, whose resolution **is** the 1 ms threshold, so a batch
beginning late in a tick flushed microseconds later. That reported means of 3–5
decisions with 38 of 41 flushes attributed to age — entirely an artefact of the
clock. With a monotonic clock the same workload reaches 10.6 at 1 ms and 26.8 at
5 ms, where the size cap is actually reached.

## Limitations

- **Achieved sizes are reported, never the configured maximum alone.** A batch
  is bounded by whichever of size, queue-empty or age arrives first.
- `submissionToResult` is timed caller-side and is what a client would see.
  Queue wait and engine service are measured separately inside the consumer.
  **The sum of component medians is not end-to-end latency** and is not
  presented as such.
- `durableDecisionsPerSecond` counts accepted transactions and business
  rejections and **excludes cached duplicates**, which append no record and
  consume no financial identifier.
- In the multi-maker-sweep workload most commands are maker placements and one
  in nine sweeps them, so **sweep latency is not isolated**: the distribution
  mixes both and the placements dominate the count.
- The `nobarrier` mount is a limitation of **this storage configuration** — fsync
  issues no device cache flush here — and not a complete characterisation of
  every device-cache operation. The measured fsync latency is **not** a
  universal hardware lower bound; storage honouring a real barrier is commonly
  far slower, which would make batching more valuable rather than less.
- Timer firings fall as throughput rises (31 → 16 across the sweep) because the
  run finishes sooner, not because the loop is less responsive. A run with zero
  firings would indicate starvation; none had zero.
- The proposal's predicted 8,000–20,000 transactions/s was a hypothesis stated
  before measuring, not an acceptance condition. The measured 13,122 at a cap of
  32 falls inside it; had it not, the figure would stand as measured.

---

# Part 8 — Stage F: what a checkpoint costs and what it saves

Commit `052f03a`, Node v22.23.5, 2 vCPU. Raw results in
`bench/results/snapshot-052f03a-*.json`. Reproduce with `npm run bench:snap`.

Storage, stated before any figure is interpreted:
`/dev/vda / ext4 rw,relatime,discard,nobarrier,...`, kernel `6.18.44-fc-v5705`.
**`nobarrier` means fsync issues no device cache flush**, so every fsync cost
below is a floor, not a power-loss-safe figure. Nothing here demonstrates
durability against power loss.

**This part supersedes an earlier version measured at `a62df30`.** That version
is preserved in Git history and in `bench/results/snapshot-a62df30-*.json`, and
two of its conclusions were wrong — see 8.1 and 8.5. Figures from the two runs
are also not comparable: the container was restarted between them and the
later one is materially faster at the same work, which is itself a reason not
to read small differences across runs as effects.

## 8.1 Where the blocking interval goes

Every phase below runs synchronously on the consumer's own thread, so the
exchange executes no decision during any of them. The **blocking** column is
their sum, not a subset.

| resting orders | snapshot | capture | digest | serialize | file+fsync | prune | **blocking** | file share |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0 | 0.5 KiB | 34 µs | 202 µs | 38 µs | 571 µs | 50 µs | **1.1 ms** | 52.2% |
| 100 | 15 KiB | 57 µs | 401 µs | 140 µs | 998 µs | 47 µs | **2.0 ms** | 50.0% |
| 1,000 | 151 KiB | 205 µs | 1,443 µs | 1,048 µs | 3,588 µs | 98 µs | **6.8 ms** | 52.4% |
| 5,000 | 756 KiB | 1,070 µs | 4,347 µs | 4,401 µs | 1,944 µs | 57 µs | **12.1 ms** | 16.1% |
| 20,000 | 3,047 KiB | 5,597 µs | 18,109 µs | 23,912 µs | 5,608 µs | 94 µs | **53.8 ms** | 10.4% |

**This corrects two earlier errors of mine.**

First, the earlier version reported a 25 ms "mutation pause" at 20,000 resting
orders. That figure ended the pause before publication and excluded the
serialization, writes, fsyncs, rename and prune that follow it — all of which
block the consumer. The real blocking interval at that state size is **53.8 ms**.

Second, the earlier version claimed the file work "is dominated by volume, not
by synchronisation" at a 71–76% share. That share came from a measurement which
*bundled serialization with the writes and fsyncs*, so it could not support any
claim about which of them dominated. With serialization timed separately the
conclusion inverts: at 20,000 resting orders the file work is **10.4%** of the
blocking interval, while serialization (23.9 ms) and the history digest
(18.1 ms) together account for 78%. The file work dominates only at trivial
state sizes, where it is the two-fsync floor of roughly 0.6–1.0 ms.

The honest summary is that **checkpoint cost is dominated by turning state into
bytes and by digesting history**, not by synchronisation — and that a 53.8 ms
stall at 20,000 resting orders is acceptable at this scale and would not be at
ten times it. Background copy-on-write capture is the answer there, and is
deliberately out of scope.

## 8.2 Recovery against history length

The checkpoint is taken a **fixed 200 decisions from the end**, so the replayed
tail is constant and anything that still grows is growing with total history.

| history | WAL | checkpoint | replayed | load | digest check | tail replay | startup |
|---:|---:|:--|---:|---:|---:|---:|---:|
| 2,001 | 666 KiB | no | 2,001 | — | — | 31,716 µs | 35.0 ms |
| 2,201 | 721 KiB | yes | 200 | 3,230 µs | 2,950 µs | 1,539 µs | **10.0 ms** |
| 8,001 | 2,313 KiB | no | 8,001 | — | — | 62,895 µs | 64.5 ms |
| 8,201 | 2,368 KiB | yes | 200 | 1,619 µs | 7,296 µs | 1,096 µs | **12.0 ms** |
| 20,001 | 5,615 KiB | no | 20,001 | — | — | 97,398 µs | 99.4 ms |
| 20,201 | 5,670 KiB | yes | 200 | 1,582 µs | 16,882 µs | 1,136 µs | **21.5 ms** |

**Recovery is not constant in total history.** With the replayed tail pinned at
200 decisions, digest verification grows 2,950 → 7,296 → 16,882 µs as history
grows 2k → 8k → 20k. A checkpoint converts recovery from *replaying* all
history to *reading* all history: far cheaper per byte, still linear.

Speedup against full replay: **3.5× at 2k, 5.4× at 8k, 4.6× at 20k.** The
speedup does not grow monotonically, because verification grows faster than the
replay it replaces at these sizes.

Largest history measured: 20,201 decisions. Nothing here is extrapolated to
larger logs.

## 8.3 What the stronger history binding costs

Review 17 replaced the CRC-32 prefix digest with streaming SHA-256, on the
grounds that a 32-bit check value is not a sound basis for trusting a file in
place of reading history. The cost of that decision, measured at the same
history sizes:

| history | CRC-32 digest check (`a62df30`) | SHA-256 digest check (`052f03a`) |
|---:|---:|---:|
| ~2k | 520 µs | 2,950 µs |
| ~8k | 1,427 µs | 7,296 µs |
| ~20k | 3,361 µs | 16,882 µs |

Roughly **5× more expensive**, and it is now the largest single component of
snapshot-assisted startup — 16.9 ms of a 21.5 ms start at 20k. Startup is still
4.6× faster than full replay, so the exchange pays about 13 ms at this history
size for a history binding that does not rest on a 1-in-4-billion check value.
Note the caveat above: the two columns come from different container
lifetimes, so the ratio is indicative rather than a controlled comparison.

## 8.4 Steady state with and without checkpointing

20,000 commands per run, 3 repeats, interleaved so a mid-run change in machine
speed does not land on one configuration. Median, with the observed range.

| checkpointing | accepted/s | observed range | p50 | p99 | taken |
|:--|---:|:--|---:|---:|---:|
| off | 15,346 | 13,799–15,831 | 8,778 µs | 24,412 µs | 0 |
| every 5,000 decisions | 14,691 | 13,817–14,924 | 8,689 µs | 26,960 µs | 3 |
| every 2,000 decisions | 13,557 | 11,940–14,419 | 8,259 µs | 26,283 µs | 9 |
| every 1,000 decisions | 10,366 | 9,600–11,514 | 9,414 µs | 35,720 µs | 19 |

**Steady state is not unchanged, but only one row demonstrates it.** The ranges
for *off*, *every 5,000* and *every 2,000* all overlap, so at those intervals
this measurement shows **no demonstrable effect**. *Every 1,000* does not
overlap *off*, so the **≈32% throughput cost** at that interval is a real
effect, and its p99 is the only one materially worse.

## 8.5 Memory during recovery

Peak RSS from the kernel's own high-water mark (`VmHWM` in `/proc/self/status`)
in a dedicated child process. History: 30,001 decisions, 20,000 resting orders.

| mode | decisions replayed | peak RSS | heap used | scanner buffer |
|:--|---:|---:|---:|---:|
| full replay | 30,001 | 128.7 MiB | 31.3 MiB | 8.3 MiB |
| with checkpoint | 0 | 140.8 MiB | 37.6 MiB | 8.3 MiB |

Two different quantities, deliberately not added together:

- **The scanner buffer is bounded** at one chunk plus one maximum frame
  (8.3 MiB), independent of log length. A log a thousand times longer scans in
  the same buffer.
- **The reconstructed state is not bounded.** It holds every account and
  resting order the history produced, and it is what the heap figures mostly
  are. A checkpoint does not reduce it.

**The earlier version claimed a checkpoint "modestly reduces peak RSS". That
claim does not survive.** At `a62df30` the snapshot path measured 110.8 MiB
against 128.3 MiB for full replay; here it measures 140.8 MiB against
128.7 MiB — the opposite direction. These are single runs per mode, and peak
RSS is sensitive to garbage-collection timing, so the correct conclusion is
that **this measurement does not establish any effect on peak memory in either
direction**. What it does establish is the distinction above: bounded scanning,
unbounded reconstructed state, and nothing in Stage F bounds the latter.

---

# Part 9 — Stage G: projection cost, measured in-process (SUPERSEDED)

**This part is superseded by Part 10.** It is kept because its figures are
real and its raw data is preserved, but it does not measure the architecture
it claims to.

The projector ran as `ProjectionWorker` inside the **same Node.js process** as
`DurableExchange`, so its JSON decoding, validation and SQL driver work
competed with matching on one event-loop thread. Stage G puts the projector in
a separate process; this measured event-loop contention between two things the
design separates. Its headline, "an active projector costs the writer about
31%", is therefore a measurement of in-process projection, not of Stage G.

Its measurement boundaries were also wrong in ways Part 10 corrects: setup
decisions and their bytes were inside the timed window, post-workload catch-up
was folded into projection throughput, and lag was sampled only at the end.

Raw data: `bench/results/projection-97ae8b3-*.json` and
`bench/results/projection-a62df30-*.json`. Reproduce with `npm run bench:proj`.

What remains valid from it, because Part 10 reproduces both:

- a projector that exists but is **stopped** costs nothing measurable, which is
  what attributes any cost to concurrent work rather than to the read model's
  presence;
- concurrent read queries add no demonstrable further cost.

The two findings it recorded about its own method also stand: without a
discarded warm-up pass the first scenario's range spanned nearly 2× and
overlapped everything else, and peak RSS reversed direction between runs, so
no memory effect was established.

---

# Part 10 — Stage G: isolation with an INDEPENDENT projector process

Commit `e5a81c8`, Node v22.23.5, 2 vCPU, PostgreSQL 16.15 with `fsync=on`.
Raw results in `bench/results/isolation-e5a81c8-*.json`. Reproduce with
`npm run bench:iso`.

Storage as before: `ext4 ... nobarrier`, so fsync issues no device cache flush
and nothing here demonstrates power-loss durability.

The projector is spawned as a real child process — `node
build/src/readmodel/main.js --wal <dir>` — exactly as it runs outside a
benchmark. 3 repeats of 6,000 commands, interleaved, after a discarded warm-up.
The catch-up scenario carries an **additional 3,000-decision backlog** built
before the window opens.

Measurement boundaries, corrected from Part 9:

- setup decisions and their bytes are **excluded**; the window opens after the
  resting book exists and the projector reports ready;
- projection progress is counted **inside the window only**;
- catch-up is measured **separately** and never folded into projection
  throughput;
- lag is sampled **during** the window, not just at the end;
- CPU and peak RSS are read from **each process's own** `/proc` entry;
- the final cursor is checked against the writer's exact boundary.

## 10.1 Writer throughput and latency

| scenario | accepted/s | observed range | p50 | p95 | p99 | mean batch | WAL MB/s |
|:--|---:|:--|---:|---:|---:|---:|---:|
| 1. writer alone | 35,913 | 35,907–37,413 | 4.2 ms | 7.1 ms | 8.7 ms | 50.9 | 49.9 |
| 2. announcing, no projector | 31,892 | 30,781–35,056 | 4.4 ms | 9.8 ms | 11.8 ms | 48.4 | 44.3 |
| 3. + independent projector | 23,652 | 21,676–23,723 | 5.7 ms | 13.8 ms | 19.1 ms | 46.9 | 32.9 |
| 4. + projector + reads | 22,157 | 18,051–27,710 | 5.8 ms | 16.7 ms | 21.5 ms | 45.8 | 30.8 |
| 5. during catch-up | 28,028 | 23,557–32,546 | 4.9 ms | 12.4 ms | 15.9 ms | 48.1 | 39.0 |

**Moving the projector into its own process did not remove the cost.** In
*this* configuration, running an independent projector alongside the writer was
observed to reduce writer throughput by **34.1%** (35,913 → 23,652 ord/s),
ranges non-overlapping — slightly *more* than the in-process measurement
reported, not less.

That figure is an observed comparison between scenarios 1 and 3 on this
machine, at this concurrency, with this batch size and this workload mix. It is
**not** a general cost of out-of-process projection and must not be quoted as
one: a host with more cores, separate devices for the log and the database, or
a different write rate could produce a materially different number, and nothing
measured here predicts what it would be.

**What caused the reduction was not measured.** The natural explanation on a
two-vCPU container is contention for CPU or for the single backing device, but
this experiment recorded throughput, latency and per-process CPU seconds — it
did not record device utilisation, run-queue depth, scheduler wait, or
throughput with the projector pinned to a separate core or device. Those are
the measurements that would distinguish CPU contention from I/O contention from
something else, and none of them were taken. The honest statement is that the
reduction was observed and its mechanism is unestablished.

What this experiment *does* establish is the isolation claim: an outage or a
crash in the projector cannot touch trading (Part 1.5's experiment shows it
directly). Process separation bought that, and did not buy performance
isolation here.

**Part of what Part 9 called "projector cost" is the announcement mechanism.**
Scenario 2 runs the writer with boundary announcements enabled and no projector
at all, and costs **11.2%** (35,913 → 31,892) with ranges that do not overlap.
So roughly a third of the gap between scenarios 1 and 3 is the writer writing a
small file per interval, and only the remainder is the projector competing for
resources. Part 9 never separated these, because its scenario set had no
announcing-only case.

**Concurrent reads still add no demonstrable further cost.** Scenario 4's range
(18,051–27,710) overlaps scenario 3's almost entirely; its wide spread reflects
read-loop scheduling rather than a writer effect.

**Scenario 1's figure is not comparable with Part 9's 13,658/s.** The window no
longer includes setup, and the mean group-commit batch rose from 29.8 to 50.9
as a result. Excluding setup is the correction; the two numbers measure
different intervals, and the difference between them is not evidence about the
projector.

## 10.2 Projection progress, lag and catch-up

| scenario | projection dec/s (in window) | batches | batch p50 | batch p99 | lag p50 | lag max | catch-up | reached boundary |
|:--|---:|---:|---:|---:|---:|---:|---:|:--|
| 3. + independent projector | 8,385 | 5 | 44 ms | 61 ms | 1,820 | 3,745 | 297 ms | yes |
| 4. + projector + reads | 7,404 | 5 | 48 ms | 57 ms | 1,825 | 3,886 | 304 ms | yes |
| 5. during catch-up | 8,137 | 4 | 46 ms | 70 ms | 4,595 | 7,068 | 514 ms | yes |

The projector sustains roughly **8,400 decisions/s** against a writer producing
23,652, so it falls behind during the window — median lag 1,820 decisions,
peaking at 3,745 — and clears the remainder in 297 ms afterwards. With the
extra 3,000-decision backlog the lag peaks at 7,068 and takes 514 ms.

In every scenario the final cursor reached the writer's exact published
boundary, and **no projection failures were recorded** in any run.

The latency column is the **whole batch**: reading the WAL range, decoding and
validating it, and committing the PostgreSQL transaction. The worker reports
one duration for that span, so the SQL transaction inside it is not separately
timed; the figure is labelled as whole-batch latency rather than presented as
SQL latency, which would overstate what was measured.

## 10.3 Resources, attributed per process

| scenario | writer CPU | writer peak RSS | projector CPU | projector peak RSS | projection failures |
|:--|---:|---:|---:|---:|---:|
| 1. writer alone | 0.15 s | 137.6 MiB | — | — | 0 |
| 2. announcing, no projector | 0.19 s | 148.2 MiB | — | — | 0 |
| 3. + independent projector | 0.16 s | 152.7 MiB | 0.41 s | 113.7 MiB | 0 |
| 4. + projector + reads | 0.19 s | 153.6 MiB | 0.41 s | 108.8 MiB | 0 |
| 5. during catch-up | 0.15 s | 153.6 MiB | 0.50 s | 114.3 MiB | 0 |

Each figure comes from its own process: the writer's from `process.cpuUsage()`
and its own `/proc/self/status`, the projector's reported by the child itself
before exit. Neither includes the PostgreSQL backends, which do real work on
the same two cores and are not attributed here.

**The projector spends more CPU than the writer** — 0.41 s against 0.16 s over
the same window, read from each process's own `/proc` entry. That is a measured
fact about CPU *consumption*. It is consistent with CPU contention explaining
10.1's throughput reduction, but it does not establish it: a process can consume
more CPU without being the thing that limits another process's throughput, and
no measurement here shows either core was saturated or that the writer was ever
waiting to be scheduled. Treat this as a consumption figure, not as the
identified mechanism.

---

# Part 11 — Stage H: end-to-end HTTP

Commit `02ddb8c`, Node v22.23.5, 2 vCPU, kernel `6.18.44-fc-v5705`. Raw results
in `bench/results/http-02ddb8c-*.json`. Reproduce with `npm run bench:http`.

- **Durability:** group commit, `fsync=on`, ext4 `nobarrier` — fsync issues no
  device cache flush, so nothing here demonstrates power-loss durability.
- **Resource bounds:** 4 KiB request bodies, 512 simultaneous in-flight
  mutations, 65,536 queue capacity, **no rate limiter**.
- **PostgreSQL projector:** not running. Projected endpoints are not exercised
  by this workload.
- **Workload:** a deep resting sell, then buy orders that each consume a small
  slice of it. Setup and 200 warm-up requests are outside the measured window.
- 3 repeats per workload; median with observed range.

## 11.1 Throughput and latency

| workload | concurrency | HTTP req/s | observed range | new txn/s | durable/s | p50 | p95 | p99 | mean batch |
|:--|---:|---:|:--|---:|---:|---:|---:|---:|---:|
| c1 | 1 | 1,170 | 1,007–1,479 | 1,170 | 1,170 | 0.6 ms | 0.9 ms | 3.9 ms | 1.0 |
| c8 | 8 | 3,059 | 2,599–3,185 | 3,059 | 3,059 | 2.2 ms | 4.6 ms | 10.7 ms | 3.8 |
| c32 | 32 | 4,601 | 4,416–4,918 | 4,601 | 4,601 | 5.9 ms | 10.2 ms | 21.2 ms | 14.1 |
| c128 | 128 | 4,654 | 4,633–4,890 | 4,654 | 4,654 | 24.8 ms | 39.4 ms | 132.7 ms | 18.9 |
| c32-mixed | 32 | 4,331 | 4,211–4,364 | **2,816** | 3,249 | 7.2 ms | 11.4 ms | 23.3 ms | 7.6 |

**Throughput saturates at about 4,650 requests/s** between concurrency 32 and
128, and past that only latency grows: p99 rises from 21.2 ms to 132.7 ms for
no additional throughput. The group-commit batch grows with concurrency as
expected, from 1 at a single client to 18.9 at 128, which is the amortisation
the design is for.

**HTTP throughput is not engine throughput.** Part 10 measured the engine at
35,913 accepted/s with no HTTP at all; this measures about 4,650/s through the
full stack — roughly **13%**. The difference is sockets, JSON parsing,
validation, decimal conversion and routing, not matching. The two figures
answer different questions and are never presented as the same number.

## 11.2 Outcomes, counted separately

| workload | newly accepted | cached duplicates | business rejections | admission refusals | unexpected | max queue depth |
|:--|---:|---:|---:|---:|---:|---:|
| c1 | 2,000 | 0 | 0 | 0 | 0 | 0 |
| c8 | 4,000 | 0 | 0 | 0 | 0 | 3 |
| c32 | 6,000 | 0 | 0 | 0 | 0 | 27 |
| c128 | 6,000 | 0 | 0 | 0 | 0 | 108 |
| c32-mixed | 3,901 | 1,499 | 600 | 0 | 0 | 28 |

**A cached duplicate is not a transaction.** The mixed workload answers 4,331
HTTP requests/s but executes only **2,816** new transactions/s: 1,499 of its
responses were cached idempotent replies and 600 were business rejections. Both
are real answers and neither is executed work — counting them as throughput
would let this benchmark inflate itself by resending one idempotency key.

Durable decisions/s (3,249) exceeds new transactions/s (2,816) in that row
because a rejection is also a durable decision: it is recorded in the WAL even
though it moves no money.

**No unexpected failures** occurred in any run, and admission was never
refused: the queue peaked at 108 of 65,536 even at 128 concurrent clients, so
the in-flight bound was the only limit in play and it was never reached.

---

# Part 12 — the architectural evolution, measured in one session

Commit `e8a5262`, Node v22.23.5, 2 vCPU, PostgreSQL 16.15 with `fsync=on`.
Reproduce with `npm run bench:evolution`. Raw results in
`bench/results/evolution-*.json`.

## Why this exists

Parts 1–11 each measured one stage, and they were taken weeks and several
rebuilds apart, with different workloads, different drivers and different
measurement boundaries. Each is valid for what it measured. **None of them is
comparable with another**, so a ratio computed across two of them would be
arithmetic on unrelated quantities.

This part runs every configuration back to back, in one process invocation, on
one machine, against the same market, the same funded accounts, the same
pre-built resting book and the same deterministic command stream. Setup —
funding and populating the book — is excluded from every timed window.

The ratios in this part are the only cross-stage ratios this project claims.

## The workload

2,000 commands over a 300-order resting book, 8 accounts, seed `20261226`,
three repeats. The stream is generated once and replayed identically by every
configuration:

| intended | count |
|:--|--:|
| resting (does not cross) | 1,309 |
| crossing (trades) | 505 |
| duplicate (same idempotency key as an earlier command) | 96 |
| unfundable (deterministic business rejection) | 90 |

## Outcomes, separated

"Throughput" means different things for different outcomes, so they are not
totalled. Only `new` represents work the exchange did for the first time, and
it is the only figure the rates below are computed from.

| configuration | new | cached | rejects | refused | trades | unexpected |
|:--|--:|--:|--:|--:|--:|--:|
| PostgreSQL, fully transactional | 2,000 | 0 | 0 | 0 | 1,107 | 0 |
| in-memory, no durability | 2,000 | 0 | 0 | 0 | 1,107 | 0 |
| WAL, one fsync per decision | 1,904 | 96 | 0 | 0 | 1,069 | 0 |
| WAL, group commit | 1,904 | 96 | 0 | 0 | 1,069 | 0 |
| group commit + independent projector | 1,904 | 96 | 0 | 0 | 1,069 | 0 |
| end to end over HTTP | 1,904 | 96 | 0 | 0 | 1,070 | 0 |

Two rows differ from the others and the difference is not noise. The
PostgreSQL baseline and the bare engine have **no idempotency registry**, so
the 96 duplicate commands execute there rather than being served from cache —
which is why they show 2,000 accepted and more trades. That is a real property
of those architectures, not a measurement artefact, and it slightly favours
them in the comparison below: they are credited with 96 executions the durable
configurations correctly declined to repeat.

Zero unexpected failures across all three repeats. A single one would have
invalidated the run, and the harness exits non-zero if any occurs.

## Throughput

Median of three runs, with the full observed range.

| configuration | median new/s | range | p50 | p99 | batch |
|:--|--:|--:|--:|--:|--:|
| PostgreSQL, fully transactional | 450 | 445–466 | 2.10 ms | 4.81 ms | — |
| in-memory, no durability | 57,159 | 32,273–71,401 | 0.01 ms | 0.06 ms | — |
| WAL, one fsync per decision | 4,706 | 3,085–5,304 | 0.17 ms | 1.03 ms | 1.0 |
| WAL, group commit | 12,573 | 10,672–15,768 | 1.67 ms | 21.36 ms | 5.8 |
| group commit + independent projector | 11,448 | 7,969–14,966 | 1.62 ms | 12.06 ms | 5.8 |
| end to end over HTTP | 1,757 | 1,362–1,983 | 14.53 ms | 66.57 ms | 4.3 |

## Ratios

| comparison | ratio |
|:--|--:|
| in-memory over PostgreSQL ACID | 127.1× |
| per-decision WAL over PostgreSQL ACID | 10.5× |
| **group commit over PostgreSQL ACID** | **28.0×** |
| group commit over per-decision WAL | 2.7× |
| in-memory over group commit — the cost of durability | 4.5× |

## What this establishes, and what it does not

**The narrative holds.** Moving the system of record out of PostgreSQL and
into a single-writer in-memory engine with its own log is worth **28×** here,
while remaining crash-durable. Group commit is worth **2.7×** over an fsync
per decision, and the achieved batch size of **5.8** is the mechanism: six
decisions share one flush. Durability itself costs **4.5×** against the
non-durable ceiling, which is the price of the guarantee rather than a
deficiency.

**The projector row is not distinguishable from group commit alone.** Their
ranges overlap (10,672–15,768 against 7,969–14,966), so this run does not
establish which is faster and no ratio between them should be quoted. Part 10
measured a 34.1% reduction under a different, larger workload; that figure
stands for that workload and is not contradicted here — this workload is
simply too small, and this machine too noisy, to resolve the difference. The
harness detects overlapping ranges and says so rather than printing a ratio.

**The in-memory row is noisy.** 32,273–71,401 is more than a factor of two.
The median is reported, the range is reported, and conclusions that depend on
its exact value should not be drawn.

**The HTTP row's workload differs in one respect.** Every command is submitted
as a single demo identity, because the demo header is the only identity this
server has, whereas the other rows spread across 8 accounts. Its ratio to the
others includes that difference.

**HTTP overhead is not the whole gap.** 1,757/s against 12,573/s for the same
commands is a 7.2× difference, and it would be wrong to attribute all of it to
"HTTP". What differs between those two rows is: JSON parsing and serialisation,
decimal-string conversion at the boundary, Express routing and middleware, the
Node HTTP stack, kernel socket work, and the client — `fetch` in the same
process, competing for the same two cores. None of those was measured
separately, so the gap is attributed to *the whole HTTP path including the
in-process client*, not to protocol overhead.

**No figure here demonstrates power-loss durability.** Storage is ext4 mounted
`nobarrier`, so fsync issues no device cache flush. Every durable figure is a
floor: on hardware that honours flushes the durable rows would be slower and
the non-durable row unchanged.

**Absolute numbers are not predictive of other hardware.** Two shared vCPUs,
one device for both the log and the database. The ratios between rows measured
in this session are what this part establishes; the absolute rates are
illustrative.

---

# Part 13 — final performance verification

Commit `f9248dd`, Node v22.23.5, 2 vCPU, PostgreSQL 16.15 with `fsync=on`.

```
npm run bench:final              # Experiments 1 and 2
npm run bench:projection-final   # Experiment 3
npm run bench:http-final         # the application benchmark
```

Raw results: `bench/results/final-e12-*.json`, `final-e3-*.json`,
`final-http-*.json`.

The historical results in `DEVLOG.md` at `e385148` are preserved and are **not**
reused here. They were produced by different code on different hardware, and
several of them across sessions. Everything in this part was measured on the
rebuilt implementation.

## The shared contract

Every directly compared configuration ran against:

- the same market — BTC/USDT, 8/6 decimals, 0.01 tick, 0.0001 lot;
- the same accounts — 25 funded takers and one maker;
- the same resting book — 60 sells of 5,000 lots each, **300,000 lots** of
  depth against **13,000 lots** of demand, so liquidity is never exhausted;
- the same workload — every command a *unique*, adequately funded buy of one
  lot priced above the whole book, so all of them cross and trade;
- the same concurrency — 25 clients primary, to keep the historical
  experiment's reference point;
- the same boundary — submission to acknowledgement, per command;
- the same warm-up — excluded, along with all setup, from every timed window;
- the same definition of throughput — **newly accepted** orders per second.

Across every run in this part: **0 unexpected failures, 0 cached duplicates,
0 business rejections, 0 admission refusals**, and a **100.00% match rate**.
All four being zero is the check that something other than matching was not
being measured.

**One submission interface.** Part 12 compared direct synchronous
`ExchangeEngine.execute()` calls against queued asynchronous submissions,
which measured the queue as well as the durability. Here every single-writer
row is a `CommandBus` — same queue, same idempotency registry, same async
boundary — differing only in whether a journal is attached and how it
synchronises.

---

## Experiment 1 — why authoritative matching left PostgreSQL

### The serialization point

The baseline takes a row-exclusive lock on a **single `counters` row** before
reading any mutable trading state, in a statement of its own. That gate exists
for a correctness reason, not an accidental one: against an empty book, maker-
row locking cannot prevent two transactions resting a buy at 110 and a sell at
100 and both committing, because neither has a maker row to lock. Only
serializing the whole trading operation prevents it.

So clients queue. The measurement is of that queue.

### Throughput saturates; latency does not

1,200 commands, 3 repeats per level:

Latency is quoted from **the same run that produced the median throughput**,
so each row describes one observed run rather than a rate from one run beside
a latency from another.

| clients | median acc/s | range | mean | p50 | p95 | p99 |
|--:|--:|--:|--:|--:|--:|--:|
| 1 | **308** | 288–358 | 3.25 ms | 2.90 ms | 4.56 ms | 6.37 ms |
| 5 | 264 | 253–277 | 18.92 ms | 16.18 ms | 28.20 ms | 73.28 ms |
| 10 | 255 | 254–269 | 39.11 ms | 37.05 ms | 63.37 ms | 81.82 ms |
| 25 | 252 | 240–270 | 98.31 ms | 71.94 ms | 279.03 ms | 457.96 ms |
| 50 | 191 | 166–211 | 256.69 ms | 185.80 ms | 742.87 ms | 1,076.09 ms |

Peak throughput is at **one client**. Every additional client buys latency and
nothing else: p50 grows 56× from 1 to 50 clients while throughput *falls*.
This is stronger than the historical result, which plateaued from 5 clients
rather than declining — and it is the expected shape, because a global gate
admits exactly one command at a time whatever the concurrency.

### Where the time goes, by backend sampling

`pg_stat_activity` sampled every 4 ms from a separate connection during the
timed window at 25 clients: **28,575 samples**, 27,450 of them from backends
that were not idle.

| category | samples | share of non-idle samples |
|:--|--:|--:|
| **heavyweight lock waits** (`Lock`) | 26,688 | **97.2%** |
| actively executing | 611 | 2.2% |
| lightweight lock waits (`LWLock`) | 86 | 0.3% |
| WAL synchronisation | 37 | 0.1% |
| other waits | 28 | 0.1% |

The two kinds of lock wait are separated because they mean different things.
**Heavyweight** waits (`Lock|tuple`, `Lock|transactionid`) are backends queued
on the gate row itself — the serialization this experiment is about.
**Lightweight** waits (`LWLock|LockManager`) are contention inside
PostgreSQL's own lock manager, a side effect of that queue rather than the
queue itself. Together they are 26,774 samples, **97.5%**; the heavyweight
figure of **97.2%** is the one that corresponds to the gate.

Top raw states:

```
active|Lock|tuple                      25,574
active|Lock|transactionid               1,114
idle in transaction|Client|ClientRead     659
active|none                               611
idle|Client|ClientRead                    317
active|LWLock|LockManager                  84
active|IO|WALSync                          36
```

`Lock|tuple` is the gate row. It accounts for 93% of non-idle samples on its
own.

**These are samples of backend state, not a time integral.** A share of
samples is not a share of request execution time, and is not presented as one.
Separately, client-side elapsed time inside submissions totalled **152.6 s**
across 25 clients for that run — a different quantity, measured a different
way, and deliberately not converted into the percentages above.

### Against the historical measurement

| | historical (Stage 1) | here |
|:--|--:|--:|
| lock waits | 54.2% of samples | **97.5%** of non-idle samples |
| fsync / WAL sync | 0.15% | 0.1% |
| actively executing | 11.4% | 2.2% |

The WAL-synchronisation share reproduces almost exactly. The lock share is far
higher, and the mechanism is different: the historical figure came from
contention on *head-of-book rows*, which varies with the book; this comes from
a *single global gate* taken by every command, which does not. The historical
implementation also deadlocked until it was fixed; this one cannot, because
there is one lock and everyone takes it first. The two numbers are not the
same measurement and the historical value was not expected to recur.

**Durability is not the bottleneck here.** Removing it could not help: WAL
synchronisation is 0.1% of non-idle samples.

### The same workload, without the database

12,000 commands, 25 clients, 5 repeats:

Again, latency from the median-throughput run of each configuration.

| configuration | median acc/s | range | mean | p50 | p95 | p99 |
|:--|--:|--:|--:|--:|--:|--:|
| PostgreSQL, fully transactional (global gate) | 246 | 228–266 | 101.55 ms | 71.26 ms | 290.70 ms | 443.23 ms |
| A. non-durable single writer (CommandBus) | **28,100** | 17,987–32,876 | 0.89 ms | 0.64 ms | 2.55 ms | 5.30 ms |
| B. durable WAL, one fsync per decision | 2,897 | 2,625–3,057 | 8.62 ms | 8.28 ms | 12.43 ms | 15.67 ms |
| C. durable WAL, group commit | 11,907 | 11,267–12,335 | 2.10 ms | 1.77 ms | 4.04 ms | 6.65 ms |

**114× for the non-durable single writer, 48× for the durable one with group
commit.** The measured reason is in the table above it: the lock the database
needs for correctness is the thing a single writer does not need at all,
because being the only writer *is* the exclusion.

---

## Experiment 2 — the cost of durability, and what group commit recovers

Same interface, same workload, same 25 clients. Only the journal differs.

| configuration | median acc/s | fsyncs | mean batch | WAL written | p95 |
|:--|--:|--:|--:|--:|--:|
| A. non-durable | 28,100 | — | — | — | 2.55 ms |
| B. one fsync per decision | 2,897 | 12,000 | 1.0 | 16.31 MiB | 12.43 ms |
| C. group commit | 11,907 | **505** | **23.8** | 16.31 MiB | 4.04 ms |

Identical WAL bytes, 24× fewer fsyncs.

| derived figure | formula | result |
|:--|:--|--:|
| per-decision durability throughput loss | (A−B)/A | **89.7%** |
| group commit over per-decision fsync | C/B | **4.11×** |
| fraction of lost throughput recovered | (C−B)/(A−B) | **35.7%** |
| group commit relative to non-durable | C/A | **42.4%** |

### The recovered fraction is 35.7%, not the historical 96.3%

That difference is explained by measurement, not by the engine.

Throughput under group commit is `flush rate × batch size`. Both were
measured directly, by pushing concurrency well past the primary level
(4,000 commands per level):

| clients | acc/s | fsyncs | mean batch | implied flush/s | p95 |
|--:|--:|--:|--:|--:|--:|
| 25 | 5,353 | 281 | 14.2 | 376 | 12.47 ms |
| 50 | 7,997 | 211 | 19.0 | 422 | 12.58 ms |
| 100 | 7,701 | 224 | 17.9 | 431 | 20.07 ms |
| 200 | 9,309 | 191 | 20.9 | 444 | 29.41 ms |
| 400 | 8,048 | 211 | 19.0 | 425 | 62.67 ms |

In this study the flush rate stayed between 376 and 444 per second at every
level while the batch saturated near 20, so throughput did not grow past about
8,000–9,000 accepted/s however many clients arrived. Past 50 clients the only
thing that grew was latency, p95 rising 5× from 12.58 ms to 62.67 ms.

**No general throughput ceiling is claimed from this.** An earlier version of
this document multiplied those two figures into a "storage-imposed ceiling of
roughly 8,400 accepted/s" — which is contradicted by the primary experiment in
the table above it, where the same configuration sustained a median of
**11,907 accepted/s** at 25 clients with an implied flush rate of 483–517 per
second. The flush rate is evidently not a fixed device constant: it varies with
load and with how much work each flush covers, and this experiment did not
measure the device's synchronous-write capability directly. What the sweep
shows is that *in these runs* adding clients past 50 bought latency and not
throughput.

What can be said about (C−B)/(A−B) without that extrapolation: the recovered
fraction is small because A is far above anything the durable configurations
reached, not because batching performed poorly. Batching ran close to its
structural limit — at 25 clients the mean batch is 23.9 against at most 25
commands ever in flight, so very nearly every in-flight command shared a
flush, and a batch cannot exceed the number of concurrent callers.

The historical 96.3% was measured against a non-durable ceiling of **3,380
ord/s**, because that experiment drove the engine through HTTP with k6. A
ceiling below what group commit can deliver is nearly all recoverable. This
one measures the bus directly, so the ceiling is 8× higher and most of it is
out of reach of any durable configuration. The two percentages answer the same
formula over different denominators.

**What the evidence establishes:** per-decision fsync costs 89.7% of
non-durable throughput; group commit returns **4.11×** of that at 25 clients
and cuts p95 latency to about a third (12.43 ms → 4.04 ms) while issuing 24×
fewer fsyncs for identical WAL bytes; and batching is running near its
structural limit at this concurrency, since a batch cannot exceed the number
of concurrent callers and the mean batch of 23.8 is already close to 25.

What the evidence does **not** establish is why the remaining gap to A exists.
That would need a direct measurement of this device's sustained synchronous-
write capability, which was not taken.

### One client — where batching has nothing to amortise

1,200 commands, 1 client:

| configuration | median acc/s | range | p50 | p95 |
|:--|--:|--:|--:|--:|
| A. non-durable | 30,987 | 29,781–31,732 | 0.02 ms | 0.05 ms |
| B. one fsync per decision | **3,152** | 3,050–3,250 | 0.28 ms | 0.53 ms |
| C. group commit | 2,950 | 2,051–3,140 | 0.31 ms | 0.53 ms |

**Group commit is slightly slower than per-decision fsync at one client**, and
it should be: with one command in flight a batch can only ever hold one, so
the amortisation is nil and the batching machinery is pure overhead. The
benefit appears with load, which is when it is needed. The historical
experiment found the same shape — 47.8% recovery at 10 clients against 96.3%
at 25.

| clients | acc/s | fsyncs | mean batch |
|--:|--:|--:|--:|
| 1 | 3,140 | 1,200 | 1.00 |
| 5 | 3,731 | 240 | 5.00 |
| 10 | 6,773 | 121 | 9.92 |
| 25 | 11,370 | 51 | 23.53 |
| 50 | 11,461 | 52 | 23.08 |

Batch size tracks in-flight requests almost exactly up to 25, and stops there.

### Crash durability, not power loss

Storage is ext4 mounted `nobarrier`, so fsync issues no device cache flush.
Every durable figure here is a **floor**: on hardware that honours flushes the
durable rows would be slower and the non-durable row unchanged. SIGKILL tests
demonstrate process death. They do not demonstrate power loss, and nothing in
this part claims otherwise.

---

## Experiment 3 — CQRS projection batching

One history, built by the real exchange and committed: **6,086 decisions,
6,000 trades, 8.12 MiB of log**. Projected into two fresh, isolated read
models. Both configurations use the same `Projector` and the same
`applyBatch`; only `maxDecisionsPerBatch` differs. Median of 3.

| configuration | dec/s | trades/s | catch-up | batches | mean batch | transactions |
|:--|--:|--:|--:|--:|--:|--:|
| A. one decision per transaction | 277 | 273 | 21.95 s | 6,086 | 1.0 | 5,863 |
| B. up to 500 per transaction | **6,587** | 6,494 | 0.92 s | 13 | 468.2 | **11** |

| configuration | top-level statements | row writes |
|:--|--:|--:|
| A | 54,615 | 54,258 |
| B | **130** | **13,089** |

**23.75× faster.** Transactions 533× fewer, statements 420× fewer, row writes
4.1× fewer.

### This is not an isolation of SQL batching

Setting the bound to 1 changes three things at once, and all three are
reported above because no one of them can be credited on its own:

1. **transaction frequency** — 5,863 transactions against 11;
2. **statement count** — `applyBatch` emits one multi-row statement per table
   per batch, so fewer batches means fewer statements;
3. **row coalescing** — a resting order hit by many takers inside one batch is
   written once carrying its final state rather than once per decision, which
   is the 54,258 → 13,089 column and nothing to do with statement batching.

### Both produce the same read model, on every measure taken

Equal across **12 aggregate measures** and the cursor:

| measure | both |
|:--|--:|
| orders | 6,060 |
| trades | 6,000 |
| balances | 52 |
| accounts | 26 |
| supply rows | 2 |
| sum of executed quantity | 120,000,000 |
| sum of original quantity | 3,060,000,000 |
| sum of open quantity | 2,940,000,000 |
| sum of traded quantity | 60,000,000 |
| sum of traded value | 6,000,100,000 |
| sum of available balances | 25,999,997,060,000,000 |
| sum of locked balances | 2,940,000,000 |
| cursor | decision 6,086 @ byte 8,515,373 |

A difference in any of them fails the run.

**This is aggregate equivalence, not row-level equivalence.** Row counts, the
sums above and the cursor all agree, which is strong evidence that the two
projections recorded the same financial state — and in particular that
coalescing writes within a batch does not change the result. But no per-row
comparison was made: no checksum over each table's contents, no content diff,
no per-order or per-trade field comparison. Two read models could in principle
agree on all thirteen of these and still differ in some per-row field that
none of them sums over. An earlier version of this document called the state
"byte-identical", which claims more than was measured.

### A measurement correction worth recording

Row counts were first taken from `pg_stat_database`, and read as **zero** for
the batched configuration while the tables plainly held the rows. Tuple
counters are published per backend on a delay, and
`pg_stat_force_next_flush()` flushes only the calling backend — not the pooled
clients the projector writes through. A sub-second run finishes before they
publish. The counts above come from `applyBatch`'s own `ApplyCounts`, which
needs no flush.

Statement counts were also wrong at first. Under
`pg_stat_statements.track=all` they were dominated by PostgreSQL's own
referential-integrity trigger checks — one
`SELECT 1 FROM ONLY readmodel.orders WHERE order_id = $1` per referencing row —
which measures foreign-key enforcement, not the projector's SQL, and made the
batched run appear to issue thousands of statements. The figures above are
top-level statements only.

### Does the read model keep up with a live writer?

Measured separately, because it answers a different question. Independent
projector process, active writer, 25 clients:

| | |
|:--|--:|
| writer | 6,959 accepted/s |
| projection, over the whole window | 4,645 decisions/s |
| maximum lag during the write | 2,687 decisions |
| lag when the writer stopped | 2,441 decisions |
| catch-up after that | 448 ms |
| projected / target | 6,086 / 6,086 |

**No, not at this write rate.** The writer sustained 6,959/s while the
projection managed 4,645/s, so lag grows while the burst lasts and is worked
off afterwards — 2,441 decisions cleared in 448 ms. The projection is exact
either way: the cursor guarantees it converges, and it reached 6,086 of 6,086.
What lags is freshness, not correctness.

Both processes share two vCPUs and one storage device. Running the projector
separately isolates **failures**, not resources — a database outage or a
projector crash cannot touch trading, which Part 1.5's experiment shows
directly. Nothing here removes CPU or storage contention and no such claim is
made.

---

## The application benchmark

Secondary to the above, and kept separate: it measures the deployed
application, not the matching engine. Real demo identities, real HTTP, with
the independent projector running. 4,000 commands, 3 repeats.

| clients | HTTP req/s | new txn/s | mean | p50 | p95 | p99 |
|--:|--:|--:|--:|--:|--:|--:|
| 1 | 637 | 637 | 1.54 ms | 1.19 ms | 3.11 ms | 6.72 ms |
| 25 | **1,378** | **1,378** | 18.13 ms | 15.73 ms | 29.03 ms | 42.07 ms |
| 50 | 1,081 | 1,081 | 49.61 ms | 47.86 ms | 68.56 ms | 160.70 ms |

36,000 requests answered, 36,000 newly accepted transactions, 36,000 trades,
100.00% match rate, **zero** cached duplicates, business rejections, admission
refusals and unexpected failures.

The two rates coincide here *by construction*: every key is unique, so every
answered request is a new transaction. They would diverge the moment a client
retried — a cached duplicate is an answered request and not a new transaction,
which is why they are reported as two columns rather than one.

**This figure must not be combined with the engine figures.** 1,378 against
11,907 for the same commands is an 8.6× difference, and attributing it to
"HTTP overhead" would be wrong. What sits between those two rows is: JSON
parsing and serialisation, decimal-string conversion at the boundary, Express
routing and middleware, the Node HTTP stack, kernel socket work, an
independent projector competing for the same two cores, and a `fetch` client
running in the same process as the server. None of those was measured
separately, so the gap belongs to the whole path and not to any one part of it.

Note also that the application has **four** demo identities, not 25 taker
accounts. Its workload differs in that respect from the internal experiments.
