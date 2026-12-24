# Stage D — write-ahead log: proposal

**Status: proposal only. Nothing in this document is implemented.** It exists so
the design can be challenged before any code is written, per the agreed order:
design → challenge → approval → implement → test → self-review → independent
review.

---

## 1. The problem Stage D solves

After Stage C the exchange is correct, ordered, bounded and idempotent against
retried requests — and loses everything on restart. Stage A holds state in
memory; the Stage C queue, promises and idempotency registry are process memory
too. A crash does not degrade the exchange, it ends it.

Stage B made PostgreSQL authoritative and showed that works, at a measured cost:
433 commands/s sequential, and concurrency bought nothing because the global
serialization gate limited group-commit opportunity among writers
(`docs/BENCHMARKS.md` Part 4). The question Stage D asks is whether a local
append-only log can provide the same durability at a cost closer to the
in-memory engine's.

## 2. What to log: commands, not state

**Proposal: log the validated command (logical/redo logging), not the resulting
state changes.**

This is sound only if the engine is deterministic, so that replaying the same
commands from the same starting state reproduces the same state exactly. That is
not assumed — it is verified. Three independent engines fed an identical
sequence of 3,000 commands produced an identical outcome log, identical account
and store fingerprints and identical counters, and the mutation path contains no
clock, no randomness and no unordered iteration. Order ids, trade ids and
transaction sequence numbers all come from the counters row, which is itself
part of the replayed state.

| | Command log | State-delta log |
|---|---|---|
| Record size | ~102 bytes, fixed shape | grows with fills — a sweep touches many orders and balances |
| Correctness requires | determinism (verified) | nothing extra |
| Replay cost | re-runs matching (~7–8 µs/command) | applies deltas, cheaper |
| Bug exposure | a matching bug replays identically — the log is *intent*, so a fixed engine produces corrected state | a delta log bakes the buggy result in permanently |

**Recommendation: the command log.** The deciding reason is the last row, not the
size: a logical log records what the client asked for, so a corrected engine
replays it correctly, whereas a physical log preserves whatever the engine did
wrong. **The cost** is that replay re-runs matching, so recovery time scales with
the matching cost of the whole log — which is why §5 pairs it with snapshots, and
why determinism must be re-verified by test on every change to the engine, not
just once here.

## 3. Where the fsync goes, and why batching is not optional

Write-ahead means: append the record and `fsync` **before** applying the command.
Measured on this container, with a 102-byte record:

| Records per fsync | fsync latency (median) | Implied ceiling |
|---|---|---|
| 1 | 121 µs | 8,257 commands/s |
| 8 | 141 µs | 56,673 commands/s |
| 32 | 177 µs | 181,323 commands/s |
| 128 | 284 µs | 451,402 commands/s |
| 512 | 560 µs | 914,047 commands/s |
| none (page cache, **not durable**) | — | 2,509,152 appends/s |

The engine runs at 7–8 µs/command, so roughly 60,000–80,000 commands/s
(`docs/BENCHMARKS.md` Part 5). Reading the table against that figure:

- **One fsync per command caps the system at 8,257/s — about 8× below the
  engine.** Durability, not matching, would be the bottleneck.
- **At a batch of 32 the ceiling returns to 181,000/s, above the engine.** The
  bottleneck moves back to matching, where it belongs.

So group commit is a requirement, not an optimisation. fsync latency grows
sub-linearly with batch size (121 → 560 µs for 1 → 512 records), which is the
whole reason batching wins.

**Caveat that must not be dropped: these are container-filesystem figures.** An
overlay filesystem in a VM may not issue a true device barrier, so 121 µs is an
optimistic floor. On hardware with a real barrier, fsync is commonly 0.5–10 ms,
which puts the per-command ceiling at 100–2,000/s and makes group commit more
necessary, not less. **Treat the table as evidence for the shape of the curve,
not as a throughput prediction.**

## 4. Where it fits in the Stage C pipeline

The batch boundary the log needs already exists. The Stage C consumer drains in
batches between its macrotask yields, so the fsync boundary is the batch
boundary:

