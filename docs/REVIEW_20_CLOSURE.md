# Review 20 — final closure

Every defect below was reproduced or confirmed by observation before being
corrected. Three were found by running the system rather than reading it.

---

## 1.1 The server could not be reached inside a container

### Confirmed by inspection

```ts
const server = this.#app.listen(port, "127.0.0.1", () => {
```

Hardcoded. Inside a container that is the *container's* loopback: neither a
sibling container such as the reverse proxy nor Docker's own port publishing
can reach it. The composed deployment could never have worked.

A second, subtler one in the same path. The Host guard allowed only
`localhost` and `127.0.0.1`, and `deploy/nginx.conf`'s `/health` location set
no `proxy_set_header Host`. nginx then sends the **upstream** name, so health
checks through the proxy would have been refused with 400 while the API — which
did set the header — worked.

### Corrected

- `listen(port, host?)` with a `bindHost` option, defaulting to `127.0.0.1`.
  A native run is unchanged. Compose passes `--host 0.0.0.0`, and the
  *published* port is still bound to `127.0.0.1` on the host, so nothing
  becomes reachable off the machine.
- `--allow-host` extends the Host allowlist; Compose passes
  `--allow-host exchange`. Names are escaped, so a configured value cannot
  widen the pattern.
- The `/health` location now forwards `Host $host`.
- The projector mounts the log **read-only** (`waldata:/data:ro`).

### Verified

The read-only mount was tested rather than assumed, with a real read-only bind
mount:

```
touch: cannot touch '/tmp/ro-mount/probe': Read-only file system
{"ready":true,"cursorInitialised":true,"maintenanceLeaseHeld":true,...}
{"batch":{"decisions":6,...,"durationMs":7}}
```

Six decisions projected from a filesystem the projector genuinely cannot write
to.

`docker compose config` validates. **No container was built or started**: this
environment refuses the image registry. `docs/DOCKER_HANDOVER.md` carries the
complete verification procedure for a machine with Docker access.

---

## 1.2 Account switching raced with in-flight requests

### Confirmed by observation

With the guard removed and carol's balance read delayed so its response
arrives after the user has switched to bob:

```
showing "bob"; panel has bob's 9.95000000: false, carol's 4.95000000: true
```

Carol's balances rendered under bob's name, with no indication anything was
wrong.

### Corrected

A generation counter. Each refresh takes a number; a response applies its
results only if its number is still current. On switching, the counter is
bumped and the account-scoped panels are cleared at once, so the previous
account's data is never shown under the new name while loading.

Mutations carry their own account: `Pending` records the account that
submitted it, and both the submission and any same-key retry use that rather
than whatever is selected now. A retry that picked up the current account
would submit one user's order as another — under the original idempotency key,
which is precisely what that key exists to prevent.

The selector is disabled while a mutation is unresolved, which makes
misattribution impossible rather than merely guarded against.

Order book and recent trades are **not** cleared on a switch: they are not
account-scoped, and discarding their freshness would lose information that is
still correct.

### Verified

Verification items 17–19, and the guard was removed to confirm item 17 fails
without it.

---

## 1.3 "Never stale" was not true

In an interface that refreshes only when asked, an authoritative balance is a
**snapshot** from the moment it was read. The badge said "never stale" and the
panel repeated it.

Corrected: the badge now carries the writer's published decision and the time
it was read, with a tooltip saying it is a snapshot. The panel text says the
same. Recent trades and the status panel say it too.

The distinctions that matter are kept: a successful mutation is still separate
from a delayed projection; a failed read is still not an empty successful one;
an unknown outcome is still not a definitive failure.

---

## 2. A mismatched read model was served as valid exchange state

### Confirmed by observation

An exchange pointed at a brand-new log, attached to a database projected from
a completely different history:

```
{"consistency":"projected","asOfDecisionSeq":17,"writerPublishedDecisionSeq":5,
 "caughtUp":true,...,"orders":[{"orderId":9,...}]}
```

A writer holding 5 decisions, a projection reporting 17, declaring itself
caught up, and serving an order this exchange had never created. Nothing
errored.

### The first fix was insufficient, and measurably so

Comparing the genesis digest looked right and was not: genesis records the
**market**, so two independently created logs of the same market hash
identically.

```
/tmp/verify-wal  718a6f3826f4e30ab0ed9aaea84b25dcf64571a3b7011b62663e88396a57eaa6
/tmp/other-wal   718a6f3826f4e30ab0ed9aaea84b25dcf64571a3b7011b62663e88396a57eaa6
```

The check passed and the mismatched pair started anyway.

### Corrected

