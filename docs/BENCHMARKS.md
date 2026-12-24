# Component benchmarks

Run with `npm run bench`, or `npm run bench -- orderbook` for one suite. Raw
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
| Commit | `26409b0` |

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

| K | corrected | baseline | speedup |
|---:|---:|---:|---:|
| 1 | 1.6 us | 1.1 us | 0.71x |
| 10 | 7.6 us | 5.7 us | 0.76x |
| 100 | 49.4 us | 37.5 us | 0.76x |
| 500 | 260.3 us | 336.4 us | 1.29x |
| 1,000 | 434.5 us | 809.1 us | 1.86x |
| 2,000 | 1.12 ms | 3.36 ms | 2.99x |
| 4,000 | 2.04 ms | 11.25 ms | **5.51x** |

Log-log slope, by range (1.0 = linear, 2.0 = quadratic):

| range | corrected | baseline |
|---|---:|---:|
| K = 10 to 100 | 0.81 | 0.82 |
| K = 1,000 to 4,000 | 1.12 | **1.90** |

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

| operation | median |
|---|---:|
| `balanceOf`, 100 accounts | 162 ns |
| `balanceOf`, 10,000 accounts | 211 ns |
| `balanceOf`, 100,000 accounts | 538 ns |

**This contradicted its own hypothesis.** `balanceOf` is a `Map.get`, which
should not care how large the Map is. The benchmark's own note predicted a flat
line and the measurement refused to be flat — 3.3x across the range.

A control experiment settles it. Holding the Map fixed at 100,000 accounts and
varying only the **working set**:

| accounts in Map | hot subset touched | median |
|---:|---:|---:|
| 100,000 | 100 | 111 ns |
| 100,000 | 1,000 | 133 ns |
| 100,000 | 100,000 | 416 ns |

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

| commit | P=100 | P=10,000 |
|---|---:|---:|
| insert into an **existing** level | 292 ns | 352 ns |
| insert creating a **new** level | 614 ns | 2.62 us |

The existing-level path is flat — a map lookup and a list append. The new-level
path grows with P, because the price must be spliced into a sorted array. This
is precisely the cost the corrected complexity documentation now states, and it
had previously been described as O(1).

Cancellation shows the same split: 2.17 us to stage a removal whose level
survives, 2.01 us to commit one that empties its level and splices the price
out.

**Level depth does not matter.** With 1, 10 and 100 orders already resting on
the target level: 1.25 us, 1.53 us, 1.80 us. Appending to a FIFO tail does not
walk the queue, as the linked-list design requires.

**Lazy traversal is proportional to what it consumes**, not to what exists.
Walking a book of 50,000 resting orders:

| orders taken | median |
|---:|---:|
| 1 | 191 ns |
| 10 | 717 ns |
| 100 | 6.33 us |

against `snapshot("buy")` over 10,000 levels at **2.70 ms** — roughly 400x the
cost of walking 100 orders. This is the measurement that justifies `walk`
existing at all, and the reason the planner must use it rather than
`snapshot`.

---

## Reading these honestly

1. No figure here is an exchange throughput number, and none can become one by
   arithmetic. Throughput requires the Engine, durability and I/O, none of
   which exist yet.
2. Absolute figures belong to this container. Ratios within a run travel; the
   nanoseconds do not.
3. Several measurements are flagged noisy (relative standard deviation above
   25%) on 2 shared vCPUs. They are reported rather than re-run until they
   looked tidy, and they should be read as order-of-magnitude.
4. The one confirmed algorithmic correction is the validation fix in §1, and
   even that is a worst-case guarantee rather than a gain on typical traffic.
5. `balanceOf` is the standing reminder that a benchmark can refute the note
   written above it. It did, and the control experiment is in the suite so the
   next person does not have to re-derive the answer.
