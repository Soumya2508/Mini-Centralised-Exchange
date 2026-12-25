# Stage E — group commit: proposal

**Status: proposal only. Nothing here is implemented.** Written to be challenged
before any code exists, per the agreed order.

---

## 1. What the Stage D measurements say to do

| component | median | share of the per-decision cost |
|---|---|---|
| **fsync** | **234 µs** | **82.2%** |
| engine plan and prepare | 25.6 µs | 9.0% |
| append | 11.8 µs | 4.1% |
| encode payload | 9.3 µs | 3.3% |
| engine apply | 1.8 µs | 0.6% |
| checksum | 0.67 µs | 0.2% |

Per-decision durability costs 19.3× (31,436 → 1,628 accepted transactions/s).
Four fifths of that is one barrier per decision, and everything else is already
cheap. **Amortising the barrier is the only change worth making**; nothing else
on this list would move the total by more than a few percent.

The earlier probe showed why it can be amortised: fsync latency grows
sub-linearly with the number of records it covers — 121 µs for one, 177 µs for
32, 560 µs for 512 on 102-byte records. One barrier over K decisions costs far
less than K barriers.

## 2. The correctness question this turns on

Group commit means several decisions share one barrier. The obvious reading —
"plan and prepare K commands, then append and sync them together" — **does not
work here**, and it is worth being precise about why.

Decision *N+1*'s outcome depends on decision *N* having been applied. Whether an
order is affordable, which maker it crosses, what identifier it receives: all of
it reads state that *N* changed. Stage A's `PlanContext` enforces this directly
— it refuses a plan whose state has moved — so K plans cannot be made against
one snapshot and then all applied. That would be speculative multi-command
planning, which Stage D's scope explicitly excluded.

**The resolution is to batch the barrier, not the planning.** The pipeline
becomes:

```
per decision, in order:
    decide, validate, prepare          (unchanged)
    encode and APPEND the frame        (appended, not durable)
    apply the prepared transaction     (applied, not yet acknowledged)
    park the caller's acknowledgement

per batch:
    one fsync covering every append so far
    acknowledge every parked caller whose record ends at or below the synced offset
```

The distinction that makes this safe: **applying before fsync is safe;
acknowledging before fsync is not.** If the process dies between apply and
fsync, the in-memory state dies with it and is rebuilt from the log — and no
caller was ever told anything.

Ordering is what makes it sound. The log is a single sequential file, so an
fsync that covers byte *N* covers every byte before it. A decision that reads
state written by an earlier one cannot be durable unless that earlier one is,
because its record sits later in the same file. This is exactly the property
Stage D's recovery already relies on, so no new invariant is introduced.

## 3. What it changes about recovery

Nothing structural, which is the point. Recovery already handles a complete
record whose caller was never acknowledged — Stage D tests it at the
`afterAppendBeforeFsync` boundary, where the frame survives and the retry is
served as a duplicate. Group commit makes that case *common* rather than rare,
but not different.

Two consequences to state plainly:

1. **A batch's worth of acknowledgements can be lost at once.** Where Stage D
   could lose at most one unacknowledged decision, Stage E can lose up to K.
   Each is recovered from the log, and each retry is a duplicate — but the
   window is wider, and that is the trade being made.
2. **The applied-but-unsynced window is real.** Between apply and fsync, memory
   is ahead of durable storage. Nothing external may observe it: reads served
   from memory during that window would expose state that might not survive, so
   either reads wait for the batch or they are explicitly labelled as such. This
   needs deciding before implementation (§6).

## 4. Batch policy

Two bounds, whichever comes first:

- **size** — at most K decisions per barrier. K must be tunable, because the
  right value depends on the device, and should default conservatively.
- **time** — at most T before syncing whatever has accumulated, so a lone
  decision under light load is not held waiting for a batch that never fills.

Under light load a batch is one decision and Stage E degrades exactly to Stage
D. Under load the barrier is shared. There is no third mode.

The batch boundary should be its own setting rather than reusing `yieldEvery`:
one governs event-loop responsiveness and the other durability latency, and
tying them means tuning one breaks the other.

## 5. Predictions, stated before measuring

So the result can contradict them:

1. Accepted transactions/s rises from 1,628 toward the non-durable ceiling of
   roughly 31,000, bounded by engine service rather than by the barrier. At
   K = 32 I expect **8,000–20,000/s** — short of the ceiling, because planning
   and application are still serialized per decision.
2. Median acknowledgement latency **rises** for a lone decision (it waits up to
   T) while **falling** under load. Both should be reported; quoting only the
   improvement would be dishonest.
3. fsync's share of the per-decision cost falls from 82.2% to **under 20%** at
   K = 32, making engine plan-and-prepare (25.6 µs) the largest remaining item.
4. WAL bytes/s rises roughly in proportion to throughput, since record sizes do
   not change.

If measurement shows throughput below ~4,000/s at K = 32, the batching is not
working and the cause should be found before the figure is reported as the
architecture's cost.

## 6. What must be decided before implementation

1. Whether reads may be served from applied-but-unsynced state, or must wait for
   the covering barrier. **Recommendation: make them wait**, because a read that
   can be contradicted by a crash is a correctness problem wearing a performance
   costume. **The cost** is read latency bounded by T.
2. K and T defaults, and whether T is measured from the batch's first append or
   its last.
3. Whether a failed fsync fails the whole batch — it must, since the barrier
   covers all of them and none can be shown durable — and how each parked caller
   is told, distinguishing "known not applied" from "applied, durability
   unknown".
4. Whether the batch is flushed on shutdown before the journal closes. It must
   be, or a clean shutdown would discard acknowledged-pending work.

## 7. Scope

**In:** the batch boundary, parked acknowledgements, batch-level failure
handling, shutdown flushing, and benchmarks against the Stage D baseline on the
same workload.

**Out:** speculative multi-command planning, snapshots, compaction, CQRS, HTTP,
frontend.

## 8. The caveat that outranks all of the above

This container's filesystem is mounted **`nobarrier`**, so fsync issues no
device cache flush. Every figure in §1 is a floor, and no amount of group commit
changes the fact that **power-loss durability is not demonstrated by any
measurement in this project**. On hardware with a real barrier, fsync is
commonly 0.5–10 ms, which makes group commit more valuable, not less — but the
measured ratios would differ, and Stage E should say so wherever it quotes them.
