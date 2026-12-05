alter table calls
  add column state text not null default 'kept' check (state in ('started', 'kept')),
  add column amount_basis text not null default 'confirmed'
    check (amount_basis in ('confirmed', 'quoted', 'unknown'));

create index calls_started on calls (grant_id) where state = 'started';
