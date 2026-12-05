#!/usr/bin/env bash
# Copies the auditor's data from its old Postgres (database auditor, schema
# public) into the schema auditor of the shared instance, as the login
# auditor, and compares every table afterwards. Run by hand on the server,
# once, in the order deploy/dokploy/README.md gives; never automatic.
#
#   deploy/dokploy/migrate-auditor-db.sh OLD_CONTAINER NEW_CONTAINER
#
# OLD_CONTAINER: a postgres:17-alpine container on the old volume
# auditor-pgdata (README.md has the docker run command). NEW_CONTAINER: the
# container of the shared instance probono-db-hr40lv. Both are reached with
# docker exec over the local socket; if PGPASSWORD is set it is passed on to
# the shared instance, never printed.
#
# It stops on the first error. It refuses to run while any other session of
# the login auditor is open on the shared instance (stop auditor and
# auditor-worker first), when the two schemas are at different migrations or
# hold different tables, and when the new schema holds anything the new
# auditor could not have read from the topic at its start (an audit, a job, a
# result, a delisting action, an outbox row that is not imported). What it
# holds then is replaced: binding, providers, workers and the imported outbox
# rows are copied over from the old database, which is the complete record.
# The copy is one transaction: on any error the new schema is left as it was.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 OLD_CONTAINER NEW_CONTAINER" >&2
  exit 2
fi
old=$1
new=$2
old_user=${OLD_USER:-auditor}
old_db=${OLD_DB:-auditor}
old_schema=${OLD_SCHEMA:-public}
new_user=${NEW_USER:-auditor}
new_db=${NEW_DB:-probono}
new_schema=${NEW_SCHEMA:-auditor}

fail() {
  echo "migrate-auditor-db: $*" >&2
  exit 1
}

old_sql() {
  docker exec -i "$old" psql -X -q -At -v ON_ERROR_STOP=1 -U "$old_user" -d "$old_db" "$@"
}

new_sql() {
  docker exec -i -e PGPASSWORD "$new" psql -X -q -At -v ON_ERROR_STOP=1 -U "$new_user" -d "$new_db" "$@"
}

for c in "$old" "$new"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || fail "container $c is not running"
done

[ "$(old_sql -c 'SELECT current_user')" = "$old_user" ] || fail "cannot log in to $old as $old_user"
[ "$(new_sql -c 'SELECT current_user')" = "$new_user" ] || fail "cannot log in to $new as $new_user"
[ "$(new_sql -c 'SELECT current_schema()')" = "$new_schema" ] ||
  fail "on $new the login $new_user does not work in schema $new_schema: check its search_path"

others=$(new_sql -c "SELECT count(*) FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()")
[ "$others" = 0 ] || fail "$others other session(s) of $new_user are open on $new: stop auditor and auditor-worker first"

version="SELECT COALESCE(max(version_id), 0) FROM goose_db_version WHERE is_applied"
old_version=$(old_sql -c "SET search_path TO $old_schema; $version")
new_version=$(new_sql -c "SET search_path TO $new_schema; $version")
[ "$old_version" = "$new_version" ] ||
  fail "the old database is at migration $old_version, the new schema at $new_version: deploy the same auditor on both first"

tables="SELECT string_agg(tablename, ' ' ORDER BY tablename) FROM pg_tables WHERE schemaname = '%s' AND tablename <> 'goose_db_version'"
# shellcheck disable=SC2059
old_tables=$(old_sql -c "$(printf "$tables" "$old_schema")")
# shellcheck disable=SC2059
new_tables=$(new_sql -c "$(printf "$tables" "$new_schema")")
[ -n "$old_tables" ] || fail "the old database has no tables in schema $old_schema"
[ "$old_tables" = "$new_tables" ] || fail "the tables differ: old ($old_tables), new ($new_tables)"

held=$(new_sql -c "SET search_path TO $new_schema;
  SELECT (SELECT count(*) FROM audits) + (SELECT count(*) FROM jobs) + (SELECT count(*) FROM results)
       + (SELECT count(*) FROM delisting_actions) + (SELECT count(*) FROM outbox WHERE NOT imported)")
[ "$held" = 0 ] || fail "the new schema already holds $held row(s) of its own (audits, jobs, results, delisting actions or outbox rows written there): nothing copied"

umask 077
dump=$(mktemp)
trap 'rm -f "$dump"' EXIT

{
  echo "SET search_path TO $new_schema;"
  echo "TRUNCATE ${old_tables// /, } RESTART IDENTITY;"
  docker exec "$old" pg_dump -U "$old_user" -d "$old_db" --data-only --no-owner --no-privileges \
    --schema="$old_schema" --exclude-table="$old_schema.goose_db_version" |
    sed -e "/^SELECT pg_catalog.set_config('search_path', '', false);\$/d" \
      -e "s/^COPY $old_schema\./COPY /" \
      -e "s/^SELECT pg_catalog.setval('$old_schema\./SELECT pg_catalog.setval('/"
} >"$dump"

if grep -nE "^(COPY|SELECT|SET|ALTER|INSERT|CREATE|TRUNCATE) (.*[^a-z_])?$old_schema\." "$dump" >&2; then
  fail "the dump still names schema $old_schema in the statements above: nothing copied"
fi

new_sql --single-transaction <"$dump" >/dev/null
echo "copied: $old_tables"

compare() {
  local schema=$1 table=$2
  echo "SET TimeZone TO 'UTC'; SET search_path TO $schema;
    SELECT count(*) || ' ' || COALESCE(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), '-') FROM $table t"
}

status=0
printf '%-20s %10s %10s  %s\n' table old new ''
for t in $old_tables; do
  read -r old_count old_sum <<<"$(old_sql -c "$(compare "$old_schema" "$t")")"
  read -r new_count new_sum <<<"$(new_sql -c "$(compare "$new_schema" "$t")")"
  if [ "$old_count" = "$new_count" ] && [ "$old_sum" = "$new_sum" ]; then
    result=same
  else
    result=DIFFERENT
    status=1
  fi
  printf '%-20s %10s %10s  %s\n' "$t" "$old_count" "$new_count" "$result"
done

sequences="SELECT COALESCE(string_agg(sequencename || '=' || COALESCE(last_value::text, 'unset'), ' ' ORDER BY sequencename), '') FROM pg_sequences WHERE schemaname = '%s' AND sequencename <> 'goose_db_version_id_seq'"
# shellcheck disable=SC2059
old_sequences=$(old_sql -c "$(printf "$sequences" "$old_schema")")
# shellcheck disable=SC2059
new_sequences=$(new_sql -c "$(printf "$sequences" "$new_schema")")
echo "sequences old: $old_sequences"
echo "sequences new: $new_sequences"
[ "$old_sequences" = "$new_sequences" ] || status=1

[ "$status" = 0 ] || fail "the copy differs from the old database (see above)"
echo "migrate-auditor-db: every table and sequence matches; start auditor and auditor-worker"
