# Backend closure — Review 19, Part 1

Everything below was reproduced as a failing observation **before** being
corrected. Each item records what was wrong, how it was shown to be wrong, and
what the correction actually establishes — which is not always as much as the
correction might suggest.

---

## 1.1 An uncertain outcome was reported as a dead writer

### What was wrong

`categoriseOutcome` decided the HTTP error category from a submission's status
and code. It tested for `DURABILITY_UNKNOWN` under `case "rejected":`.

`DURABILITY_UNKNOWN` never arrives under `rejected`. The bus declares it on the
**poisoned** outcome:

```ts
readonly code: "ENGINE_POISONED" | "ENGINE_THREW" | "DURABILITY_UNKNOWN";
```

and constructs it at three sites, all with `status: "poisoned" as const`. So
the branch was unreachable, and every uncertain outcome fell through to the
generic `poisoned` category.

### How it was shown

By inspection first, then over real HTTP with an injected WAL synchronisation
failure — a funded account, `armWalFault({ kind: "fsync-error" })`, and one
`POST /api/orders`:

```
HTTP 500 poisoned/DURABILITY_UNKNOWN retryable=false sameKey=undefined
```

The engine reported the right code. The HTTP layer told the client the
exchange had fail-stopped and the request was not retryable — for a decision
that had been appended and applied and may well have reached the disk. A
client following that advice loses the trade.

### The correction

Categorisation is now typed on the outcome itself and exhaustive, so a new
variant fails to compile rather than falling into a default:

```ts
case "poisoned":
  return outcome.code === "DURABILITY_UNKNOWN" ? "durability-unknown" : "poisoned";
```

Two distinctions the review asked for are now made explicitly.

**An admitted request whose outcome is uncertain, versus a request refused
against an already-poisoned writer.** The first is `durability-unknown`: it may
have committed. The second never reached the log, so nothing about it is
uncertain; it stays `poisoned`, not retryable, with no recovery guidance. A
regression drives both in one run: the first request's fsync fails and returns
`durability-unknown`, the second arrives at a writer that is already dead and
returns `poisoned`.

**Keyed versus unkeyed.** Safe recovery through the same idempotency key is
claimed *only* when the original request supplied one:

| original request | `retryWithSameIdempotencyKey` | guidance |
|:--|:--|:--|
| supplied a key | `true` | retry the identical request with the same key |
| supplied no key | `false` | read back orders and balances first; retrying may execute it twice |

The unkeyed case is not told to retry. There is no safe blind retry of an
uncertain mutation, and saying otherwise would invite duplicates.

---

## 1.2 Maintenance ownership was not reestablished after a database failure

### What was wrong

The projector's maintenance lease is a **shared advisory lock held on a
dedicated session**. Stopping PostgreSQL destroys that session, and an advisory
lock dies with its session.

The worker's recovery path re-read and re-verified the cursor. It did not touch
the lease. So after an outage the cursor could be perfectly correct while the
exclusion guarantee around it was simply gone — and a rebuild could take the
exclusive lock and drop the schema underneath a projector that believed it
still owned the read model.

### How it was shown

The outage experiment (`npm run experiment:outage`) stops a real PostgreSQL
server with `pg_ctl stop`. With ownership detection added, the instrumentation
fires during the outage:

```
{"event":"maintenance-ownership-lost","note":"the lease session died with the
  database connection; reacquiring before resuming"}      × 4
```

Four times. The lease was genuinely dead, and before this correction the worker
resumed without noticing.

### The correction

Ownership is checked **before** state, because re-verifying a cursor under no
exclusion establishes nothing:

```ts
if (!(await this.#projector.ownershipIntact())) {
  this.#stats.ownershipReacquisitions += 1;
  this.#options.onOwnershipLost?.();
  await this.#projector.reacquireOwnership();
}
await this.#projector.resynchronise();   // only now is this meaningful
```