```
#drain():
    take up to K commands from the ring queue        ← K is already `yieldEvery`
    append K records to the log
    fsync                                            ← ONE barrier for K commands
    for each of the K: engine.execute(command)        ← apply only after the barrier
    settle the K promises
    yield (setImmediate)
```

Three consequences worth stating plainly before implementation:

1. **A caller's latency gains one fsync**, paid once per batch rather than per
   command. Under light load a batch is one command, so a lone submission pays
   the full barrier — the sequential case gets slower, the loaded case does not.
2. **A command logged but not applied before a crash is applied during replay.**
   This is correct: the caller was never told it was accepted, because the
   response is sent after apply. The logged record is the intent, and honouring
   it is what the log is for.
3. **The idempotency key must be in the log record**, otherwise restart-safe
   idempotency is still impossible — the registry would be empty after recovery
   and a client's retry would place a second order. Replaying the log rebuilds
   the registry alongside the state. This is the gap Stage C explicitly does not
   close, and the only reason it can be closed here.

## 5. Recovery, and why snapshots come with it

```
open the newest valid snapshot (or an empty engine)
replay every log record after the snapshot's sequence number
    - re-validate each record
    - apply through the same engine path as live execution
    - rebuild the idempotency registry from the keys in the records
stop at the first torn or corrupt record; discard it and everything after
verify the 10 Stage A invariants before accepting traffic
```

**Torn records.** A crash mid-write leaves a partial record. Each record
therefore needs a length prefix and a checksum, and recovery must stop at the
first failure rather than skipping it — a gap in the middle of the log is not
recoverable state, and continuing past it would silently invent an exchange that
never existed.

**Why snapshots are part of this stage and not a later one.** Replay re-runs
matching at 7–8 µs/command, so a log of 100 million commands takes 12–13 minutes
to replay. Without periodic snapshots, recovery time grows without bound, and a
durability design whose recovery is unbounded has only moved the outage rather
than removed it. A snapshot is the engine's state plus the counters plus the
registry, written at a known sequence number; the log before it can then be
retired.

## 6. What happens to the PostgreSQL baseline

Two authoritative stores would be a correctness problem, not a redundancy
benefit: nothing would define which one is right when they disagree.

| Option | What it means | Cost |
|---|---|---|
| **(a) WAL authoritative, PostgreSQL becomes the read model** | The log is the source of truth; PostgreSQL is fed asynchronously from it and serves queries and reporting | Reads become eventually consistent; a read-model projector has to be written and its lag monitored |
| (b) PostgreSQL stays authoritative | The WAL is redundant | Keeps the measured 433 commands/s ceiling and the gate that made concurrency worthless |
| (c) Both authoritative | — | Rejected: undefined on disagreement |

**Recommendation: (a).** It is the only option that makes the Stage C engine rate
reachable, and it matches the intended end-state architecture (WAL plus a CQRS
read model). **The cost is real and should be stated to any interviewer:** reads
served from the projection are stale by the projector's lag, so anything that
must be read-your-writes — a client's own order status immediately after
submission — has to be served from the engine's in-memory state, not from
PostgreSQL. Stage B is not wasted under (a): its schema, its exact-numeric
handling and its differential tests become the read model's foundation.

## 7. Scope

**In scope for Stage D:** record format with length prefix and checksum, the
append-and-fsync path, group commit at the existing batch boundary, recovery
with torn-record detection, snapshots, the idempotency key in the record, and
replay-determinism tests.

**Out of scope:** the CQRS projector, HTTP, the frontend, replication, multiple
markets, and any change to the matching algorithm.

## 8. What must be decided before implementation starts

1. Record encoding — JSON lines are debuggable and were measured here; a binary
   framing is smaller but needs its own tests.
2. Snapshot cadence — by record count, by log size, or by time.
3. Whether `K` for group commit stays tied to `yieldEvery` or becomes its own
   setting, since one governs responsiveness and the other durability latency.
4. Whether recovery refuses to start or starts read-only when invariants fail
   after replay.
5. What the benchmark must show for Stage D to be accepted — stated as predictions
   *before* measuring, so the result can contradict them.
