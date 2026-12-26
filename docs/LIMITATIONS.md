# Known limitations

Stated accurately rather than worked around. This is a single-node,
single-market exchange simulator built to demonstrate specific engineering
properties, and it is **not production-ready and not scalable without limit**.

## Security and deployment

- **Demo identities are unverified.** Anyone who can reach the port can act as
  any demo account. There is no authentication of any kind.
- **Trusted local deployment only.** The server binds to loopback and refuses
  non-local `Origin` and `Host` headers. It must not be exposed publicly.
- **No per-client request throttling and no fairness guarantee.** One client
  may consume the whole in-flight allowance.

## Data freshness

- **No real-time market-data streaming.** No WebSockets, no Server-Sent Events,
  no automatic client polling. Clients fetch on page open, after their own
  operations, on account change, and on explicit refresh.
- **Projected views can be stale between refreshes.** Every projected response
  carries the decision sequence it represents and the writer's published
  sequence, so staleness is visible rather than hidden — but a client that does
  not look will display old data.
- Balances, open orders, history, trades and depth are projected. Only the
  writer's own balance read is authoritative, and only it may inform a
  financial decision.

## Architecture

- **Single market.** The market is fixed at startup. A different pair requires
  a fresh exchange instance; there is no dynamic multi-market execution.
- **Single authoritative writer**, by design. Throughput is bounded by one
  decision thread and one fsync stream.
- **Single machine.** No replication, no distributed coordination, no failover.
  If the machine is lost, the exchange is unavailable until it returns.
- **The WAL is retained in full.** There is no compaction, retirement or
  segmentation, so storage grows with history forever. Snapshots reduce
  recovery time, not storage.
- **Snapshot capture blocks mutation** for the whole of its work — 53.8 ms at
  20,000 resting orders. Acceptable at this scale, not at ten times it.
- **PostgreSQL read models are eventually consistent** and may fall behind
  during a burst.
- **A projector outage longer than its retry bound fail-stops** the worker,
  which must then be restarted. The persistent cursor makes that safe. Under
  Compose the bound was reached after 135 seconds, and Docker restarts it.

## Verification

- **No demonstrated power-loss durability.** Storage in this environment is
  ext4 mounted `nobarrier`, so fsync issues no device cache flush. Every fsync
  figure in the benchmarks is a floor, and the SIGKILL crash experiments show
  process death, not power loss.
- Benchmarks are from a two-vCPU container and do not predict other hardware.

## Recovery and operations

- **An unkeyed mutation has no safe recovery from an uncertain outcome.** If
  the synchronisation covering a decision fails, that decision may or may not
  have reached the disk. With an idempotency key, retrying the identical
  request is exactly safe. Without one, there is no safe retry at all — the
  client must read back orders and balances to establish what happened. The
  API reports which case applies, but it cannot invent a key after the fact.
- **A projector that loses maintenance ownership reacquires it, but the
  reacquisition is not instantaneous.** Between losing the lease and taking a
  new one, the projector does not project. It also does not hold exclusion
  during that interval, so a rebuild started at exactly that moment can
  proceed; the projector then fails its cursor and history verification and
  fail-stops rather than writing over the rebuild. That is correct but
  disruptive, and there is no coordination beyond the advisory locks.
- **External replacement of a WAL directory is unsupported.** The genesis
  digest and history chain detect it and refuse to continue, which is the
  intended behaviour. Recovering from it requires an offline reset or a
  rebuild; there is no online path and none is planned.
- **Boundary coherence is bounded, not proven, per batch.** Each announced
  boundary is checked against the log size, against an O(1) arithmetic bound
  on how many decisions its byte offset could hold, and against the cursor's
  own established point. The full history hash is verified once at startup and
  deliberately not per batch — verifying it per batch would make every batch
  cost a walk of the whole log. A boundary that is wrong in a way all three
  cheap checks admit would be caught at the next startup, not at the batch.
- **The WAL lock is never removed automatically.** A live owner and a process
  that died holding the lock are indistinguishable from outside. A failed
  startup now releases ownership it acquired, but a hard kill does not, and
  recovering from that requires confirming no exchange is running and removing
  the file by hand.

## Future extensions, only if justified

Authentication and authorization; WebSocket market-data streaming; per-client
throttling; multiple trading pairs; WAL compaction and storage lifecycle
management; distributed deployment. None of these is implemented, and none
should be added without a measured reason.
