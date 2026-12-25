# Stage E — group commit

Baseline: Stage D at `7737fc0`. Benchmarks: Part 7 of `docs/BENCHMARKS.md`.

One barrier shared across a batch. The Stage D per-decision mode is kept intact
and selectable, so the comparison stays meaningful rather than being replaced by
the thing it is meant to measure.

---

## 1. What is batched, and what is not

**Planning is not batched.** Each decision is planned and prepared against the
state the previous one left, because its outcome depends on that state — whether
an order is affordable, which maker it crosses, what identifier it receives.
Stage A's `PlanContext` refuses a plan whose state has moved, so K plans cannot
be made against one snapshot and then all applied; that would be the speculative
multi-command planning Stage D excluded.

**The barrier is batched.** Per decision:

```
plan and prepare against the current private working state
complete the expected validation
encode the resolved decision
append the complete frame                  ← appended
apply the prepared result privately        ← applied, speculative
park the outcome and its waiting callers
continue with the next decision
```

At the batch boundary:

```
synchronise the complete appended batch    ← durable
establish the durable sequence and offset
publish the committed boundary
complete the idempotency entries
resolve every covered acknowledgement
permit committed reads at that boundary
```

**Why applying before the barrier is safe.** A crash between apply and fsync
takes the memory with it, and no caller was told anything. Acknowledging before
the barrier would not be safe, which is why nothing is settled until the
covering synchronisation returns.

**Why the ordering holds.** The log is a single sequential file, so an fsync
covering byte *N* covers every byte before it. A decision that read state
written by an earlier one cannot be durable unless that earlier one is, because
its record sits later in the same file. No new invariant is introduced; this is
the property Stage D's recovery already relied on.

No concurrent append or second batch proceeds while a synchronisation is in
flight, because this is the only consumer and it awaits at the boundary — which
is also how exclusive writer ownership is retained across the I/O.

## 2. Watermarks

| watermark | advances when |
|---|---|
| `appendedSeq` / `appendedOffset` | a frame is completely written to the kernel |
| `appliedSeq` | the prepared transaction is applied to the private working state |
| `durableSeq` / `durableOffset` | an fsync covering it has **returned** |
| `publishedSeq` | the caller has been acknowledged and committed reads may see it |

`published ≤ durable` and `published ≤ applied` are invariants, asserted at many
instants rather than only at rest. The durable watermark never advances because
bytes were appended or read back successfully — only because a barrier returned.

**For the future CQRS reader:** consume only records at or below `durableSeq`.
After a restart that boundary is re-established by recovery itself — the scan
validates the retained prefix, applies any permitted tail repair, and
synchronises what remains — so the durable boundary on startup is the end of the
validated prefix, and a reader may begin from there.

## 3. Read visibility

Ordinary financial reads **refuse** while decisions are applied but
unsynchronised. A balance from that window could be contradicted by a crash, and
returning it with a caveat nobody sees would be worse than refusing. The window
is bounded by the batch policy; `watermarks()`, `batchStats()` and the immutable
market configuration stay available throughout.

The alternative — a second full copy of exchange state purely to serve reads —
was rejected as costing far more than a bounded wait is worth here.

## 4. Idempotency

| situation | behaviour |
|---|---|
| identical retry while the original is parked | attaches to the same pending completion |
| different command, same key | conflict |
| completed durable outcome | immutable, shared transaction object |
| cached duplicate | appends no record, consumes no identifier |
| admitted business rejection | completed only after its covering barrier succeeds |
| pre-admission refusal | key released and reusable |

## 5. Failure handling

Seven situations, kept distinct because a caller needs to tell them apart:

1. **Before a command's append began** — nothing recorded, nothing applied.
2. **Partial or failed append** — the writer latches shut; the tail is a
   repairable partial frame.
3. **Complete append, uncertain durability** — reported as
   `DURABILITY_UNKNOWN`, which is explicitly *not* "did not happen".
