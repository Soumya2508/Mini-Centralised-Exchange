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

### Not verified

**The Compose deployment was never executed.** (Review 20 revisited this and
corrected three container-specific defects found by source inspection — see
`docs/DOCKER_HANDOVER.md` for what a machine with registry access needs to
run.) This environment's network policy does not permit reaching an image
registry:

```
failed to resolve reference "docker.io/library/postgres:16-alpine":
Forbidden (agent proxy: no rule or network setting allows this host)
```

`docker compose config` validates the file, and the daemon runs, but no image
could be pulled, so no container was ever built or started here. What was
verified instead is the **same four-process topology running natively**: the
exchange with a PostgreSQL-backed read model, a separate projector process
reading the same WAL directory, and the built terminal served behind a proxy
that mirrors `deploy/nginx.conf`.

That demonstrates the application and the process topology. It does **not**
demonstrate the container images build, that the volumes mount as written, that
the service dependency conditions behave as expected, or that a genuine
`down -v` cold start works. Those claims rest on the configuration being
correct and are untested. They should be run once in an environment with
registry access before the deployment is described as working.
