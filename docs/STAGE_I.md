# Stage I — the trading terminal and the local deployment

Review 19, Parts 2–9. A React terminal over the real REST API, and a Compose
deployment that runs the writer, an independent projector, PostgreSQL and the
terminal as four separate services.

---

## What the terminal is for

It exists to make the backend's guarantees **visible**, which means showing the
distinctions the backend actually makes rather than smoothing them over.

Three of those distinctions do real work:

1. **Authoritative versus projected.** Balances come from the writer and are
   never stale. Order books, trade lists and order history come from the
   PostgreSQL read model and lag. Every panel is badged with which it is, and
   projected panels state the decision sequence they reflect.
2. **Accepted, refused, and unknown.** An uncertain outcome is neither a
   success nor a failure, and a terminal that renders it as either is lying
   about the user's money.
3. **Fresh enough, versus merely fetched.** After a mutation, projected panels
   are marked stale until they reach that mutation's watermark.

### Manual refresh only

Nothing polls. The Refresh button is the only thing that fetches.

This is a deliberate choice rather than an omission. Automatic polling would
hide the read model's lag behind a spinner, and the lag is the thing worth
seeing: it is what distinguishes this architecture from one where reads and
writes share a database. A user who places an order, sees the projected book
unchanged, and reads "behind decision 14" has learned something true about the
system. A user whose screen quietly caught up a second later has not.

---

## Exact arithmetic

Every financial value crosses the wire as a string and is converted to BigInt
integer units. Nothing produces or consumes a `number` for a financial
quantity, and nothing multiplies by a power of ten as a float.

This is not theoretical caution. The library's own tests record what float
arithmetic does to the values a market of this precision produces:

| value | decimals | float error |
|:--|--:|--:|
| `90071992.54740993` | 8 | 1 unit |
| `12345678901234.567890` | 6 | 1,326 units |
| `999999999999999999.999999999` | 9 | 13,287,555,073 units |
| `123456789012345678901234567890` | 0 | 1,023,514,970,834 units |

Parsing pads the fractional part and concatenates, so the result is exact by
construction. The cost preview uses the engine's own settlement equation,
`(price × quantity) / 10^baseDecimals`, rather than multiplying two displayed
decimals.

---

## Idempotency keys and uncertain outcomes

Every mutation carries an idempotency key, and the key is **owned by the
component that initiated the mutation**, not generated inside the request
function.

That is the entire mechanism by which an uncertain outcome becomes
recoverable. A client that minted a fresh key per attempt would turn one
uncertain order into two real ones. So the pending mutation — kind, key, and
parameters — is held in a ref, and the retry button re-sends exactly it.

The terminal distinguishes the two uncertain cases the API reports:

- `retryWithSameIdempotencyKey: true` → a **Retry with the same idempotency
  key** button appears.
- `retryWithSameIdempotencyKey: false` → no retry is offered, and the user is
  told to read back their orders and balances first, because resubmitting
  could execute the command twice. The terminal always sends a key, so this
  case should not arise from the terminal itself; it is handled because the
  API can produce it and silently offering an unsafe retry would be worse than
  handling a case that does not occur.

A transport failure — the answer never arrives — is also treated as uncertain,
not as a failure. The command may have been admitted and executed with the
reply lost on the way back.

---

## Per-tab account selection

The selected account lives in `sessionStorage`, which belongs to one tab.

With `localStorage`, selecting an account in one tab would silently change it
in every other tab, which makes a two-party demonstration — the thing this
terminal exists to show — impossible to run. With `sessionStorage`, two tabs
side by side can act as two different demo users, and the header says so.

---

## Defects found while building this

Four, each found by the application actually running rather than by reading it.

**Freshness was stored instead of derived.** Each panel's freshness state was
computed when it was fetched. But the watermark changes when a mutation is
acknowledged, with no fetch in between — so the instant a user placed an
order, every projected panel still carried the "fresh" badge it had been given
earlier while visibly not containing the new order. Freshness is now derived at
render from the raw position and the current watermark. Verification item 12
caught this.

