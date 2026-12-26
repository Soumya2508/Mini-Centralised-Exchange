# Mini Centralised Exchange

A durable, single-writer order-matching exchange built from scratch in
TypeScript: a custom write-ahead log instead of database transactions, a
PostgreSQL read model projected by a separate process, a REST API, and a
React terminal.

The matching engine holds the order book and every balance in memory and
processes commands one at a time, with no locks. Durability comes from a
write-ahead log that is appended and synchronised before a decision is
acknowledged, with group commit to amortise the fsync and CRC-32 framing so an
interrupted write costs only the unacknowledged tail. PostgreSQL is **not** the
system of record: it is a derived read model, rebuilt from the log by an
independent worker and served through endpoints that state which decision they
reflect.

All arithmetic is BigInt over integer units. Nothing financial is ever a float,
anywhere in the stack — including the browser.

> **On the figures below.** They were measured on a shared two-vCPU container
> with storage mounted `nobarrier`, which means fsync issues no device cache
> flush. **No figure here demonstrates power-loss durability.** The crash tests
> demonstrate process death, which is a different thing. Absolute numbers are
> not predictive of other hardware; the comparisons between rows measured in
> the same session are what carry weight.

---

## What it does

- Limit orders with **price-time priority** and **maker-price execution** — a
  trade settles at the resting order's price, never the taker's.
- Funds **reserved before matching**, with exact refunds when a buy executes
  below its limit.
- Idempotent commands: a retry under the same key returns the original outcome
  rather than executing twice.
- Crash recovery by replaying the log, with snapshots and incremental tail
  replay. **Snapshots are not taken automatically**: the capability exists and
  is tested, but nothing in the running application schedules one, so recovery
  in the deployment as shipped is a full replay unless a snapshot is requested
  deliberately.
- An **uncertain outcome** is a first-class result. When the synchronisation
  covering a decision fails, the API says so — distinctly from "refused" and
  distinctly from "the writer is dead" — and says whether a safe keyed retry
  exists.

## What it does not do

No authentication (demo identities are an HTTP header), no market data
streaming, no rate limiting, no multiple trading pairs, no distributed
deployment. `docs/LIMITATIONS.md` is the full list, including the recovery
behaviours that are correct but disruptive.

---

## How it is built

The system was built in stages, each frozen as a commit before the next began,
and each closed only after an independent review found defects that were then
reproduced before being fixed.

| stage | what it added |
|:--|:--|
| A | sequential in-memory engine, differential-tested against an independent reference |
| B | PostgreSQL-authoritative baseline, for comparison |
| C | single-writer async command bus |
| D | per-decision durable WAL |
| E | group commit |
| F | snapshots and incremental recovery |
| G | PostgreSQL CQRS read models, projected by an independent process |
| H | Express REST backend |
| I | React trading terminal and Compose deployment |

Every stage's design, the defects found closing it, and what each measurement
does and does not establish are in `docs/`. The two closure documents —
`docs/BACKEND_CLOSURE.md` and `docs/STAGE_I.md` — are the most useful entry
points, because they record what was wrong and how it was shown to be wrong
rather than only what was built.

---

## The measured architectural evolution

Measured in one session, on one machine, against the same market, the same
accounts, the same resting book and the same deterministic workload — every
command a unique, funded buy that crosses and trades — with setup and warm-up
excluded from every timed window. Throughput counts **newly accepted** orders.
25 concurrent clients. Reproduce with `npm run bench:final`.

Latency comes from the same run that produced the median throughput, so each
row describes one observed run.

| configuration | median acc/s | range | p50 | p95 | p99 |
|:--|--:|--:|--:|--:|--:|
| PostgreSQL, fully transactional | 246 | 228–266 | 71.26 ms | 290.70 ms | 443.23 ms |
| non-durable single writer | 28,100 | 17,987–32,876 | 0.64 ms | 2.55 ms | 5.30 ms |
| durable WAL, one fsync per decision | 2,897 | 2,625–3,057 | 8.28 ms | 12.43 ms | 15.67 ms |
| **durable WAL, group commit** | **11,907** | 11,267–12,335 | 1.77 ms | 4.04 ms | 6.65 ms |

**48× the PostgreSQL baseline while remaining crash-durable.** Every single-
writer row runs through the same `CommandBus` — same queue, same idempotency
registry, same async boundary — so what differs between them is durability and
nothing else.

