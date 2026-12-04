-- What the indexer has read from the ledger. Facts only: every row can be read
-- again from the Mirror Node, and nothing derived from them is stored. Payment
-- and receipt states are worked out when they are asked for.
--
-- IF NOT EXISTS: databases made before goose already hold these tables, and
-- this migration takes them over as they are.

-- +goose Up

-- How far each source has been read.
CREATE TABLE IF NOT EXISTS cursors (
    source     TEXT PRIMARY KEY,  -- 'transfers:<account>:<asset>' or 'topic:<topic>'
    position   BIGINT NOT NULL,   -- transfers: consensus time of the last entry read, in nanoseconds;
                                  -- topic: sequence number of the last message read
    checked_ns BIGINT             -- topic: the Mirror Node had taken in the ledger up to this time when a
                                  -- read that reached the topic's end began, in nanoseconds
);

CREATE TABLE IF NOT EXISTS payments (
    tx_id        TEXT PRIMARY KEY,  -- Mirror Node form, 0.0.x-seconds-nanos
    consensus_ns BIGINT NOT NULL,   -- consensus time, nanoseconds since the epoch
    payer        TEXT NOT NULL,
    payee        TEXT NOT NULL,
    asset        TEXT NOT NULL,     -- 0.0.0 is HBAR, otherwise a token ID
    amount       BIGINT NOT NULL CHECK (amount > 0)  -- smallest unit of the asset
);

CREATE INDEX IF NOT EXISTS payments_asset_consensus ON payments (asset, consensus_ns DESC);

-- Every usage.receipt on the receipt log, valid or not.
CREATE TABLE IF NOT EXISTS receipts (
    topic_id     TEXT NOT NULL,
    seq          BIGINT NOT NULL,   -- sequence number on the topic
    consensus_ns BIGINT NOT NULL,
    posted_by    TEXT NOT NULL,     -- account that paid for the message, set by the network
    tx_id        TEXT NOT NULL,     -- the payment it names, Mirror Node form
    amount       TEXT NOT NULL,     -- as the receipt states it, smallest unit
    duplicate    BOOLEAN NOT NULL,  -- an earlier receipt names the same payment, sender and amount
    message      TEXT NOT NULL,     -- the message as posted
    PRIMARY KEY (topic_id, seq)
);

-- One first receipt per payment, sender and amount: a stranger's receipt has
-- another sender, so it cannot take the provider's place.
CREATE UNIQUE INDEX IF NOT EXISTS receipts_first
    ON receipts (topic_id, tx_id, posted_by, amount) WHERE NOT duplicate;
CREATE INDEX IF NOT EXISTS receipts_tx_id ON receipts (tx_id);

-- +goose Down

DROP TABLE IF EXISTS receipts;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS cursors;
