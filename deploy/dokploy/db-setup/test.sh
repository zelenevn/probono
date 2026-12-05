#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
tag="probono/db-setup:test-$$"
net="db-setup-test-$$"
db="db-setup-test-db-$$"
admin=$(openssl rand -hex 16)
logins="indexer auditor policy_signer platform_api web_runner provider_gateway"

cleanup() {
  docker rm -f "$db" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker image rm "$tag" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

password_of() {
  printf 'pw%s' "$(printf '%s' "$1" | od -An -tx1 | tr -d ' \n')"
}

docker build -q -t "$tag" "$here" >/dev/null
docker network create "$net" >/dev/null
docker run -d --rm --name "$db" --network "$net" \
  -e POSTGRES_USER=probono_admin -e POSTGRES_PASSWORD="$admin" -e POSTGRES_DB=probono \
  postgres:17-alpine >/dev/null
i=0
until docker exec "$db" pg_isready -h 127.0.0.1 -U probono_admin -d probono >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -lt 60 ] || fail "the stand-in instance did not start"
  sleep 1
done

run_setup() {
  set -- --rm --network "$net" -e PROBONO_DB_HOST="$db" -e PROBONO_DB_ADMIN_PASSWORD="$admin"
  for name in $logins; do
    upper=$(printf '%s' "$name" | tr '[:lower:]' '[:upper:]')
    set -- "$@" -e "PROBONO_DB_${upper}_PASSWORD=$(password_of "$name")"
  done
  docker run "$@" "$tag"
}

as() {
  name=$1
  shift
  docker exec -e PGPASSWORD="$(password_of "$name")" "$db" \
    psql -h "$db" -U "$name" -d probono -v ON_ERROR_STOP=1 -qAt "$@"
}

echo "== without the admin password"
if out=$(docker run --rm --network "$net" -e PROBONO_DB_HOST="$db" "$tag" 2>&1); then
  fail "db-setup succeeded without PROBONO_DB_ADMIN_PASSWORD"
fi
echo "$out"
echo "$out" | grep -q PROBONO_DB_ADMIN_PASSWORD || fail "the refusal does not name the variable"

echo "== with only the admin password: every login is skipped"
out=$(docker run --rm --network "$net" -e PROBONO_DB_HOST="$db" -e PROBONO_DB_ADMIN_PASSWORD="$admin" "$tag" 2>&1)
echo "$out"
[ "$(echo "$out" | grep -c 'is empty; skipping')" -eq 6 ] || fail "not every login was skipped"

echo "== a password that cannot go into a URL unescaped"
for bad in "it'sbad" "user@host"; do
  if out=$(docker run --rm --network "$net" -e PROBONO_DB_HOST="$db" -e PROBONO_DB_ADMIN_PASSWORD="$admin" \
    -e PROBONO_DB_PLATFORM_API_PASSWORD="$bad" "$tag" 2>&1); then
    fail "db-setup accepted a password with a character outside [0-9A-Za-z._~-]"
  fi
  echo "$out"
  echo "$out" | grep -q PROBONO_DB_PLATFORM_API_PASSWORD || fail "the refusal does not name the variable"
  echo "$out" | grep -qF "$bad" && fail "the refusal printed the password"
  [ "$(docker exec "$db" psql -U probono_admin -d probono -qAt -c "select count(*) from pg_roles where rolname = 'platform_api'")" = 0 ] \
    || fail "a login was made with a refused password"
done

echo "== a schema that exists and belongs to someone else"
docker exec "$db" psql -U probono_admin -d probono -qc "create schema auditor authorization probono_admin"
if out=$(run_setup 2>&1); then
  fail "db-setup took over a schema owned by someone else"
fi
echo "$out"
echo "$out" | grep -q 'schema auditor exists and is owned by probono_admin' || fail "the refusal does not name the schema and its owner"
[ "$(docker exec "$db" psql -U probono_admin -d probono -qAt -c "select pg_get_userbyid(nspowner) from pg_namespace where nspname = 'auditor'")" = probono_admin ] \
  || fail "the schema changed owner"