**Why the database was the wrong place for authoritative matching.** The
baseline serialises every command on a single `counters` row, which it needs
for correctness: against an empty book, maker-row locking cannot stop two
transactions resting a crossed pair. So clients queue, and throughput *peaks at
one client* (308/s) and declines from there while p50 latency grows 56× by 50
clients. Sampling `pg_stat_activity` during the run: **97.2% of non-idle
samples are heavyweight lock waits** — 93% of them on the gate row itself —
with a further 0.3% in PostgreSQL's lock manager (97.5% combined), against
2.2% actively executing and **0.1%** on WAL synchronisation. Durability was
never the bottleneck; the lock the database needs was. A single writer does
not need it, because being the only writer *is* the exclusion. (Those are
samples of backend state, not a share of execution time, and are not presented
as one.)

**What group commit recovers.** Per-decision fsync costs **89.7%** of
non-durable throughput. Group commit returns **4.11×** of that — 24× fewer
fsyncs for identical WAL bytes, mean batch 23.9 of at most 25 in flight — and
more than halves p95 latency. It recovers **35.7%** of the lost throughput,
not the ~96% the original project measured. The denominators differ: the
original measured against a non-durable ceiling of 3,380/s, because it drove
the engine through HTTP with k6, and a ceiling that low is nearly all
recoverable. This measures the bus directly, so A is 28,100/s and most of the
gap is beyond what any durable configuration here reached. Batching itself ran
close to its structural limit — mean batch 23.8 against at most 25 commands
ever in flight, and a batch cannot exceed the number of concurrent callers.
Why the rest of the gap exists was **not** measured; it would need a direct
measurement of this device's sustained synchronous-write capability.

At **one client** group commit is slightly *slower* than per-decision fsync
(2,868 against 3,152), which is the correct shape: with one command in flight
there is nothing to amortise.

**Projection batching.** One committed history of 6,086 decisions projected
into two fresh read models, same projector and same `applyBatch`, differing
only in batch bound: **277 → 6,587 decisions/s, 23.75×**, with transactions
5,863 → 11, top-level statements 54,615 → 130, and row writes 54,258 → 13,089.
Both produce the same projected state on **every one of 12 aggregate measures
and the cursor** — row counts, summed quantities, summed values and balances.
That is aggregate equivalence, not row-level: no per-row checksum or content
diff was taken. The speedup is three effects together — transaction frequency,
statement count and row coalescing — and the figures report all three rather
than crediting one.

Alongside a live writer the read model does **not** keep up at full rate
(writer 6,959/s, projection 4,645/s): lag grows during a burst and is worked
off after — 2,441 decisions cleared in 448 ms, reaching 6,086 of 6,086. What
lags is freshness, not correctness.

**End to end over REST**, with the projector running: 1,378 HTTP req/s at 25
clients, 100% match rate, zero failures across 36,000 requests. This is kept
separate and is **not** combined with the engine figures — the gap between them
covers JSON, decimal conversion, Express, the Node HTTP stack, an in-process
client and a projector sharing two cores, none of which was measured
separately.

**Recovery** with a 200-decision tail: 10.0 / 12.0 / 21.5 ms as history grows
from 2k to 20k decisions, against 35.0 / 64.5 / 99.4 ms for full replay.

**Checkpointing** at 20,000 resting orders blocks the writer for **53.8 ms** —
capture 5.6, digest 18.1, serialize 23.9, file and fsync 5.6. The file work is
10.4% of it, not the majority. An earlier claim that it dominated came from a
measurement that bundled serialization with the fsyncs, and is withdrawn.

**Surviving a database outage** (`npm run experiment:outage`, a real
`pg_ctl stop`): the writer accepted 1,000 decisions in 98 ms with PostgreSQL
down. The projector lost its maintenance lease — its advisory lock dies with
its session — detected it, and reacquired it on recovery, after which a rebuild
was confirmed to still be genuinely excluded. Catch-up was exact: decision
2,303 of 2,303, 2,300 of 2,300 trades.

> The repository also contains results from the **legacy implementation** this
> project replaced, including a figure of ~181 ord/s. Those were produced by
> different code under a different harness and are **not comparable** with
> anything above. They are preserved as history, not as a baseline.

---

## Running it

### Locally

**Authoritative endpoints only** — balances, placement, cancellation. No
database needed:

```bash
npm install && npm run build
node build/src/http/main.js --wal /tmp/mcx-wal --port 8080 --no-db --demo
```

The projected endpoints (`/api/orderbook`, `/api/trades`,
`/api/orders/open`, `/api/orders/history`) return
`503 NO_READ_MODEL` in this mode.

**With the projected endpoints**, which needs three things, in this order:

