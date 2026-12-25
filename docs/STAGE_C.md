# Stage C — single-writer command bus

Commit: see `git log --format='%h %s' --grep='Stage C'`
Tests: 653 passing, 0 skipped. Benchmarks: `bench/results/queue-*.json`

Stage C puts an asynchronous submission layer in front of the verified
Stage A engine. **The matching algorithm is untouched.** What this stage adds
is explicit ordering, admission control, bounded queueing and idempotent
submission — nothing about how orders match.

---

## 1. The problem

Stage A exposes a synchronous `execute(raw)`. That is correct but unusable from
anything concurrent: every caller would hold the engine directly, there would be
no defined order between callers, nothing would stop an unbounded backlog, and a
client that retried after a dropped connection would place the order twice.

Four requirements follow, and they are the whole of Stage C:

| Requirement | Why it cannot be left to the caller |
|---|---|
| One writer, one order | Two callers into a shared engine have no defined order between them, so the result is not reproducible even though the engine is deterministic. |
| Admission control | An unbounded queue converts overload into memory exhaustion and then into process death, which loses the entire exchange. |
| Idempotent submission | A client cannot tell a dropped response from a dropped request, so it must be able to retry without placing a second order. |
| A responsive process | A consumer that drains synchronously starves timers and I/O for the length of the backlog. |

## 2. Constraints that pin the design

These are what make the chosen structure the only one that fits, rather than one
of several reasonable options.

1. **The engine is synchronous and mutates in place.** No two commands can be
   interleaved inside it, so concurrency can only exist *around* it.
2. **The engine is a single writer by construction.** No submitter count can
   raise the rate at which commands match. Concurrency buys queue depth only.
3. **The process is single-threaded.** "Concurrent submitters" are logical
   senders interleaving on one event loop, not cores.
4. **Nothing is durable.** The queue, the promises and the registry are process
   memory. A restart loses them *and the entire exchange state with them*.
5. **The engine is deterministic.** Verified empirically: three independent
   engines fed 3,000 identical commands produced an identical outcome log,
   identical state fingerprints and identical counters, and the source contains
   no clock, no randomness and no unordered iteration in the mutation path.
   This is what Stage D's recovery design rests on (§7).

Constraint 4 is the one most easily forgotten. Idempotency here protects against
a *retried request*, not against a *restart*. Anything stronger would be a
promise the architecture cannot keep.

## 3. Structure

```
submit(request)
  │
  ├─ validate ──────────────── invalid            (nothing allocated, key released)
  ├─ poisoned? ─────────────── poisoned
  ├─ shutting down? ────────── shutting-down      (completed keys still resolve)
  ├─ registry lookup ───┬───── completed → the original frozen outcome
  │                     └───── in flight  → attach as a waiter
  ├─ registry full? ───────── registry-full       (existing keys still resolve)
  └─ queue.push ───────┬───── queue-full          (key released)
                       └───── admitted → scheduleDrain()

  … one macrotask later …

#drain()  ← exactly one consumer
  while queue not empty:
      engine.execute(command)     ← synchronous, nothing awaited inside
      settle the promise and any attached waiters
      every `yieldEvery` commands: await setImmediate
```

**Why a ring buffer.** `Array.shift()` is O(n) in V8, so a queue drained while
being filled would do quadratic work for no reason. A ring moves nothing.
Capacity is fixed because admission control needs a hard limit, and a growing
queue has none to enforce.

**Why canonical identity rather than a hash.** Identity is built field by field
from the *validated* command in a fixed order, so JSON property order and
numeric formatting cannot make two equivalent submissions look like a conflict.
The representation is already small and bounded, so hashing would add collision
risk and buy nothing.

**Why keys are scoped.** `scopeKey(domain, userId, key)` joins with `\u0000`,
which is outside the legal key alphabet, so no legal key can forge another
scope. Two users may use the same textual key; an administrative credit and a
trading command may too.

**Why commands are rebuilt, not deep-copied.** A queued command is reconstructed
from the validated command. Reconstruction is provably complete — anything not
in the validated command cannot survive into execution — and the engine
re-validates what it receives anyway, so the queue cannot smuggle anything past
it. Mutating the caller's object after admission changes nothing (test Q16).

## 4. Outcomes

Nine distinguishable shapes. Only the four that follow admission are cached:

| Outcome | Admitted? | Cached? |
|---|---|---|
| `accepted` | yes | yes |
| `rejected` (business) | yes | **yes** |
| `internal` | yes | yes |
| `poisoned` | yes | yes |
| `invalid`, `queue-full`, `registry-full`, `shutting-down`, `idempotency-conflict` | no | no — key released |

A pre-admission refusal allocated nothing and is not a decision worth replaying.

An admitted **business rejection is cached**, which is the one choice here that
looks wrong at first. Funding the account afterwards must not turn a retry under
the same key into a successful placement — the key names one attempt, and that
attempt was decided. A genuinely new attempt needs a new key (test Q12).

**Nothing is ever evicted from the registry.** When it is full, *new* keys are
refused while existing keys stay resolvable. Evicting while still claiming
deduplication would be a lie the caller cannot detect.