The **history chain**, which covers every decision in the prefix, so two logs
diverge at their first decision. `verifyChain` also establishes the cursor's
decision count against the log, which catches the observed case directly.

Startup now refuses, with exit code 1 and an actionable message naming the
rebuild command. Ownership of the log is released, so a corrected retry works.

Both failure shapes are covered: a projection of a **longer** history, and a
**divergent** history of the same length.

### Verified

`test/postgres/r20.test.ts`, five tests. R20.1 asserts the digest collision
itself, so the reason the weaker check was replaced stays recorded.

One of those tests was initially vacuous: it checked for `wal.lock`, which the
exchange never creates — the lock file is `OWNER.lock`. It now uses the
exported constant.

---

## 3. Six demonstrations

Three existed; three were added by reusing verified machinery rather than
building another framework.

| command | demonstrates | result |
|:--|:--|:--|
| `demo:matching` | price-time priority, maker-price execution, partial fills | PASS 25/25 |
| `demo:concurrency` | concurrent competing buyers | PASS 23/23 |
| `demo:double-spend` | concurrent reservations exceeding funds | PASS 5/5 |
| `demo:idempotency` | at-most-once across a restart | PASS 5/5 |
| `demo:crash` | SIGKILL at six points in the durability sequence | PASS 30/30 |
| `demo:outage` | a real PostgreSQL outage and catch-up | PASS |

Each states initial conditions, operations, observed results, verified
guarantees, and PASS or FAIL.

`demo:crash` reuses `test/wal/crash-child.ts`, the harness the WAL suites use.
Its first version reported a pass for `afterSyncBeforePublish`, a crash point
that never fires in that phase — a point that does not fire demonstrates
nothing, so a clean exit is now a failure. The visible result is the
durability boundary itself: `beforeAppend` replays 3 decisions, every later
point replays 4.

It also shows an operational reality rather than hiding it: a SIGKILLed
process leaves its ownership lock behind, because a recorded pid is not proof
of liveness, and clearing it is a deliberate operator step.

---

## 4. Consolidated benchmark evidence

Parts 1–11 each measured one stage, weeks and several rebuilds apart, with
different workloads and boundaries. None is comparable with another, so a
cross-stage ratio drawn from them would be arithmetic on unrelated quantities.

Part 12 runs every configuration back to back in one session, same market,
same accounts, same resting book, same deterministic command stream, setup
excluded from every timed window, three repeats.

Median of three, 2,000 commands over a 300-order book:

| configuration | median new/s | range | batch |
|:--|--:|--:|--:|
| PostgreSQL, fully transactional | 450 | 445–466 | — |
| in-memory, no durability | 57,159 | 32,273–71,401 | — |
| WAL, one fsync per decision | 4,706 | 3,085–5,304 | 1.0 |
| **WAL, group commit** | **12,573** | 10,672–15,768 | 5.8 |
| group commit + independent projector | 11,448 | 7,969–14,966 | 5.8 |
| end to end over HTTP | 1,757 | 1,362–1,983 | 4.3 |

**28.0×** the PostgreSQL baseline while remaining crash-durable; **2.7×** over
an fsync per decision, with an achieved batch size of **5.8**; durability
costs **4.5×** against the non-durable ceiling.

Outcomes are separated — newly accepted, cached duplicates, business
rejections, admission refusals, unexpected failures — and rates count only
newly accepted work. Zero unexpected failures; one would invalidate the run.

Two defects in the harness itself, found by the numbers disagreeing with each
other:

- It read `batches["meanBatchSize"]`, which `BatchStats` does not have. The
  `?? 1` fallback reported group commit as batching nothing while the
  throughput beside it said otherwise. Computed now from
  `decisionsSynchronised / flushes`.
- A single run put the projector row **above** group commit alone, which
  cannot be true. It was variation. The harness now repeats, reports the full
  range, and detects overlapping ranges — it says so and quotes no ratio
  rather than printing noise as a result. That pair overlaps.

---

## 5. README corrections

- **Snapshots were described as periodic.** Nothing in `src/` ever calls
  `checkpoint()`: the capability exists and is tested, but the application
  never schedules one. Stated as such.
- **The native startup instructions did not work for projected endpoints.**
  They said to launch with `--no-db` and then start the projector, which never
  attaches the API to PostgreSQL. The database is on by default; `--no-db`
  turns it off. Rewritten as three ordered steps that say what each does.
- **The engine-to-HTTP gap was attributed to HTTP overhead.** JSON, decimal
  conversion, Express, the Node stack and an in-process client competing for
  the same two cores all sit between those rows, and none was measured
  separately. Attributed to the whole path, including the client.
- **Implemented deployment is distinguished from verified deployment**, in the
  README and in `docs/STAGE_I.md`.
