# Stage F — Snapshots and incremental recovery

## The problem, stated precisely

By the end of Stage E every acknowledged decision was durable and recovery
reconstructed state by replaying the whole write-ahead log. That is correct and
it stays correct — but startup time grows with total history forever. Measured
on this container, full replay costs **134 ms for 20,001 decisions** and the
cost per decision is roughly flat, so a log of a few million decisions means a
startup measured in minutes, during which the exchange admits nothing.

The problem is not durability. It is **time to admit orders after a restart**.

## The constraints that make a snapshot the answer

Four constraints together rule out the alternatives:

1. **The log must stay authoritative.** Whatever we add must be an
   optimisation that can be deleted without losing an acknowledged
   transaction. This rules out writing state to a database and treating that
   as the source of truth.
2. **Recovery must not trust the checkpoint blindly.** A file in a directory is
   not evidence. It can be stale, truncated, hand-edited, or copied in from a
   different exchange. So a checkpoint must carry enough information to be
   *refused*, and recovery must have somewhere to fall back to.
3. **Taking one must not corrupt the thing it describes.** A checkpoint is
   taken while the exchange is running, so it must be a coherent read at a
   known point in the decision sequence, not a smear across mutations.
4. **Publication must be atomic.** A reader must never see a half-written
   checkpoint, and a crash during publication must leave either the old
   checkpoint or the new one — never a mixture.

Given (1) and (2), the only shape that fits is: **a self-describing file that
names the decision sequence it covers and binds itself to the exact history it
was taken from, which recovery may discard at any time in favour of the log.**

## Structural setup

- **`snapshot.ts`** — a snapshot is one framed, checksummed file in
  `snapshots/`, named for the decision sequence it covers. It holds the market,
  the schema version, the covering `decisionSeq` and `walOffset`, a digest of
  the WAL prefix it covers, the full account/supply/order/counter state, and
  the retained idempotency decisions.
- **Publication** is temp file → fsync → rename → directory fsync. The rename
  is the moment the checkpoint becomes discoverable; before it, nothing is.
- **`incremental.ts`** — bounded chunked scanning, so replaying a tail does not
  require holding the log in memory.
- **`ExchangeEngine.restore`** and `Accounts/OrderStore/OrderBook.restore` —
  rebuild state into an empty instance, validating at the door and then
  checking all ten invariants before the engine is usable.
- **`DurableExchange.open`** — ownership, then newest-first checkpoint
  selection, then streaming replay of the tail, then invariants, then
  admission.

## What snapshot-assisted recovery verifies, and what it trusts

This section is the honest boundary of the mechanism. It matters because a
checkpoint lets recovery *skip reading* history, and anything skipped is
necessarily trusted rather than checked.

**Verified at load time:**

- the file's frame magic, format and CRC — so truncation and bit rot are caught
- the schema version
- eight market fields against the configured market
- that the filename's decision sequence matches the contents
- that `walOffset` lands exactly on a frame boundary in the current log
- that the digest of the current log's prefix up to `walOffset` matches the
  digest recorded in the checkpoint — this is the history binding
- every structural and arithmetic property of the restored state: canonical
  integers, price and quantity alignment, quantity identity, status agreement,
  duplicate ids, balance ceilings, supply range, and **conservation at the
  door** (balances must sum to supply)
- all ten engine invariants after restore, before any admission

**Verified during tail replay:** every decision after the checkpoint is decoded,
semantically validated against the live state, and applied — exactly as in a
full replay. Corruption in the tail stays fail-closed; a checkpoint cannot hide
it.

**Trusted, not verified:**

- **The semantic history of the covered prefix.** Recovery confirms those bytes
  are the same bytes the checkpoint was taken from; it does not re-derive the
  state from them. If a checkpoint was produced by a faulty engine build, a
  later recovery using it inherits that state and only catches it if it
  violates an invariant.
- **Two histories with identical covered prefixes are indistinguishable**, and
  this is correct rather than a gap: if the bytes are the same, the states are
  the same, so a checkpoint of one genuinely is a checkpoint of the other. The
  verification suite demonstrates this directly — a snapshot copied between two
  directories built from identical commands is *accepted*, and the same copy
  between genuinely different same-length histories is *refused* on the digest.
- **Bytes beyond `walOffset` in the covered prefix are not read at all**, which
  is the entire point; the tail is read in full.

The recovery path is therefore a reduction in *work*, never a reduction in
*evidence about the tail*, and a deliberate reduction in evidence about the
prefix, bounded by a cryptographic-strength-independent byte digest.

## What Stage F does not do

No WAL retirement, compaction, segmentation, background copy-on-write capture,
replication, or distributed coordination. The log still holds all history; a
checkpoint only lets recovery skip reading most of it. Snapshot capture pauses
mutation, which is acceptable at the state sizes measured and would not be at
much larger ones — see the benchmarks.
