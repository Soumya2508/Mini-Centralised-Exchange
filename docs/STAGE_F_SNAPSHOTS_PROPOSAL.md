# Stage F — basic snapshots and improved recovery: proposal

**Status: proposal only. Nothing here is implemented.**

---

## 1. The measurement that motivates it

Recovery replays the full log, in memory. Measured on this container:

| decisions | log size | recovery | per decision | heap |
|---|---|---|---|---|
| 2,008 | 2.1 MB | 180 ms | 90 µs | 20 MB |
| 8,008 | 8.3 MB | 602 ms | 75 µs | 55 MB |
| 20,008 | 16.9 MB | 927 ms | 46 µs | 59 MB |
| 40,008 | 25.6 MB | 1,399 ms | 35 µs | 70 MB |

Linear in the number of decisions, with the per-decision cost *improving* as
fixed costs amortise. Extrapolating at 35 µs: **one million decisions is about
35 seconds of recovery, ten million about six minutes** — and Stage E can
produce 16,000 decisions a second, so ten million is roughly ten minutes of
trading at full rate.

Two distinct problems follow, and they need different fixes:

1. **Recovery time grows without bound.** A durability design whose recovery is
   unbounded has moved the outage rather than removed it. → snapshots.
2. **The whole log is read into memory at once.** `scanLog` does a single
   `readFileSync`, so a 1 GB log needs 1 GB of buffer before anything is
   validated. → incremental scanning.

Snapshots alone do not fix the second: the records *after* the snapshot still
have to be read, and a long gap between snapshots is exactly when that tail is
large.

## 2. What a snapshot contains

Everything recovery would otherwise rebuild by replaying:

- the validated market (so a snapshot cannot be loaded under a different one);
- every account balance, available and locked, and every asset's supply;
- every order record, including terminal ones that later records may reference;
- the resting book, or enough to reconstruct it from the order records;
- the three counters;
- the retained idempotency decisions — scoped key, canonical identity and
  outcome — because dropping them would re-enable duplicate execution, exactly
  as review 15 required of the recovered registry;
- the `decisionSeq` the snapshot is **as of**, and the matching WAL byte offset.

## 3. When a snapshot may be taken

**Only at a published boundary.** Under group commit, memory between an append
and its covering barrier is speculative, and a snapshot of that state would
record something a crash could contradict — then be trusted on the next startup.
The snapshot's `decisionSeq` must equal `publishedSeq`, with no parked decisions
outstanding.

This is the single most important constraint in the design, and it falls out of
Stage E's watermarks rather than needing new machinery.

## 4. Writing one atomically

A half-written snapshot that recovery mistakes for a complete one is worse than
no snapshot at all, so:

```
write  snapshots/<decisionSeq>.tmp      (framed and checksummed as the WAL is)
fsync  the temp file
rename to snapshots/<decisionSeq>.snap  (atomic within a directory)
fsync  the directory                    (so the NAME is durable)
```

Rename is atomic on POSIX, so a crash leaves either the old snapshot or the new
one, never a partial file. The same framing, magic, version and CRC as
`docs/WAL_FORMAT.md` — a snapshot is a different payload, not a different
format, and reusing the framing means its corruption handling is already
written and tested.

**Recovery must never trust a snapshot it cannot verify.** A failed checksum,
an unsupported version or a market mismatch means falling back to the previous
snapshot, or to a full replay. That fallback is the reason snapshots can be
treated as an optimisation rather than as authoritative state: **the WAL remains
the source of truth**.

## 5. Recovery with snapshots

```
take exclusive ownership
find the newest snapshot that verifies
load it; its decisionSeq is the replay start
scan the WAL incrementally from the snapshot's offset
  - validate each frame, as now
  - validate each record's semantics and identifier progression, as now
  - apply the recorded results
synchronise the retained prefix        ← Stage D closure, unchanged
verify the integrated invariants
accept traffic
```

Bounded by the snapshot interval rather than by all of history.

**Incremental scanning** replaces the single `readFileSync` with a bounded
read-ahead buffer: read a chunk, decode whole frames from it, carry the partial
frame at its end into the next chunk. The torn-tail and corruption rules are
unchanged — the distinction is per frame, not per file — but the buffer is
bounded by the largest frame (8 MiB) plus the chunk size, instead of by the log.

## 6. WAL retirement — what must not be broken

Once a snapshot covers decision *N*, records at or below *N* are no longer
needed **for recovery**. They may still be needed by others:

- the future CQRS projector consumes records up to the durable boundary, and
  must not have records it has not yet projected removed beneath it;
- a read-model rebuild from scratch needs whatever range that rebuild starts
  from.

**Recommendation: do not retire any WAL in Stage F.** Implement snapshots and
incremental scanning, measure them, and leave retirement until the projector
exists and can report its own consumed offset. **The cost** is that the log
keeps growing — at 16,000 decisions/s and ~850 bytes a decision that is roughly
13 MB/s, so disk, not recovery time, becomes the practical limit. That is a
limitation worth stating plainly rather than designing around prematurely: a
retirement policy built before the projector exists would be guessing at the
constraint it has to satisfy.

## 7. Cadence

**Recommendation: by decision count, every 100,000 decisions**, which at the
measured 35 µs bounds post-snapshot replay at roughly 3.5 seconds. **The cost**
is one snapshot per 100,000 decisions; snapshot size grows with the number of
accounts and live orders rather than with history, so it is bounded by the
exchange's size, not its age.

Rejected alternatives, with reasons: *by time* makes the replay bound depend on
the arrival rate, so a quiet period wastes snapshots and a burst leaves a long
tail; *by log bytes* is closer but still indirect, since record size varies by
an order of magnitude between a rejection and a 64-maker sweep.

## 8. Predictions, stated before measuring

1. Recovery becomes roughly constant in log length and linear in the
   post-snapshot tail: under 4 s at a 100,000-decision interval, regardless of
   total history.
2. Snapshot write cost is dominated by its own fsync, so it should resemble one
   large batch commit — a few milliseconds plus serialization.
3. Incremental scanning makes peak recovery memory roughly independent of log
   size, bounded by the state itself plus the read buffer.
4. Steady-state throughput is unchanged, because snapshots happen between
   batches and not on the decision path. A measurable throughput drop would mean
   a snapshot is blocking the consumer, which is a defect rather than a cost.

## 9. Scope

**In:** snapshot format and atomic write, snapshot-aware recovery, incremental
WAL scanning, verification against full-replay recovery for identical state, and
benchmarks of recovery time against log length.

**Out:** WAL retirement and compaction, the CQRS projector, PostgreSQL
projection, HTTP, authentication, rate limiting, WebSocket, frontend, Docker.
These remain planned stages.
