-- Every payment and receipt gets an id, counted up in the order the indexer
-- stores them. It is the primary key and the cursor the API pages by; the
-- natural keys stay unique, for the ON CONFLICT that makes reading a page
-- again harmless.
--
-- Rows stored before this migration are numbered by consensus time, the
-- order they were read in.

-- +goose Up

ALTER TABLE payments ADD COLUMN id BIGINT;
UPDATE payments SET id = numbered.n
  FROM (SELECT tx_id, row_number() OVER (ORDER BY consensus_ns, tx_id) AS n FROM payments) numbered
 WHERE payments.tx_id = numbered.tx_id;
ALTER TABLE payments ALTER COLUMN id SET NOT NULL;
ALTER TABLE payments ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;
SELECT setval(pg_get_serial_sequence('payments', 'id'), COALESCE(MAX(id), 0) + 1, false) FROM payments;
ALTER TABLE payments DROP CONSTRAINT payments_pkey;
ALTER TABLE payments ADD CONSTRAINT payments_pkey PRIMARY KEY (id);
ALTER TABLE payments ADD CONSTRAINT payments_tx_id_key UNIQUE (tx_id);
DROP INDEX payments_asset_consensus;
CREATE INDEX payments_asset_id ON payments (asset, id DESC);

ALTER TABLE receipts ADD COLUMN id BIGINT;
UPDATE receipts SET id = numbered.n
  FROM (SELECT topic_id, seq, row_number() OVER (ORDER BY consensus_ns, topic_id, seq) AS n FROM receipts) numbered
 WHERE receipts.topic_id = numbered.topic_id AND receipts.seq = numbered.seq;
ALTER TABLE receipts ALTER COLUMN id SET NOT NULL;
ALTER TABLE receipts ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;
SELECT setval(pg_get_serial_sequence('receipts', 'id'), COALESCE(MAX(id), 0) + 1, false) FROM receipts;
ALTER TABLE receipts DROP CONSTRAINT receipts_pkey;
ALTER TABLE receipts ADD CONSTRAINT receipts_pkey PRIMARY KEY (id);
ALTER TABLE receipts ADD CONSTRAINT receipts_topic_id_seq_key UNIQUE (topic_id, seq);
CREATE INDEX receipts_topic_id_id ON receipts (topic_id, id DESC);

-- +goose Down

DROP INDEX receipts_topic_id_id;
ALTER TABLE receipts DROP CONSTRAINT receipts_topic_id_seq_key;
ALTER TABLE receipts DROP COLUMN id;
ALTER TABLE receipts ADD CONSTRAINT receipts_pkey PRIMARY KEY (topic_id, seq);

DROP INDEX payments_asset_id;
ALTER TABLE payments DROP CONSTRAINT payments_tx_id_key;
ALTER TABLE payments DROP COLUMN id;
ALTER TABLE payments ADD CONSTRAINT payments_pkey PRIMARY KEY (tx_id);
CREATE INDEX payments_asset_consensus ON payments (asset, consensus_ns DESC);