`ownershipIntact()` does not merely check a flag: it queries `pg_locks` for a
granted shared advisory lock held by *this backend*, so a session that was
reset quietly is caught as well as one that broke loudly. `reacquireOwnership`
releases the dead lease first — destroying its unusable connection rather than
returning it to the pool — and acquires a fresh one. A transient failure now
also routes through this path, since the connection that died may have been the
lease's.

Three further defects were found in the lease while doing this:

1. **Release set `statement_timeout = 0` on a pooled connection.** That is not
   a reset — it leaves the connection with *no* statement timeout for whoever
   receives it next. It is now `RESET statement_timeout`, which restores the
   server's configured default. The same applies after acquisition.
2. **A connection that had errored was returned to the pool.** Its state is
   unknown; it is now destroyed with `client.release(true)`.
3. **The error handler was attached after the first query.** A connection that
   died *during* acquisition emitted an unhandled `'error'` event, which ends
   the process. The handler is now attached before any query runs.

The exclusive rebuild lease gets the same treatment: `rebuildLockStillHeld`
confirms the lock by querying `pg_locks` rather than assuming it survived.

### What the experiment establishes

After the server is restarted:

```
maintenance lock holders after recovery: 1 shared, 0 exclusive
projector holds maintenance ownership: YES
a rebuild is still excluded by that ownership: YES
projection reached decision 2303 of 2303 in 426 ms
trades projected: 2300 (expected 2300)
exact catch-up: YES
ownership reestablished: YES
```

The rebuild-exclusion probe matters more than the holder count. A row saying a
lock is held is not the same as a lock that actually excludes anything, so the
experiment attempts `acquireRebuildLock` and requires it to be refused.

During the long outage the projector exhausted its bounded retries and exited
with code 1 — the designed fail-stop. The experiment records that and restarts
it rather than reporting that it survived.

---

## 1.3 Projection authorisation was checkable in only one dimension

### What was wrong

Three separate gaps, all of the same kind: a claim was accepted because nothing
cross-checked it.

**The persisted cursor's sequence was never established.** `verifyChain` walked
the log prefix ending at the cursor's offset and compared the hash. The hash
binds the *bytes* of that prefix. It says nothing about the `decision_seq`
column stored beside it — so a cursor row recording the right offset and the
right chain alongside a wrong sequence verified perfectly, and the next batch's
range was then computed from a number nothing had confirmed.

**The announced boundary was bounded only by offset.** `assertBoundaryFitsLog`
checked `walOffset <= size`. The sequence dimension was unchecked, including
the case the review names: the same offset announced with a different sequence.
Each such boundary passes an offset bound on its own, and one of them is
necessarily wrong — one byte position in one log is reached after exactly one
number of decisions.

**The standalone projector trusted its own metadata.** It validated `--market`
against the read model's recorded market, not against the WAL's genesis record.
The WAL is authoritative for what market a history belongs to, so a first run
started with a wrong `--market` recorded that market and every later run agreed
with it.

### The corrections

`verifyChain` counts frames during the walk the hash already requires, so
establishing the sequence costs nothing extra:

```ts
const decisions = frames - 1;        // genesis is frame 1 and is not a decision
if (decisions !== expectedDecisionSeq) throw new ProjectionError(...);
```

`assertBoundaryFitsLog` now bounds both dimensions, in **O(1)**. Every frame
costs at least `FRAME_OVERHEAD` bytes and genesis occupies the first, so the
offset caps how many decisions can possibly precede it. `assertBoundaryAgrees-
WithCursor` catches the equal-offset case by comparing against what the cursor
already established — also O(1).

This was deliberate. The review is explicit that full-history hashing must not
enter every HTTP request or projection batch, so the per-batch checks are
arithmetic on two numbers, and the hashing stays in the once-per-startup path.

`main.ts` now calls `ensureReadModelMarket`, which compares against the WAL
genesis before recording, and reports an uninitialised projection (no cursor
row) distinctly from an initialised empty one (a cursor at decision 0).