docker exec "$db" psql -U probono_admin -d probono -qc "drop schema auditor"

echo "== first run"
first=$(run_setup 2>&1)
echo "$first"
echo "== second run"
second=$(run_setup 2>&1)
echo "$second"
for name in $logins; do
  if echo "$first$second" | grep -q "$(password_of "$name")"; then fail "a password was printed"; fi
done
echo "$first$second" | grep -q "$admin" && fail "the admin password was printed"

schemas_before=$(docker exec "$db" psql -U probono_admin -d probono -qAt -c \
  "select string_agg(nspname || ':' || pg_get_userbyid(nspowner), ',' order by nspname) from pg_namespace where nspname not like 'pg_%' and nspname <> 'information_schema'")
echo "schemas: $schemas_before"
[ "$schemas_before" = "auditor:auditor,indexer:indexer,platform_api:platform_api,policy_signer:policy_signer,provider_gateway:provider_gateway,public:pg_database_owner,web_runner:web_runner" ] \
  || fail "unexpected schemas"
run_setup >/dev/null 2>&1
schemas_after=$(docker exec "$db" psql -U probono_admin -d probono -qAt -c \
  "select string_agg(nspname || ':' || pg_get_userbyid(nspowner), ',' order by nspname) from pg_namespace where nspname not like 'pg_%' and nspname <> 'information_schema'")
[ "$schemas_before" = "$schemas_after" ] || fail "a rerun changed the schemas"

echo "== a role whose attributes were changed is reset"
docker exec "$db" psql -U probono_admin -d probono -qc "alter role indexer bypassrls replication connection limit 3"
run_setup >/dev/null 2>&1
[ "$(docker exec "$db" psql -U probono_admin -d probono -qAt -c "select rolbypassrls || ',' || rolreplication || ',' || rolconnlimit from pg_roles where rolname = 'indexer'")" = "false,false,-1" ] \
  || fail "the attributes of indexer were not reset"

echo "== isolation"
for name in $logins; do
  [ "$(as "$name" -c 'show search_path')" = "$name" ] || fail "$name has another search_path"
  as "$name" -c "create table own_table (id int)" || fail "$name cannot create in its schema"
  [ "$(as "$name" -c "select schemaname from pg_tables where tablename = 'own_table' and tableowner = current_user")" = "$name" ] \
    || fail "the table of $name is not in schema $name"
  if as "$name" -c "create table public.stray (id int)" 2>/dev/null; then fail "$name can create in public"; fi
done
for name in $logins; do
  for other in $logins; do
    [ "$name" = "$other" ] && continue
    if as "$name" -c "select * from $other.own_table" 2>/dev/null; then fail "$name can read $other"; fi
    if as "$name" -c "create table $other.intruder (id int)" 2>/dev/null; then fail "$name can create in $other"; fi
  done
done

echo "== database rights"
for name in $logins; do
  if docker exec -e PGPASSWORD="$(password_of "$name")" "$db" \
    psql -h "$db" -U "$name" -d template1 -qAt -c 'select 1' >/dev/null 2>&1; then
    fail "$name can connect to template1"
  fi
  if as "$name" -c "create temporary table scratch (id int)" 2>/dev/null; then
    fail "$name can create temporary tables in probono"
  fi
done
[ "$(docker exec "$db" psql -U probono_admin -d probono -qAt -c "select has_database_privilege('public', 'probono', 'connect')")" = f ] \
  || fail "PUBLIC can still connect to probono"

echo "== rotation"
docker run --rm --network "$net" -e PROBONO_DB_HOST="$db" -e PROBONO_DB_ADMIN_PASSWORD="$admin" \
  -e PROBONO_DB_WEB_RUNNER_PASSWORD=rotated0123456789abcdef "$tag" >/dev/null
docker exec -e PGPASSWORD=rotated0123456789abcdef "$db" \
  psql -h "$db" -U web_runner -d probono -qAt -c 'select 1' >/dev/null || fail "the rotated password does not work"
if as web_runner -c 'select 1' 2>/dev/null; then fail "the old password still works"; fi

echo "PASS: db-setup is idempotent, prints no password, and isolates the six logins"
