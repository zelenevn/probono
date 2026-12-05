-- Grants read from the request feed. Facts only, as in the tables before:
-- a grant row is a grant.request the indexer accepted, a notice row is a
-- grant.result or grant.closed as anyone posted it. Whose notice counts and
-- whether a grant is live are worked out when they are asked for.
--
-- A grant gets an id, counted up in the order the indexer stores them: the
-- cursor the API pages by. A notice gets one the same way, as every table
-- here has, though nothing pages by it yet. The natural keys stay unique, for
-- the ON CONFLICT that makes reading a page again harmless.
--
-- Which requests are grants depends on the operator the indexer is set to:
-- only accounts it created are grant accounts. Each grant keeps the account
-- that created its account, and is one per grant ID and per account among
-- the grants of that operator; the feed's cursor is kept per operator too
-- (feed:<topic>:<operator>). So after a change of operator the feed is read
-- again from its start, and the answers are those an empty database would
-- give, as after a change of asset for the payments.

-- +goose Up

CREATE TABLE grants (
    id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    topic_id           TEXT NOT NULL,     -- the request feed
    seq                BIGINT NOT NULL,   -- sequence number of the grant.request on the feed
    consensus_ns       BIGINT NOT NULL,   -- its consensus time, nanoseconds since the epoch
    lab_account        TEXT NOT NULL,     -- account that paid for the request, set by the network
    grant_id           TEXT NOT NULL,
    account            TEXT NOT NULL,     -- the grant's own account
    fund_by            BIGINT NOT NULL,   -- Unix seconds, as the request states them
    spend_by           BIGINT NOT NULL,
    account_created_ns BIGINT NOT NULL,   -- consensus time of the account's creation, nanoseconds
    creation_tx_id     TEXT NOT NULL,     -- the transaction that created it, Mirror Node form
    -- The account that paid for the creation: the operator the grant was
    -- accepted for. The account in the transaction ID is the fee payer.
    creator            TEXT NOT NULL GENERATED ALWAYS AS (split_part(creation_tx_id, '-', 1)) STORED,
    message            TEXT NOT NULL,     -- the grant.request as posted
    UNIQUE (topic_id, seq),
    -- One grant per grant ID and one per account on a feed, for an operator:
    -- the first request for either is the grant, as the signer reads it.
    UNIQUE (topic_id, creator, grant_id),
    UNIQUE (topic_id, creator, account)
);

CREATE INDEX grants_topic_id_creator_id ON grants (topic_id, creator, id DESC);

-- Every grant.result and grant.closed on the feed, from whoever posted it.
CREATE TABLE grant_notices (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    topic_id     TEXT NOT NULL,
    seq          BIGINT NOT NULL,   -- sequence number on the feed
    consensus_ns BIGINT NOT NULL,
    posted_by    TEXT NOT NULL,     -- account that paid for the message, set by the network
    type         TEXT NOT NULL CHECK (type IN ('grant.result', 'grant.closed')),
    grant_id     TEXT NOT NULL,     -- the grant it names, which may not be known (yet)
    message      TEXT NOT NULL,     -- the message as posted
    UNIQUE (topic_id, seq)
);

-- A grant's first notice of a type from one account: its lab's result, the
-- operator's close.
CREATE INDEX grant_notices_first ON grant_notices (topic_id, grant_id, type, posted_by, seq);

-- +goose Down

DROP TABLE grant_notices;
DROP TABLE grants;
-- The feed is read again from its start when the tables come back, or what
-- came before its cursor would be lost.
DELETE FROM cursors WHERE source LIKE 'feed:%';
