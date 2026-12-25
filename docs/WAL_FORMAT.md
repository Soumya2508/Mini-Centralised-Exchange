# WAL format specification

Normative for Stage D. **Specified before implementation**, per review 14 Part 5.

Resolved-result logging: a record carries the *decided outcome*, not the command
to be re-decided. Recovery applies recorded results and **never re-runs
matching**, so a later change to the matching rules cannot rewrite history, and
the future CQRS projector can apply financial changes without a matching engine.
Canonical command information is retained for audit and idempotency only.

---

## 1. Frame layout

Little-endian is not used anywhere; all integers are **big-endian**. Offsets in
bytes from the start of the frame.

```
 offset size field            notes
 ------ ---- ---------------- -------------------------------------------------
      0    4 magic            0x4D 0x43 0x58 0x57  ("MCXW")
      4    2 formatVersion    uint16  currently 1
      6    2 flags            uint16  reserved, MUST be 0
      8    4 payloadLength    uint32  1 .. 8_388_608 (8 MiB)
     12    4 headerCrc        uint32  CRC-32 of bytes 0..11 inclusive
     ------ ---- header is exactly 16 bytes ------
     16    N payload          UTF-8 JSON, exactly payloadLength bytes
   16+N    4 payloadCrc       uint32  CRC-32 of the payload bytes
 ------ ---- total frame size = 20 + payloadLength ------
```

**Why the header carries its own CRC.** `payloadLength` decides how many bytes
are read next, so it must be trustworthy *before* the read. Without
`headerCrc`, a corrupted length is indistinguishable from a torn tail: a length
inflated to 4 GiB looks like a frame whose payload simply has not been written
yet, and a length shrunk to 3 makes the next frame's bytes look like payload.
Verifying the header first separates the two cases, which is what review 14
§11.4 requires when distinguishing a permitted tail repair from corruption.

**CRC-32** is CRC-32/ISO-HDLC, as produced by Node's `zlib.crc32`, verified
against the standard check vector (`"123456789"` → `3421780262`). It detects
accidental corruption and is **not** authentication: it is not cryptographic,
carries no key, and a deliberate edit can be made to match. Nothing in recovery
treats a passing CRC as proof of authenticity.

**Maximum payload** is 8 MiB. A multi-maker sweep is the largest record and
grows with its fill count; 8 MiB is far above any sweep this engine can produce
(bounded by the queue and the book) while keeping a single corrupted length from
causing a huge allocation.

## 2. Payload

UTF-8 JSON. JSON is chosen over a binary encoding because it is inspectable with
`head` during an incident and needs no custom framework; the cost is size, which
Stage D measures rather than assumes. Every financial value is a **canonical
integer string** (`/^(0|-?[1-9][0-9]{0,39})$/`), never a JSON number, because
JSON numbers are IEEE-754 doubles and would silently round above 2^53.

Three payload types share these fields:

| field | type | notes |
|---|---|---|
| `schema` | number | payload schema version, currently 1 |
| `semver` | string | writer's semantic version, for forensics |
| `decisionSeq` | number | see §3 |
| `type` | `"genesis"` \| `"accepted"` \| `"rejected"` | |

### 2.1 `genesis` — exactly one, the first record

```json
{ "schema": 1, "semver": "1.0.0", "decisionSeq": 0, "type": "genesis",
  "market": { "base": "BTC", "quote": "USDT", "baseDecimals": 8, "quoteDecimals": 6,
              "tickSize": "10000", "lotSize": "10000" },
  "counters": { "nextTransactionSeq": "1", "nextOrderId": "1", "nextTradeId": "1" } }
```

The market is immutable for the life of the log. Recovery reconstructs it with
`createMarket` and **refuses to continue if it differs in any field** from the
market the process was configured with. Reinterpreting recorded amounts under a
different `baseDecimals` would silently rescale every balance in the log — the
same class of defect found in Stage B, where a market with `baseDecimals` 6
opened over a database written with 8.

### 2.2 `accepted`

```json
{ "schema": 1, "semver": "1.0.0", "decisionSeq": 4, "type": "accepted",
  "domain": "trading", "identity": "<canonical command identity>",
  "idempotencyKey": "abc" ,
  "userId": 1,
  "transaction": { ...ResolvedTransaction, every bigint as a canonical string... } }
```

