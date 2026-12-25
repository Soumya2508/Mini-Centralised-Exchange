-- =====================================================================
-- Stage G: PostgreSQL READ MODEL
-- =====================================================================
--
-- This schema is DERIVED and REBUILDABLE. It is not authoritative for
-- anything. The write-ahead log is authoritative; every row here is a
-- projection of resolved WAL records, and the whole schema can be
-- dropped and rebuilt from the log without losing an acknowledged
-- transaction.
--
-- It lives in its own namespace so Stage B's authoritative tables -
-- which are a separate benchmark baseline and remain untouched - cannot
-- be confused with it or overwritten by it.
--
-- ── What the projector may and may not do ────────────────────────
--
-- The projector applies RECORDED RESULTS. It never re-runs matching,
-- never re-evaluates a business decision, never allocates an
-- identifier, and never writes to the WAL. Every value here was decided
-- by the single writer and is copied, not derived.
--
-- ── NUMERIC, NaN and rounding ────────────────────────────────────
--
-- The same hazards as Stage B apply and the same defences are used:
-- NUMERIC orders NaN ABOVE every non-NaN value, so a lower bound alone
-- does not exclude it and every financial column carries both bounds.
-- NUMERIC(38,0) also ROUNDS fractional input rather than rejecting it,
-- so canonical integer-string validation at the application boundary is
-- load-bearing rather than decorative.
--
-- ── Staleness is structural, not incidental ──────────────────────
--
-- Every row is as of the cursor's decision sequence. A reader that
-- needs a transactionally current balance must ask the writer; this
-- schema cannot answer that and does not pretend to.

CREATE SCHEMA IF NOT EXISTS readmodel;

-- ── Market metadata ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS readmodel.market (
  only_row        BOOLEAN       PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  base            TEXT          NOT NULL CHECK (length(base)  BETWEEN 1 AND 16),
  quote           TEXT          NOT NULL CHECK (length(quote) BETWEEN 1 AND 16),
  base_decimals   SMALLINT      NOT NULL CHECK (base_decimals  BETWEEN 0 AND 18),
  quote_decimals  SMALLINT      NOT NULL CHECK (quote_decimals BETWEEN 0 AND 18),
  tick_size       NUMERIC(38,0) NOT NULL CHECK (tick_size > 0 AND tick_size <= 1e18 AND tick_size <> 'NaN'),
  lot_size        NUMERIC(38,0) NOT NULL CHECK (lot_size  > 0 AND lot_size  <= 1e18 AND lot_size  <> 'NaN')
);

-- ── Accounts ─────────────────────────────────────────────────────
--
-- Account existence is tracked separately from balances, exactly as the
-- engine tracks it: an account can exist with no non-zero balance row,
-- and conflating the two silently loses accounts.
CREATE TABLE IF NOT EXISTS readmodel.accounts (
  user_id   BIGINT PRIMARY KEY CHECK (user_id > 0 AND user_id <= 9007199254740991)
);

-- ── Balances ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS readmodel.balances (
  user_id    BIGINT        NOT NULL REFERENCES readmodel.accounts(user_id),
  asset      TEXT          NOT NULL CHECK (length(asset) BETWEEN 1 AND 16),
  available  NUMERIC(38,0) NOT NULL CHECK (available >= 0 AND available <= 1e30 AND available <> 'NaN'),
  locked     NUMERIC(38,0) NOT NULL CHECK (locked    >= 0 AND locked    <= 1e30 AND locked    <> 'NaN'),
  PRIMARY KEY (user_id, asset)
);

-- ── Credited supply ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS readmodel.supply (
  asset   TEXT          PRIMARY KEY CHECK (length(asset) BETWEEN 1 AND 16),
  supply  NUMERIC(38,0) NOT NULL CHECK (supply >= 0 AND supply <= 1e30 AND supply <> 'NaN')
);

-- ── Orders: every order ever created, with its latest state ──────
--
-- Terminal orders are RETAINED. Deleting a filled or cancelled order
-- would make the trade history reference rows that no longer exist and
-- would destroy the historical-order query the dashboard needs.
CREATE TABLE IF NOT EXISTS readmodel.orders (
  order_id       BIGINT        PRIMARY KEY CHECK (order_id > 0 AND order_id <= 9007199254740991),
  user_id        BIGINT        NOT NULL REFERENCES readmodel.accounts(user_id),
  side           TEXT          NOT NULL CHECK (side IN ('buy','sell')),
  price          NUMERIC(38,0) NOT NULL CHECK (price > 0 AND price <= 1e18 AND price <> 'NaN'),
  original_qty   NUMERIC(38,0) NOT NULL CHECK (original_qty > 0 AND original_qty <= 1e18 AND original_qty <> 'NaN'),
  executed_qty   NUMERIC(38,0) NOT NULL CHECK (executed_qty >= 0 AND executed_qty <= 1e18 AND executed_qty <> 'NaN'),
  open_qty       NUMERIC(38,0) NOT NULL CHECK (open_qty     >= 0 AND open_qty     <= 1e18 AND open_qty     <> 'NaN'),
  cancelled_qty  NUMERIC(38,0) NOT NULL CHECK (cancelled_qty>= 0 AND cancelled_qty<= 1e18 AND cancelled_qty<> 'NaN'),
  status         TEXT          NOT NULL CHECK (status IN ('OPEN','PARTIALLY_FILLED','FILLED','CANCELLED')),
  -- The decision that last changed this row, for as-of reporting.
  decision_seq   BIGINT        NOT NULL CHECK (decision_seq >= 0),

  -- Row-local facts the database CAN enforce.
  CONSTRAINT orders_quantity_identity
    CHECK (original_qty = executed_qty + open_qty + cancelled_qty),
  CONSTRAINT orders_status_agrees CHECK (
    (status = 'OPEN'             AND executed_qty = 0 AND open_qty > 0  AND cancelled_qty = 0) OR
    (status = 'PARTIALLY_FILLED' AND executed_qty > 0 AND open_qty > 0  AND cancelled_qty = 0) OR
    (status = 'FILLED'           AND executed_qty > 0 AND open_qty = 0  AND cancelled_qty = 0) OR
    (status = 'CANCELLED'        AND open_qty = 0 AND cancelled_qty > 0)
  )
);

