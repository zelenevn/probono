create table applications (
  seq bigint generated always as identity unique,
  id text primary key,
  role text not null check (role in ('lab', 'donor', 'provider')),
  status text not null check (status in ('submitted', 'approved', 'name_issued', 'rejected')),
  ens_name text not null,
  label text not null,
  agent_account text not null,
  owner_account text not null,
  owner_key_on_agent_account boolean not null,
  form json not null,
  submitted_at timestamptz not null,
  approved_at timestamptz,
  name_issued_at timestamptz,
  rejected_at timestamptz,
  rejection_reason text,
  ens_transaction text,
  signed_with text not null check (signed_with in ('wallet', 'agent'))
);

create unique index applications_open_name on applications (ens_name) where status <> 'rejected';
create index applications_submitted_at on applications (submitted_at);
create index applications_owner on applications (owner_account, submitted_at);

create table spent_nonces (
  nonce text primary key,
  keep_until timestamptz not null
);

create index spent_nonces_keep_until on spent_nonces (keep_until);

create table uploads (
  kind text not null check (kind in ('spec', 'report')),
  grant_id text not null,
  bytes bytea not null check (octet_length(bytes) <= 1048576),
  sha256 text not null generated always as (encode(sha256(bytes), 'hex')) stored,
  size integer not null generated always as (octet_length(bytes)) stored,
  updated_at timestamptz not null default now(),
  primary key (kind, grant_id)
);