`transaction` is the engine's own `ResolvedTransaction` — the already-decided
result, including `transactionSeq`, `acceptedOrder`, `trades`, `orderUpdates`,
`balanceUpdates`, `supplyUpdates`, `bookOperations` and `countersAfter`.
Recovery *applies* it. It does not plan it again.

`idempotencyKey` is `null` when the submission carried none. `domain` and
`userId` are required to rebuild the scoped key, since the scope is
`(domain, userId, key)` and the key alone does not identify it.

### 2.3 `rejected`

```json
{ "schema": 1, "semver": "1.0.0", "decisionSeq": 2, "type": "rejected",
  "domain": "trading", "identity": "...", "idempotencyKey": "abc", "userId": 1,
  "rejection": { "code": "INSUFFICIENT_BALANCE", "message": "..." } }
```

A deterministic business rejection. It advances **no** financial identifier and
carries no transaction. On recovery the decision is restored to the idempotency
registry so a retry under the same key is still rejected — even if later credits
would now make the order affordable.

## 3. Two sequences

`decisionSeq` is the WAL's own ordering and is **independent** of the engine's
`transactionSeq`. Every durable decision gets one; only accepted transactions
advance financial identifiers.

| decisionSeq | command | outcome | transactionSeq |
|---|---|---|---|
| 0 | — | genesis | — |
| 1 | credit | accepted | 1 |
| 2 | underfunded placement | rejected | none |
| 3 | credit | accepted | 2 |
| 4 | funded placement | accepted | 3 |

`decisionSeq` must be contiguous and strictly increasing from 0 with no gaps.
A gap means records are missing, which recovery must not paper over.

**What is never written:** pre-admission refusals (`invalid`, `queue-full`,
`registry-full`, `shutting-down`, `idempotency-conflict`) allocated nothing and
decided nothing. Internal failures and fail-stops are **not** written as
business decisions either — an outcome whose effect on state is unknown must
not be recorded as a completed decision. §10 of the review governs what happens
instead.

## 4. Decoding is validation, not assertion

A decoded payload is untrusted input that happens to have come from our own
disk. It is **never** cast into a domain type with a TypeScript assertion.
Every decoded record is checked for:

- payload shape — exact key sets, no unexpected keys, plain objects only
  (descriptor-based, so an accessor cannot run);
- canonical integer strings, converted with range checks;
- financial bounds — price, quantity, balance, supply, notional;
- identifiers — positive safe integers, within their declared maxima;
- enums — side, status, book-operation kind, transaction kind, domain;
- tick and lot alignment of every price and quantity;
- exact settlement arithmetic, recomputed from price and quantity;
- transaction relationships — the quantity identity
  (`original = executed + cancelled + open`), status agreement with those
  quantities, trades referencing the accepted order, `countersAfter` consistent
  with the identifiers the transaction actually allocated, and
  `expectedPredecessorSeq` matching the previous accepted transaction.

A record failing any of these is **corrupt**, not merely unparseable, and §11.4
of the review applies: fail closed, preserve the log.

## 5. Version handling

`formatVersion` and `schema` are checked before anything else is interpreted. An
unsupported value is a hard failure — never a best-effort read. The writer
records `semver` so an incident can identify which build produced a record, but
`semver` is never used to decide whether a record is acceptable.

## 6. Durability vocabulary

Four distinct states, kept distinct in code and in reporting:

1. **Appended** — bytes handed to the kernel. A `write` may transfer fewer
   bytes than requested, so appends loop until the frame is complete.
2. **Durable** — `fsync` on the log file has returned, and for a newly created
   file its directory has been fsynced too, so the name itself survives.
3. **Applied** — authoritative in-memory state reflects the transaction.
4. **Projected** — the future CQRS read model reflects it. Not Stage D.

A caller is acknowledged only after *durable* and *applied*. A successful
process-kill test demonstrates (1)–(3) under that failure model; it does **not**
demonstrate power-loss durability, which depends on the device honouring cache
flushes and is not established by any test here.
