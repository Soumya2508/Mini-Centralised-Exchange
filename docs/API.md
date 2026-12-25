# API reference

A local REST API over the exchange. Start it with:

    npm run serve                      # port 8080, demo accounts funded

**This server has no authentication.** Demo identities are selected with a
header and verified in no way at all: anyone who can reach the port can act as
any demo account. It binds to `127.0.0.1` only and must not be exposed
publicly. There is also no per-client rate limiting and no fairness guarantee
between clients.

## Conventions

- **Financial values are decimal strings**, in and out — never JSON numbers. A
  JSON number has already passed through a double by the time it arrives, so
  sending one for a price or quantity is refused.
- Responses give both forms where it helps: `price` for display,
  `priceUnits` as the exact integer string for computation.
- **Identifiers are JSON numbers.**
- Every error carries a `category` saying what kind of failure it is, and
  `retryable`.
- Every read says whether it is `authoritative` or `projected`; projected
  answers carry the decision sequence they represent.

## Identity

    -H 'X-Demo-User: alice'        # or bob, carol, dave, or the numeric id

Identity comes from this header and nowhere else. A `userId` in a request body
is refused, not ignored.

## Endpoints

### `GET /health`

    curl -s localhost:8080/health

### `GET /api/market`

    curl -s localhost:8080/api/market

### `GET /api/demo-users`

    curl -s localhost:8080/api/demo-users

### `POST /api/orders` — place a limit order (authoritative)

    curl -s -X POST localhost:8080/api/orders \
      -H 'Content-Type: application/json' \
      -H 'X-Demo-User: bob' \
      -d '{"side":"sell","price":"68250.00","quantity":"0.01000000"}'

With an idempotency key, safe to retry:

    curl -s -X POST localhost:8080/api/orders \
      -H 'Content-Type: application/json' \
      -H 'X-Demo-User: alice' \
      -d '{"side":"buy","price":"68250.00","quantity":"0.01000000","idempotencyKey":"my-order-1"}'

`201` for a new order, `200` with `"duplicate": true` for a replayed one.

### `POST /api/orders/:orderId/cancel` — cancel (authoritative)

    curl -s -X POST localhost:8080/api/orders/1/cancel -H 'X-Demo-User: bob'

### `GET /api/balances` — balances (authoritative)

    curl -s localhost:8080/api/balances -H 'X-Demo-User: alice'

Authoritative: read from the writer itself. This is the only balance read that
a financial decision may rely on.

### `GET /api/orders/open` — open orders (projected)

    curl -s 'localhost:8080/api/orders/open?limit=20' -H 'X-Demo-User: alice'

### `GET /api/orders/history` — order history (projected, paginated)

    curl -s 'localhost:8080/api/orders/history?limit=50' -H 'X-Demo-User: alice'
    curl -s 'localhost:8080/api/orders/history?limit=50&before=120' -H 'X-Demo-User: alice'

### `GET /api/trades` — trades (projected, paginated)

    curl -s 'localhost:8080/api/trades?limit=50'
    curl -s 'localhost:8080/api/trades?limit=50&mine=true' -H 'X-Demo-User: alice'

### `GET /api/orderbook` — depth (projected)

    curl -s 'localhost:8080/api/orderbook?levels=20'

### `GET /api/status` — operational status

    curl -s localhost:8080/api/status

Deliberately cheap: watermarks, queue depth, group-commit statistics and
projection lag as a difference of sequence numbers. It never counts historical
tables.

### `POST /api/admin/credit` — fund a demo account (local demo mode only)

Available only when the server is started with `--demo`.

    curl -s -X POST localhost:8080/api/admin/credit \
      -H 'Content-Type: application/json' \
      -d '{"userId":1,"asset":"USDT","amount":"1000000.00"}'

## Projected reads and staleness

Projection is asynchronous. An immediate fetch after an acknowledged command
may return an older state, so every projected response carries:

    "asOfDecisionSeq": 41,                 // what this answer represents
    "writerPublishedDecisionSeq": 48,      // where the writer is
    "caughtUp": false,
    "lagDecisions": 7

**A projection that has not caught up is not evidence that a command failed.**
The command's own response is the authority on whether it was accepted. A
client that wants to see its own effect should re-fetch until `asOfDecisionSeq`
reaches the sequence its mutation reported.

There is no streaming and no automatic refresh. Clients fetch when a page
opens, after their own operations, when the account changes, or when the user
asks — and may see stale data in between. That is a deliberate limitation.

## Error categories

| category | status | meaning | retry? |
|:--|---:|:--|:--|
| `invalid-input` | 400 | the request is wrong. Nothing happened. | after fixing it |
| `business-rejection` | 422 | understood and refused on its merits | no |
| `idempotency-conflict` | 409 | that key was used for a different command | no |
| `queue-saturated` | 503 | admission refused. Nothing happened. | yes |
| `read-unavailable` | 503 | a read is briefly unavailable | yes |
| `durability-unknown` | 500 | **the outcome is not known; it may have committed** | yes, with the SAME idempotency key |
| `poisoned` | 500 | the exchange has fail-stopped | no, restart required |
| `internal` | 500 | an unexpected fault | no |

`durability-unknown` is the one that matters most. It is **not** a rejection: a
rejection means a decision was made not to execute, and unknown means nobody
can say yet. Retrying it under the same idempotency key is safe and is the
correct response; treating it as a failure risks losing a trade, and retrying
it with a new key risks duplicating one.

Disconnecting an HTTP client does **not** cancel a command that has already
been admitted. The command completes and is recorded; the client simply does
not see the answer, and should retry with the same idempotency key to recover it.
