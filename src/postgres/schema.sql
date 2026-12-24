-- =====================================================================
-- Stage B: PostgreSQL-authoritative exchange schema
-- =====================================================================
--
-- PostgreSQL owns balances, orders, supply and counters. Nothing here
-- mirrors an in-memory engine; this IS the state.
--
-- ── On CHECK constraints and NaN ─────────────────────────────────
--
-- NUMERIC can hold NaN, and PostgreSQL orders NaN ABOVE every non-NaN
-- value. Verified on 16.15:
--
--     'NaN'::numeric > 0        -> true     <-- a positive check passes!
--     'NaN'::numeric <= 1e30    -> false    <-- an upper bound rejects it
--     'NaN'::numeric = 'NaN'    -> true     (unlike float NaN)
--
-- So a lower bound alone does NOT reject NaN. Every financial column
-- therefore carries BOTH bounds, and the upper bound is what actually
-- excludes NaN. An explicit `<> 'NaN'` is included for the reader.
--
-- NUMERIC(38,0) also ROUNDS fractional input rather than rejecting it:
-- 1.7 becomes 2. The database cannot catch that, so canonical
-- integer-string validation at the application boundary is load-bearing,
-- not decorative.
--
-- ── What these constraints do and do not guarantee ───────────────
--
-- Row-local facts only: bounds, the quantity identity, status agreeing
-- with quantities. Cross-row guarantees - aggregate reservations,
-- asset conservation, an uncrossed book - CANNOT be expressed as simple
-- CHECKs. They are established by transaction logic and verified by the
-- diagnostic invariant scan, exactly as in Stage A.

-- ── Domain bounds, matching Stage A ──────────────────────────────
--   MAX_PRICE/MAX_QUANTITY = 1e18, MAX_BALANCE/MAX_SUPPLY = 1e30
--   Identifiers stay inside Number.MAX_SAFE_INTEGER (9007199254740991)
--   so they survive the Stage A interface, which uses JS numbers.

CREATE TABLE IF NOT EXISTS market (
  only_row        BOOLEAN       PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  base            TEXT          NOT NULL CHECK (length(base)  BETWEEN 1 AND 16),
  quote           TEXT          NOT NULL CHECK (length(quote) BETWEEN 1 AND 16),
  base_decimals   SMALLINT      NOT NULL CHECK (base_decimals  BETWEEN 0 AND 18),
  quote_decimals  SMALLINT      NOT NULL CHECK (quote_decimals BETWEEN 0 AND 18),
  tick_size       NUMERIC(38,0) NOT NULL CHECK (tick_size > 0 AND tick_size <= 1e18 AND tick_size <> 'NaN'),
  lot_size        NUMERIC(38,0) NOT NULL CHECK (lot_size  > 0 AND lot_size  <= 1e18 AND lot_size  <> 'NaN'),
  max_notional    NUMERIC(38,0) NOT NULL CHECK (max_notional > 0 AND max_notional <= 1e30 AND max_notional <> 'NaN'),
  CONSTRAINT market_assets_distinct CHECK (quote <> base),
  -- The exactness condition: settlement must divide without remainder.
  CONSTRAINT market_exactness CHECK (mod(tick_size * lot_size, pow(10::NUMERIC, base_decimals)) = 0)
);

