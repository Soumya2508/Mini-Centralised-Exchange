# Stage H proposal — application-facing backend

Proposal only. Nothing here is implemented.

## Scope

A REST and WebSocket surface over the existing exchange, for a local
demonstration environment. The engine, accounting and persistence architecture
do not change.

## Authentication is deliberately absent

No registration, login, password management, JWT, refresh tokens or OAuth.
Instead, predefined demo accounts and a clearly separated demo
identity-resolution step at the HTTP boundary: the service and engine receive a
resolved user identity and know nothing about how it was established, so
authenticated identity can be introduced later without touching matching,
accounting or persistence.

**Demo identities are not verified identities and do not prevent
impersonation.** This must be stated in the README, in the API's own
documentation, and in the dashboard. The unauthenticated application is
restricted to a trusted local environment, bound to loopback by default, with
Docker port exposure scoped accordingly. Rate limiting is not authentication
and is not a substitute for it.

## What the boundary is responsible for

- Strict request validation, bounded request bodies, consistent error shapes.
- Exact conversion between decimal strings at the edge and integer units
  inside. This is where a rounding bug would silently become a financial bug,
  so it gets the same canonical-string treatment the WAL codec uses.
- Idempotency keys passed through to the existing registry rather than
  reimplemented.
- Rate limiting and backpressure, bounded queues, and a health endpoint.
- **Explicit authoritative-versus-projected read semantics**: every endpoint
  states which it is, and projected responses carry their as-of decision
  sequence. Balances that inform a trading decision come from the writer.

## WebSocket

Updates are published from the **published** watermark only — never speculative
state, which would show a client a trade that may not survive an fsync failure.
Reconnection resynchronises from a sequence the client supplies, client buffers
are bounded, and a slow consumer is disconnected rather than allowed to grow a
queue inside the server.

## What would need proving

- Decimal/integer conversion is exact at the domain bounds, including values
  that round under naive parsing.
- No endpoint in the acknowledgement path touches PostgreSQL.
- WebSocket never emits an unpublished decision, verified against a held fsync
  as the Stage F barrier tests do.
- Backpressure behaviour under more concurrent clients than the queue allows.
- End-to-end HTTP throughput measured separately from engine throughput, and
  never presented as the same number.