```bash
# 1. PostgreSQL reachable. Defaults: PGHOST=/tmp/pgrun PGPORT=5433
#    PGDATABASE=postgres PGUSER=postgres — override by environment.
export PGHOST=/tmp/pgrun PGPORT=5433 PGDATABASE=mcx PGUSER=postgres

# 2. The exchange WITHOUT --no-db. This is what attaches the API to the read
#    model; omitting it leaves the projected endpoints unavailable however
#    many projectors are running.
node build/src/http/main.js --wal /tmp/mcx-wal --port 8080 --demo

# 3. The projector, in a SECOND terminal, on the SAME log and database.
node build/src/readmodel/main.js --wal /tmp/mcx-wal
```

The pairing matters and is enforced: a database projected from a different log
is refused at startup rather than served (see **Correctness guarantees**).

Then the terminal, in a third terminal:

```bash
cd frontend && npm install && npm run dev    # http://127.0.0.1:5173
```

Administrative funding (`POST /api/admin/credit`) is **off** unless you pass
`--admin`. It lets any caller mint balances, so add it only for a controlled
demonstration.

### With Docker Compose

```bash
npm run up                       # docker compose up -d --build
npm run ps                       # service health
npm run logs                     # follow all four
npm run down                     # stop, keeping data
```

The terminal is on <http://127.0.0.1:8081>, the REST API on
<http://127.0.0.1:8080>.

Four services: PostgreSQL (**no published port** — private to the Compose
network), the exchange, an independent projector, and the terminal behind a
reverse proxy. Everything published binds to 127.0.0.1, because nothing here is
authenticated. Administrative funding endpoints are **off**; `--admin` enables
them and opens balance creation to every caller that can reach the server.

A first start from empty volumes needs nothing prepared by hand — the projector
reads the market from the log's genesis record.

The npm aliases need a **Linux** Node.js in WSL2. If `npm` resolves to the
Windows installation (`command -v npm` prints `/mnt/c/...`), they fail with "no
configuration file provided". Docker Compose needs no Node at all, so these are
exact equivalents:

| task | npm | without Node |
|:--|:--|:--|
| start | `npm run up` | `docker compose up -d --build` |
| stop, keeping data | `npm run down` | `docker compose down` |
| restart, keeping state | `npm run restart` | `docker compose restart exchange projector` |
| health | `npm run ps` | `docker compose ps` |
| logs | `npm run logs` | `docker compose logs -f --tail=50` |

Five demonstrations run in throwaway containers, isolated from the running
exchange. Edited scenarios are picked up without a rebuild:

```bash
sh deploy/demo.sh matching       # concurrency, double-spend, idempotency, crash
sh deploy/demo.sh matching --scenario demos/scenarios/matching-wrong.json   # must FAIL
```

**If the exchange keeps restarting and its log names `OWNER.lock`**, it was
killed without a clean shutdown. That is the single-writer guard failing
closed. Stop it, confirm no exchange is running, then remove the lock:

```bash
docker compose stop exchange
docker compose ps                # exchange must not be listed
docker compose run --rm --no-deps exchange rm /data/wal/OWNER.lock
docker compose up -d
```

Run `docker compose down` before shutting down WSL2 or Windows to avoid this.

> **Verified in containers** on 2026-12-26 (WSL2, Docker Engine 29.8.0, Compose
> v5.5.1): build, cold start from empty volumes, trading, restart, a PostgreSQL
> outage, a killed exchange, and the terminal in a real browser. This found one
> serious deployment defect, now fixed: nginx resolved the exchange's address only at
> startup, so the terminal answered 502 indefinitely if the exchange came back
> on a different one. The outage also showed the projector stopping on a DNS
> failure it should have retried, which is fixed too. What was observed, and
> what was not tested, is in `docs/STAGE_I.md`.

---

## Verification

```bash
npm test                   # the full backend suite
npm run demo:all           # all six demonstrations, in order
npm run bench:final        # the architectural experiments
```

The PostgreSQL tests are **skipped** when no server is reachable, so check that
the summary reports `skipped 0`. A disposable container is enough, and leaves
the running deployment alone:

```bash
docker run -d --rm --name mcx-test-pg --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_PASSWORD=test_only -p 127.0.0.1:55432:5432 \
  postgres:16-alpine -c max_connections=300
until docker exec mcx-test-pg pg_isready -q -h 127.0.0.1; do sleep 1; done

# Some suites read PGEX_*, others the standard PG* names.
export PGEX_HOST=127.0.0.1 PGEX_PORT=55432 PGEX_USER=postgres PGEX_PASSWORD=test_only
export PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres PGPASSWORD=test_only
npm ci && npm test

docker stop mcx-test-pg    # removes it
```

