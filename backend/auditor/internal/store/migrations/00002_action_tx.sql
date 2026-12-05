-- A delisting action that sends a transaction (ENS) keeps its hash here,
-- saved before the transaction is sent: after a restart the auditor looks
-- that transaction up before it thinks of sending another.

-- +goose Up

ALTER TABLE delisting_actions
    ADD COLUMN tx_hash    TEXT,
    ADD COLUMN tx_sent_at TIMESTAMPTZ,
    ADD CHECK ((tx_hash IS NULL) = (tx_sent_at IS NULL));

-- +goose Down

ALTER TABLE delisting_actions
    DROP COLUMN tx_sent_at,
    DROP COLUMN tx_hash;
