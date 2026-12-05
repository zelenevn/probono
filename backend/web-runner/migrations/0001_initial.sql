create table grant_keys (
  public_key_hex text primary key check (public_key_hex ~ '^[0-9a-f]{64}$'),
  key_nonce bytea not null check (octet_length(key_nonce) = 12),
  key_ciphertext bytea not null check (octet_length(key_ciphertext) > 0),
  key_tag bytea not null check (octet_length(key_tag) = 16),
  created_at timestamptz not null default now()
);

create table pending_grants (
  public_key_hex text primary key references grant_keys (public_key_hex),
  position bigint generated always as identity,
  lab_account_id text not null,
  lab_name text not null,
  started_at timestamptz not null,
  grant_id text unique,
  account_id text,
  transaction_id text
);

create index pending_grants_by_lab_account on pending_grants (lab_account_id, position);

create table grants (
  grant_id text primary key,
  position bigint generated always as identity,
  account_id text not null,
  lab_account_id text not null,
  lab_name text not null,
  transaction_id text,
  opened_at timestamptz not null,
  public_key_hex text not null unique references grant_keys (public_key_hex),
  call_holder text,
  call_held_until timestamptz,
  check ((call_holder is null) = (call_held_until is null))
);

create index grants_by_lab_account on grants (lab_account_id, position);

create table calls (
  position bigint generated always as identity primary key,
  grant_id text not null references grants (grant_id),
  call_id text not null,
  provider_name text not null,
  model text not null,
  prompt text not null,
  answer text,
  amount numeric(78, 0) not null check (amount >= 0),
  transaction_id text not null,
  outcome text not null,
  receipt_status text not null
    check (receipt_status in ('matched', 'mismatched', 'missing', 'unreadable', 'unchecked')),
  receipt_sequence bigint,
  receipt_mismatches text[] not null default '{}',
  receipt_reason text,
  receipt_detail text,
  created_at timestamptz not null,
  receipt_from bigint,
  req_hash text,
  res_hash text,
  unique (grant_id, call_id)
);

create index calls_by_grant on calls (grant_id, position);

create table call_admissions (
  grant_id text not null references grants (grant_id),
  admitted_at timestamptz not null
);

create index call_admissions_by_grant on call_admissions (grant_id, admitted_at);

create table used_nonces (
  nonce text primary key,
  expires_at timestamptz not null
);

create index used_nonces_by_expiry on used_nonces (expires_at);
