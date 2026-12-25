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
- Crash recovery by replaying the log, with periodic snapshots and incremental
  tail replay.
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

## Measured behaviour

**Engine and projection** (`npm run bench:iso`, independent projector process):

| configuration | throughput | range |
|:--|--:|--:|
| writer alone | 35,913 ord/s | 35,907–37,413 |
| + boundary announcements, no projector | 31,892 ord/s | 30,781–35,056 |
| + independent projector | 23,652 ord/s | 21,676–23,723 |

Running an independent projector was observed to reduce writer throughput by
**34.1%** here, ranges non-overlapping. That is an observation under this
configuration, not a general cost of out-of-process projection — and *why* it
happened was not measured. The experiment recorded throughput, latency and
per-process CPU seconds; it did not record device utilisation or scheduler
wait, which are what would distinguish CPU contention from I/O contention.

**Through HTTP** (`npm run bench:http`): 4,601 req/s at 32 concurrent clients,
4,654 at 128 (p99 132.7 ms), with zero unexpected failures. That is roughly
13% of the engine's own throughput — the gap is HTTP, JSON and the event loop,
not the matching.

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

```bash
npm install && npm run build
node build/src/http/main.js --wal /tmp/mcx-wal --port 8080 --no-db --demo
```

Then the terminal:

```bash
cd frontend && npm install && npm run dev    # http://127.0.0.1:5173
```

For the projected endpoints (order book, trades, history) you also need
PostgreSQL and a projector:

```bash
node build/src/readmodel/main.js --wal /tmp/mcx-wal
```

### With Docker Compose

```bash
docker compose up --build        # terminal on http://127.0.0.1:8081
```

Four services: PostgreSQL (**no published port** — private to the Compose
network), the exchange, an independent projector, and the terminal behind a
reverse proxy. Everything published binds to 127.0.0.1, because nothing here is
authenticated. Administrative funding endpoints are **off**; `--admin` enables
them and opens balance creation to every caller that can reach the server.

A first start from empty volumes needs nothing prepared by hand — the projector
reads the market from the log's genesis record.

> **This deployment has not been executed.** The environment it was written in
> could not reach an image registry, so no container was ever built or started.
> `docker compose config` validates, and the same four-process topology was
> verified running natively, but the images, volumes and startup ordering are
> untested. See the end of `docs/STAGE_I.md`.

---

## Verification

```bash
npm test                  # 885 tests, 151 suites
npm run demo:matching     # price-time priority against an independent reference
npm run demo:concurrency  # concurrent admission, with real admission identifiers
npm run demo:double-spend # the same funds cannot be spent twice
npm run experiment:outage # a real PostgreSQL outage
```

The demonstration runner checks every run against an **independent reference
implementation** written separately from the engine, comparing outcomes,
trades, executed quantities and final balances — not just balances. A scenario
that asserts nothing fails rather than reporting "0/0 passed", and a
deliberately incorrect assertion is kept in the repository to prove the
verification detects one.

The terminal's sixteen application-verification items run against the real
application in a real browser (`node deploy/verify-app.mjs`), including the
uncertain-outcome state driven by a genuinely armed WAL fault. The screenshots
in `docs/screenshots/` are captures of the running application, not mockups.

---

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
