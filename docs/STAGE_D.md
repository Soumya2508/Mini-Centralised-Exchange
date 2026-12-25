# Stage D — per-decision durable write-ahead log

Commits: `5b84650` (D1 foundation) · `9a0bb1b` (D2 integration) · `1366688` (D3 verification)
Tests: 710 passing, 0 skipped. Format: `docs/WAL_FORMAT.md`. Benchmarks: Part 6 of `docs/BENCHMARKS.md`.

**Resolved-result logging.** A record carries the *decided outcome*, so recovery
applies recorded results and never re-runs matching. The matching algorithm is
untouched by this stage.

---

## 1. Why resolved results rather than commands

Stage C's proposal recommended logging commands and replaying them, on the
grounds that a corrected engine would then replay a logged intent correctly.
**For a financial system that is the defect, not the feature**, and review 14
rejected it:

- Determinism under one engine version says nothing about compatibility across
  versions. Verified determinism (three engines, 3,000 identical commands,
  identical fingerprints) establishes that *this* build is deterministic, not
  that next year's build reproduces this one's results.
- Recovery must preserve acknowledged trades, balances and identifiers — not
  recalculate them under whatever matching rules happen to be deployed when the
  log is replayed.
- Fixing a matching bug must not silently rewrite historical transactions.
- A CQRS projector has to apply resolved financial changes without running a
  matching engine at all.
- Stage A already separated planning from application and already produces
  `ResolvedTransaction`, so the result was there to be logged.

The cost, accepted and measured: records are larger. A single-maker execution is
1,312 bytes against the 102-byte command probe — roughly 13×.

## 2. The durability boundary

The seam already existed; D2 exposed it. `decide()` plans, validates and stages
without mutating anything; `applyPrepared()` performs the irreversible commit.

```
Admitted command
   │ decide: plan, validate, prepare          ← reversible, nothing has moved
   │ encode the resolved decision
   │ append the complete frame                 ← appended
   │ await fsync                               ← durable
   │ apply the prepared transaction            ← applied
   │ complete the idempotency entry
   └ resolve the waiting submission            ← acknowledged
```

Verified equivalent to the old single-step `execute()` across 800 commands —
identical outcome sequence, state fingerprints and counters — with every
decision checked non-mutating before apply. A prepared handle is single-use and
engine-bound: replaying one would re-apply absolute balances that are no longer
current, and a foreign one would commit another engine's staged tokens.

`fsync` is awaited asynchronously rather than called synchronously, because a
synchronous barrier holds the event loop for its whole duration — 234 µs here,
and milliseconds on hardware with a real barrier — which is exactly the
starvation Stage C removed. Exclusive writer ownership is held across the await
because this is the only consumer: further submissions queue, none executes.

## 3. Rejections are decisions

A deterministic business rejection is recorded and fsynced before it is
returned. Without that, a restart would lose it and a retry under the same key
could succeed against later state.

Verified: an underfunded order stays rejected under its original key after the
account is generously funded, while the same command under a *new* key
succeeds. A rejection advances no financial identifier.

**Not recorded as decisions:** pre-admission refusals (invalid, queue-full,
registry-full, shutting-down, conflict) decided nothing, and internal failures
or fail-stops have unknown effect — writing either as a completed business
decision would be a lie.

## 4. Recovery

```
take exclusive ownership (fail closed if held)
read and sequence-check every frame
genesis defines the market; refuse a log written for a different one
replay: re-stage each recorded result through prepare(), then apply
restore the idempotency registry from the records
verify the integrated invariants
only then accept commands
```

Re-staging through the same `prepare()` the live path uses means every component
check still applies — conservation, the quantity identity, the book's
two-directional resting check — while matching is never re-run. Counter
progression is checked for free, since `prepare` refuses a transaction whose
counters do not match.

Invariants are verified **before** admission: a log can replay without error and
still describe an inconsistent exchange, and finding that out after accepting
orders would be too late.

**Recovery refuses rather than guesses.** A different market, a second genesis,
a sequence gap, one key naming two decisions, or any complete-but-wrong frame
all fail closed with the log left byte-identical and ownership released.

## 5. What a crash leaves behind

Eight boundaries, each tested with a child process SIGKILLed there. At every
one: the log scans clean or torn-tail, **never corrupt**; recovered state
reflects the log exactly — the decision is either absent or complete, never
half-applied; and a retry under the same key never executes twice.

| killed at | record present? | recovered state |
|---|---|---|
| before append | no | nothing happened; a retry is a first attempt |
| after append, before fsync | **yes, on this filesystem** | applied; a retry is served as a duplicate |
| after fsync, before apply | yes | applied by recovery |
| during apply (accounts / store / book) | yes | applied completely by recovery |
| after apply, before response | yes | applied; caller never knew |
| after response | yes | applied |

The second row is the case review 14 §11.4 asks to document: **a complete valid
record can survive even though the caller never received an fsync
acknowledgement.** That is safe because the idempotency key makes the retry a
duplicate, and it is asserted in a test rather than assumed.

A killed process cannot release its lock. The design refuses to remove a lock
that merely looks stale — a pid is not proof of liveness — so startup fails
closed and an operator must confirm no process is running and remove it by hand.
The crash tests perform exactly that procedure, having observed the SIGKILL
themselves.

## 6. What it costs

| | accepted transactions/s | service p50 |
|---|---|---|
| direct Stage A | 29,990 | 19.95 µs |
| Stage C queued, non-durable | 31,436 | 13.77 µs |
| **Stage D per-decision durable** | **1,628** | **413.70 µs** |

**Durability costs 19.3×**, at 2.0 MB/s of log. Components measured directly,
not inferred: fsync 234 µs (**82.2%** of the summed per-decision cost), engine
plan and prepare 25.6 µs, apply 1.8 µs, encode 9.3 µs, append 11.8 µs, checksum
0.67 µs.

That distribution is the whole argument for Stage E: everything except the
barrier is already cheap.

## 7. The limitation that matters most

**These figures cannot demonstrate power-loss durability, and this is now
measured rather than suspected.** The benchmark records the mount options, and
this container's filesystem is mounted **`nobarrier`** — fsync does not issue a
device cache flush at all. The 234 µs is therefore a floor.

A process-kill test does not close that gap either: SIGKILL destroys the process
but leaves the kernel's page cache intact, so bytes written and not yet fsynced
still reach the file. A power cut does not behave that way. What the crash tests
establish is correct behaviour under *process* failure; what they do not
establish is device-level durability.

## 8. Out of scope

No group commit, no speculative multi-command planning, no snapshots, no
compaction, no CQRS projector, no HTTP, no frontend. These are later stages, not
removed requirements. Recovery replays the full log; without snapshots, recovery
time grows with the log, which is why snapshots have their own checkpoint after
this one.

Next: `docs/STAGE_E_GROUP_COMMIT_PROPOSAL.md`.