-- Depth comes from aggregating resting orders. A partial index keeps it
-- proportional to the live book rather than to all history, which is
-- what makes a separate materialized depth table unnecessary here.
CREATE INDEX IF NOT EXISTS orders_resting_idx
  ON readmodel.orders (side, price, order_id)
  WHERE open_qty > 0;
CREATE INDEX IF NOT EXISTS orders_by_user_idx
  ON readmodel.orders (user_id, order_id DESC);
CREATE INDEX IF NOT EXISTS orders_open_by_user_idx
  ON readmodel.orders (user_id, order_id DESC)
  WHERE open_qty > 0;

-- ── Complete recorded trade history ──────────────────────────────
-- Every column is copied from the recorded TradeRecord. Buyer/seller and
-- buy/sell order identifiers are stored as recorded rather than derived
-- from taker/maker roles, because deriving them would be a second
-- interpretation of a decision the writer has already made.
--
-- Self-trading is PERMITTED by Stage A policy, so buyer_user_id may
-- equal seller_user_id and no constraint forbids it.
CREATE TABLE IF NOT EXISTS readmodel.trades (
  trade_id        BIGINT        PRIMARY KEY CHECK (trade_id > 0 AND trade_id <= 9007199254740991),
  decision_seq    BIGINT        NOT NULL CHECK (decision_seq > 0),
  transaction_seq BIGINT        NOT NULL CHECK (transaction_seq > 0),
  maker_order_id  BIGINT        NOT NULL REFERENCES readmodel.orders(order_id),
  taker_order_id  BIGINT        NOT NULL REFERENCES readmodel.orders(order_id),
  buy_order_id    BIGINT        NOT NULL REFERENCES readmodel.orders(order_id),
  sell_order_id   BIGINT        NOT NULL REFERENCES readmodel.orders(order_id),
  buyer_user_id   BIGINT        NOT NULL REFERENCES readmodel.accounts(user_id),
  seller_user_id  BIGINT        NOT NULL REFERENCES readmodel.accounts(user_id),
  -- The MAKER's price: execution happens at the resting order's price.
  price           NUMERIC(38,0) NOT NULL CHECK (price > 0 AND price <= 1e18 AND price <> 'NaN'),
  quantity        NUMERIC(38,0) NOT NULL CHECK (quantity > 0 AND quantity <= 1e18 AND quantity <> 'NaN'),
  -- settle(price, quantity) as recorded - never recomputed here.
  quote_amount    NUMERIC(38,0) NOT NULL CHECK (quote_amount >= 0 AND quote_amount <= 1e30 AND quote_amount <> 'NaN')
);

CREATE INDEX IF NOT EXISTS trades_recent_idx ON readmodel.trades (trade_id DESC);
CREATE INDEX IF NOT EXISTS trades_by_decision_idx ON readmodel.trades (decision_seq);
CREATE INDEX IF NOT EXISTS trades_by_buyer_idx ON readmodel.trades (buyer_user_id, trade_id DESC);
CREATE INDEX IF NOT EXISTS trades_by_seller_idx ON readmodel.trades (seller_user_id, trade_id DESC);

-- ── Projection cursor and history binding ────────────────────────
--
-- ONE row. The cursor is authoritative for where the projector resumes,
-- and it is advanced in the SAME transaction as the data it describes -
-- never in memory, never in a separate file. If the two could diverge,
-- a crash between them would either duplicate or lose projected effects.
--
-- The history binding is an incrementally maintained hash CHAIN over
-- consumed record bytes: chain(n) = SHA256(chain(n-1) || frame_bytes).
-- It is advanced with the cursor, so it never requires rehashing the
-- whole log, and it is verified against the WAL on startup. This binds
-- the projection to one specific history: a replaced or diverged log
-- fails verification rather than silently mixing projections.
CREATE TABLE IF NOT EXISTS readmodel.projection_cursor (
  only_row        BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  -- The last fully applied decision, and the byte offset just past it.
  decision_seq    BIGINT  NOT NULL CHECK (decision_seq >= 0),
  wal_offset      BIGINT  NOT NULL CHECK (wal_offset >= 0),
  -- The hash chain as of that offset.
  history_chain   TEXT    NOT NULL CHECK (history_chain ~ '^[0-9a-f]{64}$'),
  -- Which log this projection belongs to: the genesis frame's digest.
  genesis_digest  TEXT    NOT NULL CHECK (genesis_digest ~ '^[0-9a-f]{64}$'),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
