-- +goose Up
CREATE TABLE receipts (
    payment     TEXT PRIMARY KEY,
    message     BYTEA NOT NULL,
    attempt     TEXT,
    valid_start TIMESTAMPTZ,
    failures    INT NOT NULL DEFAULT 0,
    next_at     TIMESTAMPTZ NOT NULL,
    lease_token TEXT,
    lease_until TIMESTAMPTZ,
    imported    BOOLEAN NOT NULL DEFAULT FALSE,
    queued_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    posted_at   TIMESTAMPTZ,
    topic_seq   BIGINT,
    CHECK ((attempt IS NULL) = (valid_start IS NULL)),
    CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

CREATE INDEX receipts_pending ON receipts (payment) WHERE posted_at IS NULL;

-- +goose Down
DROP TABLE receipts;