## 4a. Closure corrections (review 14)

Six findings, each reproduced before being changed. Three were worse than
reported.

**A throwing observer took the exchange down.** Telemetry ran between the
engine call and settlement, so an exception left the promise unsettled and its
registry entry in flight *while the authoritative state change stood* — and it
killed the consumer permanently and escaped as an unhandled rejection. Settling
now happens first and the observer is contained, with failures counted in
`stats.observerFailures`. Telemetry cannot affect the exchange.

**The engine could be reached and shared.** The bus accepted an existing engine
and the caller kept its reference: reproduced as an order allocated straight
against the engine, bypassing the queue, with `stats.executed` disagreeing with
the engine's own transaction count — and a second bus constructed over the same
engine wrote to it too. The bus now constructs its engine and never hands it
out; an engine may be adopted at most once. Mandatory before Stage D, where a
bypassing writer would mutate state that never reached the log.

**An escaped exception was treated as a recoverable internal failure.** A
returned tier-2 fault proves nothing was applied; an exception from inside the
mutation path proves nothing at all. The bus returned `ENGINE_THREW` and
carried on executing, with ordinary reads still permitted. It now fail-stops:
ordinary authoritative reads throw, further commands are refused, queued
commands are settled rather than left hanging, diagnostics stay available, and
no rollback is claimed.

**`duplicate` was false for every submission ever made**, because retries
received the original frozen outcome unchanged. Each submission now gets its
own frozen envelope with accurate metadata, sharing the *same*
`ResolvedTransaction` object — so the financial result cannot drift between an
original and its retries.

**The submission envelope was read without descriptor checks.** A getter on
`command` ran, and a getter on `idempotencyKey` ran **twice** — so a getter
returning different values could have had one key validated and another
registered. The envelope now goes through the same descriptor-based snapshot
the command already used; accessors are rejected unrun.

**Diagnostics were unbounded and mutable.** The execution log grew by one entry
per command for the life of the bus, and its entries were not frozen. It is now
opt-in (`executionLogCapacity`, default 0), bounded, and frozen. Per-duplicate
waiter arrays were replaced by one shared completion per in-flight entry:
2,000 retries of a single key now leave the registry holding one entry.

What is bounded and what is not is documented at the top of `CommandBus.ts`.
Briefly: bounded admission and a bounded key count **do not** imply a bounded
heap, because each retained key holds its outcome and an accepted outcome holds
a transaction whose size grows with the number of fills.

## 5. Two defects the tests found

Neither was found by reasoning about the code.

**The bus read `engine.market` on every submission.** A poisoned engine refuses
ordinary reads, so submitting to a poisoned bus *threw* instead of returning a
poisoned outcome. The market is now read once at construction, where the engine
is certainly usable, and a poisoned engine is refused before any read.

**Admission called the drain inline.** It ran synchronously to empty inside the
submitting call, so a burst submitted in one tick executed entirely
synchronously: the queue never held more than one entry, the yield counter reset
on every re-entry, and 2,000 commands blocked the event loop for 97 ms without
yielding once — exactly the starvation the yield policy exists to prevent. The
consumer is now scheduled on its own turn. A timer fires 33 times during the
same drain, with the queue backing up to 2,000.

That fix has a measured cost and a measured consequence, both in §6.

## 6. What it costs

Full figures and method in `docs/BENCHMARKS.md` Part 5.

- **Submission overhead**, from paired interleaving (the only method that
  separates it from this container's noise): **5.20 µs/command** sequential,
  slower in 20 of 20 pairs; **1.85 µs/command** at eight submitters, slower in
  18 of 20. So ~3.35 µs is per-command scheduling that amortises as the consumer
  drains batches, and ~1.85 µs is the bus's own work.
- **Engine service time is 7–8 µs in every configuration**, direct execution
  included. The submission layer does not slow the engine; it adds queue wait.
- **No trend across submitter counts.** Adjacent counts are indistinguishable
  and nothing improves monotonically from 1 to 64. The single separation — one
  submitter against sixteen, by under 1% — is at the edge of what this container
  resolves, and an earlier run showed no separation at all. Concurrency buys
  queue depth, not matching throughput.
- **A synchronous burst is admitted to exactly the queue capacity and no
  further** — 64, 1,024 and 8,192 executed against capacities of 64, 1,024 and
  8,192. Nothing drains while a burst is still pushing. This is the direct
  consequence of scheduling the consumer; the alternative blocked the loop for
  97 ms. A network-fed server should not produce this shape, since each request
  arrives on its own I/O callback — **an expectation to verify under a real HTTP
  front end, not something these figures establish.**
- **Queue wait is structural**: 1.07 µs at depth 1, 196 ms at depth 20,000. It
  reports how deep the queue was, which is a property of the submitting loop.

## 7. What Stage C deliberately does not do

No write-ahead log, no group commit, no recovery, no snapshots, no CQRS read
model, no HTTP, no frontend, no worker threads, no external broker.

Nothing here is durable, and **restart-safe idempotency must not be inferred
from it.** A restart loses the queue, the registry and the exchange state
together. Stage D is where that changes: see
`docs/STAGE_D_WAL_PROPOSAL.md`.