### A defect the correction introduced, caught by the suite

The first version of the both-dimensions check asserted that offset and
sequence are zero together:

```ts
if ((boundary.walOffset === 0) !== (boundary.decisionSeq === 0)) throw ...
```

Only one direction holds. An empty *file* has no decisions, so offset zero
forces sequence zero. The converse is false: a log holding only its genesis
record has a non-zero offset and zero decisions, which is the normal state of
every freshly opened exchange. G1.1 failed immediately —

```
the announced boundary gives offset 261 with decision sequence 0
```

— and the check is now one-directional. Worth recording: the stronger
invariant read as obviously true and rejected every fresh exchange.

---

## 1.4 Acknowledgements carried no decision watermark

### What was wrong

A mutation response returned `transactionSeq` and nothing else a client could
compare against a projected `asOfDecisionSeq`. `transactionSeq` is a
**financial** counter: it is allocated only when a command executes, so
rejections do not advance it. The WAL decision sequence advances on every
decision, rejections included. The two therefore diverge the first time
anything is refused, and a client comparing them would judge projection
freshness by a number unrelated to it.

Demonstrated by forcing the divergence — one rejected order, then one accepted:

```
response transactionSeq=6, writer publishedSeq=7
```

### The correction

```json
"acknowledgement": {
  "refreshAfterDecisionSeq": 7,
  "refreshTargetIs": "writer-published-watermark-at-acknowledgement"
}
```

The field is labelled for what it actually is. The bus does not report a
command's own decision sequence, so this does not claim to be it: it is the
writer's published watermark sampled coherently just after acknowledgement, and
therefore a **conservative** refresh target — at or after this command's own
decision, possibly after others' too. A projection that has reached it has
certainly included this command, which is what a client needs.

The regression asserts the divergence rather than the values, so it keeps
testing the distinction rather than today's arithmetic.

---

## 1.5 A failed startup retained resources

### What was wrong

`startApp` acquired in order: WAL ownership, a boundary publisher timer, a
database pool, then the HTTP listener. A failure at any later step left every
earlier acquisition in place. With the HTTP port occupied:

```
after a failed startup, the WAL lock file exists: true
```

Ownership of the log was retained by a process that never started, so a
corrected retry on the same directory was refused — and the lock is never
removed automatically, because a live owner and a dead one look identical from
outside.

### The correction

Every acquisition is tracked and unwound on failure, each step independent so
one failing does not prevent the others. The regression asserts the consequence
that matters: after a failed startup, a corrected retry on the same directory
**succeeds**.

`shutdown()` now resolves a single shared promise, so concurrent callers await
one completion instead of racing three teardowns; the first error is re-thrown
only after everything has been released.

---

## 1.6 The demonstration runner did not evidence admission order

### What was wrong

The runner claimed to recover admission order by sorting server-issued order
identifiers:

```ts
const admitted = results.filter((s) => s.orderId !== null)
  .sort((a, b) => (a.orderId ?? 0) - (b.orderId ?? 0));
```