**An HTTP error status was read as an empty successful response.** The client
only caught *thrown* errors, so a 503 from `/api/balances` returned
`body.balances ?? []` — an empty list, reported as an available authoritative
read. Against a poisoned writer the terminal showed "No balances" under a green
**authoritative** badge, and the order form then told the user they had no
funds. The truth was that nothing could be read at all. Visible in a screenshot
before it was visible in a test.

**`/health` reported a poisoned writer as healthy.** It returned
`{"status":"ok","acceptingCommands":true}` because neither flag it consulted
covers fail-stop: the process is alive and has not been asked to shut down,
but it will refuse every command that arrives. It now reports `ok`, `poisoned`
or `closed`, and answers 503 when it is not accepting, so a check reading only
the status code is still right.

**The order form treated unknown balances as zero.** Following from the second
defect, it told the user "only 0.000000 is available" when the real situation
was that balances could not be read. It now says affordability was not checked
and submits anyway, leaving the engine to refuse it if the funds are absent.

A fifth, in the verification harness rather than the application: counting
Cancel buttons before and after a cancellation reported a failure that had not
happened, because an earlier item had placed an order in between. It tracks the
cancelled order by identity now.

---

## The deployment

Four services in `compose.yaml`:

| service | what it is | published |
|:--|:--|:--|
| `postgres` | the read model's database | **nothing** |
| `exchange` | the writer and the REST API | `127.0.0.1:8080` |
| `projector` | the independent projection worker | nothing |
| `terminal` | the built app behind nginx | `127.0.0.1:8081` |

Three properties are load-bearing:

**PostgreSQL publishes no host port.** It is reachable only on the internal
Compose network, by the exchange and the projector. A database carrying a
derived read model has no reason to be exposed to the host.

**Everything published is bound to 127.0.0.1.** These services have no
authentication of any kind — demo identities are an HTTP header — so binding to
all interfaces would expose an unauthenticated exchange to the local network.

**Administrative funding is off.** `--admin` is absent from the exchange's
command line. This was a defect: `enableAdmin` was wired to the same flag as
demo provisioning, so asking for demo accounts also opened
`POST /api/admin/credit` to every caller that could reach the server — letting
anyone mint balances. Provisioning fixed starting balances once and exposing an
endpoint that mints more are different decisions, and only the first belongs in
an ordinary deployment. They are separate flags now, and the startup line
reports which is in force.

### First start from empty volumes

`docker compose down -v && docker compose up` works with no metadata prepared
by hand.

Two changes made that true. The projector no longer demands `--market` on its
first run: the WAL's genesis record already states the market authoritatively,
so it reads it from there. And it waits — boundedly — for a readable genesis
record to appear, because in a composed deployment it may start before the
exchange has created the log. A log file that exists but is empty is not
treated as ready: the exchange creates the file and then appends genesis, so
accepting mere existence would read a zero-length log and conclude the history
was empty.

### The reverse proxy

nginx serves the built terminal and forwards `/api` to the exchange, so the
browser only ever talks to one origin. The application therefore needs no CORS
configuration and no API base URL — it calls same-origin `/api` paths.

`proxy_next_upstream off` is set deliberately. A proxy-level retry would
resubmit a command, which is safe under an idempotency key and unsafe without
one — and the proxy cannot tell which it is holding. Retrying is the client's
decision, made with the key it owns.

---

## What was verified, and what was not

### Verified

All sixteen application-verification items pass against the real running
application, driven by a real Chrome through the DevTools Protocol. The harness
types into the actual form, clicks the actual buttons, and photographs whatever
the application renders. `docs/screenshots/verification.json` records each run.

The uncertain-outcome item is driven against a **genuinely faulty exchange**:
`deploy/verify-faulty.mjs` starts a real server and arms the same WAL
synchronisation fault the crash tests use. The `DURABILITY_UNKNOWN` in that
screenshot came from a real failed fsync, not from a stubbed response.

Screenshots are captures of the running application at desktop (1680 px) and
narrow (420 px) widths. None is composed, edited, or mocked up.

`docs/screenshots/uncertain.png` happens to show three contract states at once:
the uncertain banner with its keyed retry, four panels reporting the projection
unavailable, and the balances panel reporting the authoritative read
unavailable — with the status panel distinguishing "not configured" from
"unavailable".

### Verified in containers

