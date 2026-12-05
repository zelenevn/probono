-- Every movement of an asset on a grant's account. Facts only, as in the
-- tables before: a row is what one transaction did to one grant account in
-- one asset, as the ledger shows it. Payments are no longer stored: a payment
-- is a transfer of a certain shape, picked out when payments are asked for,
-- and contributions and refunds can be picked out of the same rows later
-- without reading the accounts again.
--
-- A transfer gets an id, counted up in the order the indexer stores them: the
-- cursor the API pages payments by. The natural key stays unique, for the
-- ON CONFLICT that makes reading a page again harmless.
--
-- The payments stored before were read from one account set by the
-- indexer's settings, not from the grants' accounts. They go, with every
-- transfers cursor, and the grants' accounts are read from their creation.
-- Receipts stay as they are: one that names a payment no grant's account
-- made names no payment now.

-- +goose Up

CREATE TABLE transfers (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account      TEXT NOT NULL,     -- the grant account the transfer was read for
    tx_id        TEXT NOT NULL,     -- Mirror Node form, 0.0.x-seconds-nanos
    consensus_ns BIGINT NOT NULL,   -- consensus time, nanoseconds since the epoch
    fee_payer    TEXT NOT NULL,     -- the account in the transaction ID, which paid its fee
    asset        TEXT NOT NULL,     -- 0.0.0 is HBAR, otherwise a token ID
    -- The account's net change in the asset, smallest unit: negative for a
    -- debit. Never the least bigint, so every amount can be negated.
    amount       BIGINT NOT NULL CHECK (amount <> 0 AND amount > -9223372036854775808),
    memo         TEXT NOT NULL,     -- the transaction memo
    -- The other accounts' net changes in the asset, none 0, ordered by
    -- account ID as text: [{"account": "0.0.x", "amount": n}, ...].
    others       JSONB NOT NULL CHECK (jsonb_typeof(others) = 'array'),
    UNIQUE (account, asset, tx_id)
);

-- Payments: debits in an asset whose fee one account paid, newest first.
CREATE INDEX transfers_debits ON transfers (asset, fee_payer, id DESC) WHERE amount < 0;
-- The payment a receipt names.
CREATE INDEX transfers_tx_id ON transfers (tx_id);

DROP TABLE payments;
DELETE FROM cursors WHERE source LIKE 'transfers:%';

-- +goose Down

DROP TABLE transfers;
-- The cursors go with the rows they were read for, so what comes back is read
-- again from its start rather than past what was dropped.
DELETE FROM cursors WHERE source LIKE 'transfers:%';

-- As 00001 made it and 00002 numbered it, id last, where 00002 added it.
CREATE TABLE payments (
    tx_id        TEXT NOT NULL,
    consensus_ns BIGINT NOT NULL,
    payer        TEXT NOT NULL,
    payee        TEXT NOT NULL,
    asset        TEXT NOT NULL,
    amount       BIGINT NOT NULL CHECK (amount > 0),
    id           BIGINT GENERATED ALWAYS AS IDENTITY,
    CONSTRAINT payments_pkey PRIMARY KEY (id),
    CONSTRAINT payments_tx_id_key UNIQUE (tx_id)
);

CREATE INDEX payments_asset_id ON payments (asset, id DESC);
