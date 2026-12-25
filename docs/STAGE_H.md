# Stage H — application-facing REST backend

## The problem, stated precisely

Everything through Stage G is a library and two processes. There is no way for
a person, a script or a browser to place an order, and no way to demonstrate
the system's behaviour without writing TypeScript against its internals.

## The constraints that shape the design

1. **The HTTP layer is an adapter, not a subsystem.** Matching, accounting,
   business rules, idempotency and persistence already exist and are correct;
   a second copy of any of them in a controller is a second thing to keep
   correct, and the two will diverge.
2. **No financial value may pass through a double.** JSON numbers are doubles,
   so the boundary must refuse them and convert decimal strings with exact
   integer arithmetic.
3. **Trading must not depend on PostgreSQL.** A read-model outage may disable
   projected queries and nothing else.
4. **A client must be able to tell three things apart**: a command that was
   accepted, a projection that has not caught up, and a command that failed.

## Structural setup

- **`decimal.ts`** — exact decimal↔integer conversion and input validation.
- **`identity.ts`** — demo identity resolution, one mechanism only.
- **`errors.ts`** — the eight outcome categories and their responses.
- **`serialize.ts`** — public representations: financial values as strings,
  identifiers as numbers, both forms where useful.
- **`server.ts`** — routes and resource bounds.
- **`app.ts`** — startup order, demo provisioning, graceful shutdown.
- **`main.ts`** — the process.

## Why exact conversion is load-bearing, with the evidence

`Math.round(Number(s) * 10 ** d)` is correct for small values and wrong at this
market's domain bounds, where balances reach 10^30 units:

| decimal | scale | exact | naive `Number` |
|:--|---:|---:|---:|
| `90071992.54740993` | 8 | 9007199254740993 | 9007199254740994 |
| `12345678901234.567890` | 6 | 12345678901234567890 | 12345678901234569216 |
| `1000000000.00000001` | 8 | 100000000000000001 | 100000000000000000 |

There is no safe threshold, only inputs that have not failed yet. The parser
splits on the decimal point, pads the fraction and concatenates: it never
multiplies.

Choosing those examples mattered. A first version of the test compared against
everyday magnitudes — `0.07`, `4.35`, `68250.01` — where `Math.round` masks the
error, and the naive conversion agreed on all nine cases. The test proved
nothing until the values crossed 2^53.

## Demo identity, and what it is not

**Demo identities are not authenticated identities.** They are selected with
the `X-Demo-User` header and verified in no way: anyone who can reach the port
can act as any demo account. This prevents nothing, and rate limiting would not
change that — the two are unrelated, and neither is implemented.

What this buys is a clean seam. The engine receives a resolved user id and
knows nothing about how it was established, so authentication can later replace
one function without touching matching, accounting or persistence.

Identity comes from the header and nowhere else. A `userId` in a request body
is refused rather than ignored, because two sources of identity let a client
believe it acted as one user while the server acted as another.

The server binds to `127.0.0.1` only, refuses non-local `Origin` and `Host`
headers, and must not be exposed publicly.

## Error semantics

Eight categories, listed in `docs/API.md`. The distinction that carries the
most weight is between a **business rejection** and an **unknown durability
outcome**: the first means a decision was made not to execute, the second means
nobody can say yet and the command may have committed. Reporting the second as
the first would make a client either lose a trade or duplicate one, so an
uncertain outcome is returned as its own category with explicit guidance to
retry under the same idempotency key.

Disconnecting a client does not cancel an admitted command.

## Resource bounds, with no rate limiter

Bounded: the CommandBus queue, 4 KiB request bodies, simultaneous in-flight
mutations, and query page sizes. **Not** bounded: per-client request rates.
There is no fairness guarantee between clients, and a single client may consume
the whole in-flight allowance. That is a scope decision and is documented rather
than disguised.

Removing rate limiting is not the same as removing resource bounds, and
removing frontend polling is not the same as removing the projector's internal
polling. Both of the latter remain.

## Startup and shutdown

Startup validates configuration, opens and recovers the exchange, establishes
the published boundary, initialises adapters, and only then accepts HTTP — a
request admitted before recovery finished would be a command against a
half-built state.

Demo balances are credited under fixed idempotency keys, so a restart returns
the original outcomes instead of crediting again.

Shutdown stops admission, drains in-flight requests, drains the writer,
publishes the final boundary, clears timers and releases the WAL lock.

A stale ownership lock is reported with the lock file named and **never removed
automatically**: a live owner and a dead one look identical from outside, and
removing the wrong lock admits two writers to one log. Recovery is manual —
confirm no exchange process is running against that directory, then remove the
named file.

## Measured cost

End-to-end HTTP saturates at about **4,650 requests/s** at this concurrency on
two vCPUs, against the engine's 35,913 accepted/s measured without HTTP —
roughly 13%. The difference is sockets, JSON, validation and conversion, not
matching, and the two numbers are never presented as the same thing. Part 11 of
the benchmarks has the figures, including why a cached duplicate is counted
separately from an executed transaction.

## What Stage H does not do

No authentication, registration, passwords, JWT or OAuth. No WebSockets or
Server-Sent Events. No automatic frontend polling. No dedicated rate limiting.
No React frontend. These are deliberate scope decisions, listed in
`docs/LIMITATIONS.md`.
