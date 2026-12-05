#!/bin/sh
set -eu

if [ -z "${PROBONO_DB_ADMIN_PASSWORD:-}" ]; then
  echo "db-setup: PROBONO_DB_ADMIN_PASSWORD is not set; set it in Dokploy (the password of probono_admin)" >&2
  exit 1
fi

logins="indexer auditor policy_signer platform_api web_runner provider_gateway"

variable_of() {
  printf 'PROBONO_DB_%s_PASSWORD' "$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')"
}

refused=0
for name in $logins; do
  variable=$(variable_of "$name")
  eval "value=\${$variable:-}"
  case "$value" in
    *[!0-9A-Za-z._~-]*)
      echo "db-setup: $variable holds a character outside 0-9 A-Z a-z . _ ~ -; it goes into a URL unescaped, so use hex (openssl rand -hex 32)" >&2
      refused=1
      ;;
  esac
done
if [ "$refused" -ne 0 ]; then
  exit 1
fi

export PGHOST="${PROBONO_DB_HOST:-probono-db-hr40lv}"
export PGPORT="${PROBONO_DB_PORT:-5432}"
export PGDATABASE="${PROBONO_DB_NAME:-probono}"
export PGUSER="${PROBONO_DB_ADMIN_USER:-probono_admin}"
export PGPASSWORD="$PROBONO_DB_ADMIN_PASSWORD"
export PGCONNECT_TIMEOUT=10

tries=0
until pg_isready -q; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then
    echo "db-setup: $PGHOST:$PGPORT/$PGDATABASE does not answer" >&2
    exit 1
  fi
  sleep 2
done

psql -X -q -v ON_ERROR_STOP=1 <<'SQL'
\set VERBOSITY terse
revoke create on schema public from public;
select format('revoke connect, temporary on database %I from public', current_database()) \gexec
select (select rolsuper from pg_roles where rolname = current_user)
  or pg_get_userbyid(datdba) = current_user as may_revoke
from pg_database where datname = 'template1' \gset
\if :may_revoke
revoke connect on database template1 from public;
\else
\echo db-setup: cannot revoke connect on database template1 from public as :USER (neither superuser nor its owner); do it as its owner
\endif
SQL

for name in $logins; do
  variable=$(variable_of "$name")
  eval "value=\${$variable:-}"
  if [ -z "$value" ]; then
    echo "db-setup: $variable is empty; skipping login $name"
    continue
  fi
  if ! psql -X -q -v ON_ERROR_STOP=1 -v login="$name" -v source="$variable" <<'SQL'
\set VERBOSITY terse
set client_min_messages = warning;
\getenv secret :source
select format('create role %I login', :'login')
where not exists (select from pg_roles where rolname = :'login') \gexec
select format('alter role %I with login nosuperuser nocreatedb nocreaterole noinherit nobypassrls noreplication connection limit -1 password %L', :'login', :'secret') \gexec
\unset secret
select format(
  'do $refuse$ begin raise exception %L; end $refuse$',
  format('schema %s exists and is owned by %s, not by %s; db-setup does not take it over',
    n.nspname, pg_get_userbyid(n.nspowner), :'login'))
from pg_namespace n
where n.nspname = :'login' and n.nspowner <> (select oid from pg_roles where rolname = :'login') \gexec
select format('create schema if not exists %I authorization %I', :'login', :'login') \gexec
select format('revoke all on schema %I from public', :'login') \gexec
select format('alter role %I set search_path = %I', :'login', :'login') \gexec
select format('grant connect on database %I to %I', current_database(), :'login') \gexec
SQL
  then
    echo "db-setup: stopped at login $name" >&2
    exit 1
  fi
  echo "db-setup: login $name and schema $name are ready"
done

echo "db-setup: done"
