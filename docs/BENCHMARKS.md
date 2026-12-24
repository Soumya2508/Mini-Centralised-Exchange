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
everything. The growth is the memory hierarchy, not the algorithm, and the
lookup is O(1) as designed. This is also mild good news: a live order book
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
