-- The auditor's state and the queue between the auditor and its workers.
--
-- The auditor writes everything except what a worker reports: a worker only
-- claims jobs, stores results and writes its heartbeat. Scores can be worked
-- out again from the receipt log; the auditor does so at every start.

-- +goose Up

-- The network, account and topic this database was first used with. One row.
-- The outbox remembers what was posted; counted against another topic or
-- account it would give scores no reader of the topic could reproduce.
CREATE TABLE binding (
    id       BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    network  TEXT NOT NULL,
    account  TEXT NOT NULL,
    topic    TEXT NOT NULL,
    bound_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per provider that is in the registry file or has a result.
CREATE TABLE providers (
    name            TEXT PRIMARY KEY,
    account         TEXT,                          -- from the registry; NULL when only the topic names the provider
    registered      BOOLEAN NOT NULL DEFAULT FALSE, -- in the registry file at the last start
    score           INT NOT NULL DEFAULT 60,       -- rating.Start
    passes          INT NOT NULL DEFAULT 0,
    fails           INT NOT NULL DEFAULT 0,
    delisted        BOOLEAN NOT NULL DEFAULT FALSE,
    delisted_reason TEXT
);

-- Every accepted audit. id is the order of acceptance. request and response
-- are the lab's text: they are never logged and never served.
CREATE TABLE audits (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tx_id       TEXT NOT NULL UNIQUE,   -- Mirror Node form, no leading zeros in the seconds
    provider    TEXT NOT NULL REFERENCES providers (name),
    payee       TEXT NOT NULL,
    grant_id    TEXT,
    model       TEXT NOT NULL,          -- the name the receipt carries
    model_hash  TEXT NOT NULL,
    request     BYTEA NOT NULL,         -- the canonical inference request, as JSON
    response    BYTEA NOT NULL,         -- the provider's answer, as reported
    receipt     BYTEA NOT NULL,         -- the usage.receipt, canonical
    res_hash    TEXT NOT NULL,          -- the receipt's resHash: what a reference run must give
    state       TEXT NOT NULL DEFAULT 'accepted' CHECK (state IN ('accepted', 'settled')),
    verdict     TEXT CHECK (verdict IN ('pass', 'fail')),
    similarity  INT,                    -- the better of the runs', per mille
    metric      TEXT,                   -- the name of the similarity metric
    runs        JSONB,                  -- the runs the verdict was worked out from
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    settled_at  TIMESTAMPTZ,
    CHECK ((state = 'settled') = (verdict IS NOT NULL))
);

-- One job per audit, written with it. A worker claims a job for a lease; a
-- claimed job whose lease ran out can be claimed again.
CREATE TABLE jobs (
    audit_id    BIGINT PRIMARY KEY REFERENCES audits (id),
    model_hash  TEXT NOT NULL,
    state       TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'claimed', 'done')),
    claimed_by  TEXT,
    claimed_at  TIMESTAMPTZ,
    lease_until TIMESTAMPTZ,
    attempts    INT NOT NULL DEFAULT 0,  -- tries that failed on the worker's side
    last_error  TEXT,
    due_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((state = 'claimed') = (claimed_by IS NOT NULL AND lease_until IS NOT NULL))
);

CREATE INDEX jobs_open ON jobs (model_hash, audit_id) WHERE state <> 'done';

-- What a worker found: facts only. id is the order results were stored in,
-- which is the order the auditor settles them in.
CREATE TABLE results (
    id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    audit_id   BIGINT NOT NULL REFERENCES audits (id),
    worker     TEXT NOT NULL,
    runs       JSONB NOT NULL,           -- [{"resHash": "<64 hex>", "similarity": 0..1000}], one or two
    metric     TEXT NOT NULL,
    stored_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    settled_at TIMESTAMPTZ,
    outcome    TEXT CHECK (outcome IN ('settled', 'ignored')),  -- ignored: the audit already had its verdict
    CHECK ((settled_at IS NULL) = (outcome IS NULL))
);

CREATE INDEX results_unsettled ON results (id) WHERE settled_at IS NULL;

-- Every message of the auditor, posted or not. id is the order they are
-- posted in. A key keeps its first message for good: 'audit.result:<txId>' or
-- 'provider.delisted:<provider>'.
CREATE TABLE outbox (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key         TEXT NOT NULL UNIQUE,
    message     BYTEA NOT NULL,          -- the canonical JSON, never rebuilt
    attempt     TEXT,                    -- the Hedera transaction ID of the try in progress, saved before it is submitted
    valid_start TIMESTAMPTZ,
    attempts    INT NOT NULL DEFAULT 0,  -- tries that did not end in a posted message
    queued_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    posted_at   TIMESTAMPTZ,
    topic_seq   BIGINT,                  -- the message's sequence number on the topic, once known
    imported    BOOLEAN NOT NULL DEFAULT FALSE  -- read from the topic at a start, not written by a settle
);

CREATE INDEX outbox_unposted ON outbox (id) WHERE posted_at IS NULL;

-- What a delisting has to reach outside the receipt log, one row per action.
CREATE TABLE delisting_actions (
    provider   TEXT NOT NULL REFERENCES providers (name),
    action     TEXT NOT NULL,
    state      TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
    error      TEXT,
    attempts   INT NOT NULL DEFAULT 0,
    due_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, action)
);

-- The heartbeat of every worker that ever connected.
CREATE TABLE workers (
    id           TEXT PRIMARY KEY,
    model_hashes TEXT[] NOT NULL,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    seen_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- +goose Down

DROP TABLE workers;
DROP TABLE delisting_actions;
DROP TABLE outbox;
DROP TABLE results;
DROP TABLE jobs;
DROP TABLE audits;
DROP TABLE providers;
DROP TABLE binding;