CREATE TABLE IF NOT EXISTS account (
  user_id    BIGINT      PRIMARY KEY
                         CHECK (user_id >= 1 AND user_id <= 9007199254740991),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS asset_supply (
  asset    TEXT          PRIMARY KEY,
  credited NUMERIC(38,0) NOT NULL
             CHECK (credited >= 0 AND credited <= 1e30 AND credited <> 'NaN')
);

CREATE TABLE IF NOT EXISTS balance (
  user_id   BIGINT        NOT NULL REFERENCES account(user_id),
  asset     TEXT          NOT NULL REFERENCES asset_supply(asset),
  available NUMERIC(38,0) NOT NULL
              CHECK (available >= 0 AND available <= 1e30 AND available <> 'NaN'),
  locked    NUMERIC(38,0) NOT NULL
              CHECK (locked    >= 0 AND locked    <= 1e30 AND locked    <> 'NaN'),
  PRIMARY KEY (user_id, asset),
  CONSTRAINT balance_combined_limit CHECK (available + locked <= 1e30)
);

-- ── Counters: the global serialization gate ──────────────────────
--
-- Not merely an identifier allocator. Every state-changing exchange
-- command takes a row-exclusive lock on this single row BEFORE reading
-- any mutable trading state, which is what serializes commands. See
-- docs/POSTGRES_BASELINE_DESIGN.md on why maker-row locking alone is
-- insufficient (two crossing orders against an empty book have no maker
-- row to lock).
--
-- Allocation is transactional, so a rolled-back command consumes no
-- identifier. A SEQUENCE would not give that: a rollback keeps the value
-- it drew, verified as ids 1 and 3 with 2 lost.
CREATE TABLE IF NOT EXISTS counters (
  only_row             BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
  next_transaction_seq BIGINT NOT NULL CHECK (next_transaction_seq BETWEEN 1 AND 9007199254740991),
  next_order_id        BIGINT NOT NULL CHECK (next_order_id        BETWEEN 1 AND 9007199254740991),
  next_trade_id        BIGINT NOT NULL CHECK (next_trade_id        BETWEEN 1 AND 9007199254740991)
);

DO $$ BEGIN
  CREATE TYPE order_side AS ENUM ('buy', 'sell');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE order_status AS ENUM ('OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE transaction_kind AS ENUM ('credit', 'place', 'cancel');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- transaction_log must exist before trade, which references it.
CREATE TABLE IF NOT EXISTS transaction_log (
  transaction_seq BIGINT           PRIMARY KEY
                                   CHECK (transaction_seq BETWEEN 1 AND 9007199254740991),
  kind            transaction_kind NOT NULL,
  user_id         BIGINT           NOT NULL REFERENCES account(user_id),
  applied_at      TIMESTAMPTZ      NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_ (
  order_id      BIGINT        PRIMARY KEY
                              CHECK (order_id BETWEEN 1 AND 9007199254740991),
  user_id       BIGINT        NOT NULL REFERENCES account(user_id),
  side          order_side    NOT NULL,
  price         NUMERIC(38,0) NOT NULL
                  CHECK (price > 0 AND price <= 1e18 AND price <> 'NaN'),
  original_qty  NUMERIC(38,0) NOT NULL
                  CHECK (original_qty > 0 AND original_qty <= 1e18 AND original_qty <> 'NaN'),
  open_qty      NUMERIC(38,0) NOT NULL
                  CHECK (open_qty      >= 0 AND open_qty      <= 1e18 AND open_qty      <> 'NaN'),
  executed_qty  NUMERIC(38,0) NOT NULL
                  CHECK (executed_qty  >= 0 AND executed_qty  <= 1e18 AND executed_qty  <> 'NaN'),
  cancelled_qty NUMERIC(38,0) NOT NULL
                  CHECK (cancelled_qty >= 0 AND cancelled_qty <= 1e18 AND cancelled_qty <> 'NaN'),
  status        order_status  NOT NULL,
  -- The transaction_seq that CREATED this order. Distinct from order_id:
  -- order ids are consumed only by accepted placements, while transaction
  -- sequences are consumed by every accepted command, so the two diverge
  -- as soon as one credit or cancellation is accepted.
  --
  -- It does NOT make a historical ResolvedTransaction reconstructible. The
  -- tables hold CURRENT state plus trades; they do not hold the balance
  -- values as of each past transaction, the over-reservation refund, or an
  -- order's state at the moment some later transaction touched it. What is
  -- reconstructible is which transaction created an order and which trades
  -- belong to which transaction. Full historical reconstruction is the
  -- write-ahead log's job, and duplicating history here to support a
  -- stronger claim would be the wrong fix.
  created_seq   BIGINT        NOT NULL REFERENCES transaction_log(transaction_seq),
  CONSTRAINT order_quantity_identity
    CHECK (original_qty = executed_qty + cancelled_qty + open_qty),
  CONSTRAINT order_status_agrees CHECK (
    CASE status
      WHEN 'OPEN'             THEN open_qty = original_qty AND executed_qty = 0 AND cancelled_qty = 0
      WHEN 'PARTIALLY_FILLED' THEN open_qty > 0 AND executed_qty > 0 AND cancelled_qty = 0
      WHEN 'FILLED'           THEN open_qty = 0 AND executed_qty = original_qty AND cancelled_qty = 0
      WHEN 'CANCELLED'        THEN open_qty = 0 AND cancelled_qty > 0
    END
  )
);

CREATE TABLE IF NOT EXISTS trade (
  trade_id        BIGINT        PRIMARY KEY
                                CHECK (trade_id BETWEEN 1 AND 9007199254740991),
  transaction_seq BIGINT        NOT NULL REFERENCES transaction_log(transaction_seq),
  maker_order_id  BIGINT        NOT NULL REFERENCES order_(order_id),
  taker_order_id  BIGINT        NOT NULL REFERENCES order_(order_id),
  buyer_user_id   BIGINT        NOT NULL REFERENCES account(user_id),
  seller_user_id  BIGINT        NOT NULL REFERENCES account(user_id),
  buy_order_id    BIGINT        NOT NULL REFERENCES order_(order_id),
  sell_order_id   BIGINT        NOT NULL REFERENCES order_(order_id),
  price           NUMERIC(38,0) NOT NULL
                    CHECK (price > 0 AND price <= 1e18 AND price <> 'NaN'),
  quantity        NUMERIC(38,0) NOT NULL
                    CHECK (quantity > 0 AND quantity <= 1e18 AND quantity <> 'NaN'),
  quote_amount    NUMERIC(38,0) NOT NULL
                    CHECK (quote_amount >= 0 AND quote_amount <= 1e30 AND quote_amount <> 'NaN'),
  -- Trades are emitted in order within a transaction; this preserves it.
  seq_in_transaction INTEGER NOT NULL CHECK (seq_in_transaction >= 0),
  CONSTRAINT trade_distinct_orders CHECK (maker_order_id <> taker_order_id),
  UNIQUE (transaction_seq, seq_in_transaction)
);

-- ── Indexes ──────────────────────────────────────────────────────
--
-- Two partial indexes over LIVE orders only, one per side, each in
-- price-time order. They shrink as orders fill, which is the storage
-- analogue of Stage A's OrderBook indexing only what can still execute.
CREATE INDEX IF NOT EXISTS order_resting_bid
  ON order_ (price DESC, order_id ASC)
  WHERE side = 'buy' AND open_qty > 0;

CREATE INDEX IF NOT EXISTS order_resting_ask
  ON order_ (price ASC, order_id ASC)
  WHERE side = 'sell' AND open_qty > 0;

-- For the aggregate-reservation invariant, which groups live orders by
-- owner. Justified by that scan alone; it is not on the command path.
CREATE INDEX IF NOT EXISTS order_live_by_user
  ON order_ (user_id)
  WHERE open_qty > 0;