4. **Private application failure** — durable record, memory does not reflect it;
   recovery rebuilds from the log.
5. **Failed synchronisation covering several parked decisions** — every one of
   them is settled as uncertain. **The batch is not assumed to have
   disappeared**: a failed fsync may have persisted some, all or none of it.
6. **Synchronised and published** — acknowledged.
7. **Queued but not begun** — settled as not executed.

After a fail-stop: authoritative execution stops, ordinary reads are blocked,
diagnostics remain, every parked and queued caller is settled, and **no rollback
is claimed**. Shutdown does not retry a barrier whose outcome is already
unknown — retrying cannot establish anything.

**No promise is made that every previously unacknowledged key is recovered.** A
key absent from the surviving log executes as a new attempt, and the crash tests
report exactly how many did.

## 6. Three bugs the tests found

**A decision that failed during its own append never settled its caller.** It
was not in the parked list — the failure happened before it got there — so its
promise waited forever. Five suites hung rather than failed, which is how it
surfaced.

**A parked batch could be left unflushed.** The flush check ran only on the
parked path, so when the last queued command settled immediately (an internal
failure parks nothing) the drain fell through to its exit and left an earlier
batch applied but unacknowledged until some later submission arrived.

**Batch age was measured with `Date.now()`, whose resolution is one
millisecond** — the default threshold. A batch beginning late in a tick saw the
clock turn over microseconds later and flushed almost immediately: measured
batches came out at three to five decisions with 38 of 41 flushes attributed to
age, which was an artefact of the clock rather than the policy. With a monotonic
clock the same workload reaches a mean of 10.6 decisions per barrier at 1 ms,
and 26.8 at 5 ms.

## 7. What it costs and buys

Full figures in `docs/BENCHMARKS.md` Part 7. On the mixed pipelined workload:

| configuration | accepted txn/s | mean batch | latency p50 |
|---|---|---|---|
| per-decision (Stage D) | 2,305 | 1.0 | 313.8 ms |
| group, max 1 | 1,970 (**0.85×**) | 1.0 | 330.9 ms |
| group, max 8 | 7,111 (3.1×) | 8.0 | 97.0 ms |
| group, max 32 | 11,641 (5.0×) | 28.0 | 61.3 ms |
| group, max 64 | **12,185 (5.3×)** | 33.0 | 55.7 ms |

**A batch cap of 1 is slower than per-decision**, not equal to it: one barrier
per decision either way, plus the parking, phase and publication machinery. An
earlier run reported 1.1× here and 8.8× at the top, but that run counted cached
retries as fresh executions and excluded the per-decision barrier count
entirely; the figures above are from the corrected harness.

**Submission shape decides whether batching helps at all.** Sequential
submission is marginally *slower* under group commit (2,732 against 2,950),
because a lone command flushes at a batch of one and pays the batching machinery
for nothing. Concurrency is what fills a batch: 2.2× with eight submitters, 4.2×
pipelined.

**Achieved batch size is well below the configured maximum.** At a cap of 64 the
mean is 21.5 and the largest observed is 45, because the suggested 1 ms age
threshold binds first at roughly 70 µs of construction per decision. The
configured maximum is reported alongside what was actually achieved, never
instead of it.

## 8. Limitations

- Process-crash tests demonstrate behaviour under *process* failure. They do not
  demonstrate physical power-loss durability.
- This container's filesystem is mounted `nobarrier`, so fsync issues no device
  cache flush here. That is a limitation of **this storage configuration**, not
  a complete characterisation of device-cache behaviour, and the measured fsync
  latency is **not** a universal hardware lower bound.
- The Stage E proposal predicted 8,000–20,000 transactions/s at a cap of 32.
  The measured 13,122 falls inside that range, but it was a hypothesis stated
  before measuring, not an acceptance condition.
- Recovery still replays the full log in memory. Next: `docs/STAGE_F_SNAPSHOTS_PROPOSAL.md`.
