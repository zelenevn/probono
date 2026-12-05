CREATE TABLE IF NOT EXISTS signed_open_nonces (
  nonce text PRIMARY KEY,
  used_at bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS signed_open_nonces_used_at_idx ON signed_open_nonces (used_at);