Order identifiers are allocated **during successful execution**. So this
ordering silently dropped every deterministic rejection (no identifier at all)
and misplaced every cached retry (carrying its original's identifier). In the
double-spend scenario, eight commands are admitted and most are refused — the
old output could show at most the one that succeeded, while describing itself
as the admission order.

Four further defects in the same file:

- **The scenario's market never reached the server.** `startApp` was called
  without it, so a scenario declaring its own tick size, lot size or decimals
  ran against the default market while the reference ran the scenario's.
  Agreement between them would have meant nothing.
- **The reference restated the domain limits as literals** instead of using
  them, so it could accept what the engine refuses and report a limits
  disagreement as an engine defect.
- **Only balances were compared** — not outcomes, trades or order states.
- **A scenario asserting nothing reported `0/0 checks passed` as a PASS.**

### The corrections

A bounded, opt-in diagnostic assigns a monotonic identifier where commands
**actually enter the queue**:

```ts
const admissionSeq = this.#admissionLog === null ? 0 : ++this.#admissionCounter;
```

Off by default, capped, and covering every admitted command — accepted,
rejected or duplicate. Each submission carries an idempotency key, which is
what ties a response back to its admission record, so the order is read off the
queue boundary rather than guessed.

Verification now:

- mirrors **deterministic rejections** into the reference, which must refuse
  them for the same reason — skipping them left the two histories out of step
  for everything after;
- does **not** re-execute cached retries in the reference, and does not count
  cached trades as new;
- **fails** on any response a correct demonstration cannot produce (validation
  error, saturated queue, uncertain or poisoned writer) rather than absorbing
  it and comparing a short history against a long one;
- compares **outcome, trade count, executed quantity and final balances**;
- takes its limits **from the domain module**;
- passes the scenario's market to `startApp`;
- reports a scenario that asserted nothing as a **failure**;
- validates and bounds scenario input, naming the offending field;
- removes its temporary directory even when `startApp` itself throws.

### Five representative runs

| run | result | what it establishes |
|:--|:--|:--|
| `matching` | PASS 25/25 | price-time priority and maker-price execution |
| `concurrency` | PASS 23/23 | admission order from real identifiers: `alice@6 -> carol@7 -> dave@8` |
| `double-spend` | PASS 5/5 | all 8 admissions shown, not only the one that executed |
| `matching-changed` (changed input) | PASS 22/22 | a different market — 6 base decimals, 4 quote decimals, a 100.0000 tick, a 0.010000 lot — reaches the server; its output renders 6-decimal quantities |
| `matching-wrong` (deliberate incorrect assertion) | **FAIL 23/25**, exit code 1 | verification detects a wrong trade count and traded quantity |

Two further guards, checked directly: a scenario with no expectations and no
reference verification reports `FAIL: the scenario asserted nothing`, and an
unknown user is refused with `invalid scenario:
groups[0].commands[0].user "mallory" is not a demo user`.

---

## 1.7 Benchmark labels overstated what was measured

Three corrections, all to claims rather than to figures. The figures are
unchanged; what they are said to establish is not.

**34.1% is an observation, not a cost.** It was reported as what "an
independent projector costs". It is now stated as what was *observed* between
scenarios 1 and 3 on this machine, at this concurrency, with this batch size
and workload — explicitly not a general cost of out-of-process projection, and
explicitly not predictive of a host with more cores or separate devices.

**The mechanism was not measured.** The text attributed the reduction to
"shared CPU and one disk". This experiment recorded throughput, latency and
per-process CPU seconds. It did not record device utilisation, run-queue depth,
scheduler wait, or throughput with the projector pinned to a separate core or
device — the measurements that would distinguish CPU contention from I/O
contention. The reduction was observed; its mechanism is unestablished.

**CPU consumption is not a bottleneck.** "The projector spends more CPU than
the writer — 0.41 s against 0.16 s" is measured and stands. The inference drawn
from it does not: a process can consume more CPU without being what limits
another's throughput, and nothing here shows either core was saturated or that
the writer ever waited to be scheduled.

In the harness itself:

- The ready signal is emitted from **inside** the worker, after its lease is
  held and its cursor verified, and says so explicitly. It was previously
  written before `run()` was even called, so a timed window could begin during
  startup.
- `waitReady` now distinguishes "still starting" from "already dead": child
  exit code and signal are recorded, a spawn error is recorded, and readiness
  without a held lease or an initialised cursor is an error.
- A run reporting failures, or not reaching the announced boundary, is declared
  **INVALID** and exits nonzero, rather than printing quotable numbers with a
  failure count in a column.
- The HTTP configurations state that no projector is running; they do not claim
  an active one.
