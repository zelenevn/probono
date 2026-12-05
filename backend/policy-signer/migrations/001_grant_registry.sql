CREATE TABLE IF NOT EXISTS grants (
  position bigint GENERATED ALWAYS AS IDENTITY,
  grant_id text PRIMARY KEY,
  account_id text NOT NULL,
  lab_grant_key text NOT NULL,
  lab_account_id text NOT NULL,
  registered_at timestamptz,
  CONSTRAINT grants_account_id_key UNIQUE (account_id),
  CONSTRAINT grants_position_key UNIQUE (position)
);

CREATE INDEX IF NOT EXISTS grants_lab_account_id_idx ON grants (lab_account_id);

CREATE TABLE IF NOT EXISTS registry_imports (
  source_path text NOT NULL,
  grants integer NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);