Each demonstration states its initial conditions, the operations it actually
performed, the observed results, the guarantees those establish, and PASS or
FAIL.

| command | demonstrates |
|:--|:--|
| `npm run demo:matching` | price-time priority, maker-price execution, partial fills |
| `npm run demo:concurrency` | concurrent competing buyers, in real admission order |
| `npm run demo:double-spend` | concurrent reservations cannot exceed available funds |
| `npm run demo:idempotency` | a keyed command executes at most once, across a restart |
| `npm run demo:crash` | SIGKILL at six points in the durability sequence |
| `npm run demo:outage` | a real PostgreSQL outage and projection catch-up |

The first three read editable JSON scenarios in `demos/scenarios/` and issue
genuine HTTP requests, so inputs can be changed and the results are newly
computed. `demos/scenarios/matching-wrong.json` is kept deliberately
incorrect and **must** fail, which is how you can tell the verification is
checking anything.

The demonstration runner checks every run against an **independent reference
implementation** written separately from the engine, comparing outcomes,
trades, executed quantities and final balances — not just balances. A scenario
that asserts nothing fails rather than reporting "0/0 passed", and a
deliberately incorrect assertion is kept in the repository to prove the
verification detects one.

The terminal's nineteen application-verification items run against the real
application in a real browser (`node deploy/verify-app.mjs`), including the
uncertain-outcome state driven by a genuinely armed WAL fault.

## Screenshots

Captures of the running application, not mockups.

| | |
|:--|:--|
| ![the terminal](docs/screenshots/desktop.png) | ![narrow viewport](docs/screenshots/narrow.png) |
| The terminal at 1680 px: authoritative balances, projected book and trades, each badged with where it came from and which decision it reflects. | At 420 px. |

![an uncertain outcome](docs/screenshots/uncertain.png)

An uncertain outcome, produced by a genuinely armed write-ahead-log fault.
Three contract states at once: the mutation is neither a success nor a failure
and offers a same-key retry; the projected panels report the projection
unavailable; the balances panel reports the authoritative read unavailable —
and the status panel distinguishes "not configured" from "unavailable".

## Correctness guarantees

- **Exactness.** Every financial value is BigInt over integer units, from the
  engine to the browser. Settlement is `(price × quantity) / 10^baseDecimals`.
  Nothing is ever a float.
- **At most once.** A keyed command executes once, across restarts; the
  registry is rebuilt from the log during recovery. `npm run demo:idempotency`.
- **Crash durability.** An acknowledged decision survives process death; an
  interrupted write costs only the unacknowledged tail. Six SIGKILL points in
  `npm run demo:crash`. This is **process** death, not power loss.
- **One writer.** The log is held under an exclusive lock, never released
  automatically — a recorded pid is not proof of liveness.
- **Uncertainty is reported, not guessed.** A decision whose synchronisation
  failed is reported as unknown, distinctly from refused and from a dead
  writer, with retry guidance that depends on whether a key was supplied.
- **One log, one read model.** A database projected from a different log is
  refused at startup. The genesis digest is not sufficient for this — two
  logs of the same market hash identically — so the check is the history
  chain, which diverges at the first decision.
- **Independent verification.** Every demonstration is checked against a
  reference exchange written separately from the engine, comparing outcomes,
  trades, executed quantities and balances.

---

## Known limitations

Deliberately out of scope, and documented rather than half-built:
authentication and authorization, WebSockets and streaming market data,
automatic frontend polling, rate limiting, multiple trading pairs, distributed
matching, replication and consensus, Kafka or Redis, WAL compaction and
retirement, real-money integration.

Beyond those, the behaviours that are correct but constrained — unkeyed
mutations having no safe recovery from an uncertain outcome, the projector's
reacquisition window, boundary coherence being bounded rather than proven per
batch, and the WAL lock never being removed automatically — are in
`docs/LIMITATIONS.md`.

The measurement environment is a shared two-vCPU container with storage
mounted `nobarrier`. No figure in this repository demonstrates power-loss
durability.

## Layout

```
src/domain      units, markets, validation — all BigInt
src/engine      the matching engine and planner
src/state       accounts, balances, the order book
src/queue       the single-writer command bus
src/wal         framing, group commit, snapshots, recovery
src/readmodel   PostgreSQL projection, cursor, independent worker
src/http        REST API, decimal boundary, error categories
frontend/       React terminal
test/reference  an independent reference exchange, written separately
docs/           stage designs, benchmarks, limitations, closure reports
```