The Compose deployment was built, started and tested on 2026-12-26, on Ubuntu
26.04 under WSL2 with a native Docker Engine 29.8.0 and Compose v5.5.1.
Destructive checks ran in isolated projects on their own volumes.

- **Cold start** from empty volumes, with nothing prepared by hand. The
  projector reported `ready`, `cursorInitialised` and `maintenanceLeaseHeld`.
- **Matching.** A buy of 0.07 at a 68500 limit filled 0.05 at `68000.000000` and
  0.02 at `68100.000000`, the makers' prices. At an equal price the earlier
  order filled first.
- **Reservation.** A buy of 0.02 at 60000 locked exactly `1200.000000` USDT, and
  cancelling restored the balance exactly. Totals stayed at 35 BTC and
  1,500,000 USDT.
- **Restart, and down then up.** Balances were identical, demo funding was not
  applied twice, and a keyed retry returned the original order with 200.
- **PostgreSQL stopped.** Ten of ten orders were accepted while projected reads
  answered 503. The projection caught up about 3 seconds after the database
  returned, with each trade present exactly once.
- **Exchange killed with SIGKILL.** It refused to start on the leftover
  `OWNER.lock`. Once the lock was removed by hand it recovered with the checked
  account's balances unchanged.
- **Boundaries.** PostgreSQL publishes no port, 8080 and 8081 bind 127.0.0.1,
  the projector cannot write the log, and `POST /api/admin/credit` returns 400.
- **The terminal.** All nineteen browser items passed against the nginx
  container. Item 16, the uncertain outcome, ran against the harness's own
  faulty exchange and `deploy/dev-proxy.mjs`, not the deployed one.
- **Five of six demonstrations**, through `deploy/demo.sh`. The deliberately
  wrong scenario failed, as it must.

Three defects were found and corrected:

1. **The terminal could answer 502 indefinitely.** nginx resolved `exchange`
   once, at startup. Starting the projector before the exchange swapped their
   addresses, and nginx kept calling the old one. It now resolves at run time.
2. **The documented container demonstrations could not run.** `npm run demo:*`
   rebuilds from source, which the runtime image does not carry.
   `deploy/demo.sh` runs the compiled demonstration directly.
3. **An isolated project could not run beside the main one**, because both
   claimed the same host ports. `MCX_API_PORT` and `MCX_TERMINAL_PORT` move them.

### The projector's DNS failure, corrected

The first container outage exposed a defect in the projector itself. Docker's
DNS answers for a stopped container with `EAI_AGAIN`, a code `worker.ts` did not
list as a connection failure. The projector therefore fail-stopped on its first
reconnect and depended on Docker to restart it. Trading was never affected and
nothing was lost, but its own retry was bypassed.

`EAI_AGAIN` is now classed with the other connection failures. The retry bound,
the backoff and every fail-stop condition are unchanged. The same outage was run
against both versions, with ten orders placed while PostgreSQL was stopped:

| | before | after |
|:--|:--|:--|
| projector during a 16 s outage | exited, restarted 3 times | same process, retrying |
| orders accepted | 10 of 10 | 10 of 10 |
| catch-up once PostgreSQL returned | 2.5 s | 1.2 s |
| trades projected | 10, each once | 10, each once |

A longer outage still ends the retry. The projector gave up on its 21st
consecutive failure, 135 seconds in, and Docker restarted it. Trading continued,
and after the restart all eleven trades were projected exactly once. In every
run the projected balances equalled the exchange's.

`test/postgres/dns-outage.test.ts` covers the retry and exact catch-up, the
bound, and a history mismatch still being fatal. All three tests fail without
the correction. The full backend suite passes against PostgreSQL 16 in a
disposable container: 893 tests, none skipped.

### Not verified, and remaining limitations

- `demo:outage` and the benchmarks were not run on this machine: they expect a
  locally installed PostgreSQL. The container outage below covers the same
  behaviour.
- A Windows or WSL2 shutdown with the stack running was not tested. If it kills
  the exchange uncleanly, expect the `OWNER.lock` procedure in the README.
- Once a long outage exhausts the projector's retry, it cannot start again until
  PostgreSQL is back, so Docker keeps restarting it with a growing delay.
  Catch-up may then begin later than the times above. Trading is unaffected.
