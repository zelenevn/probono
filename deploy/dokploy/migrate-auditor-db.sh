#!/usr/bin/env bash
# Copies the auditor's data from its old Postgres (database auditor, schema
# public) into the schema auditor of the shared instance, as the login
# auditor. Run by hand on the server, once, in the order deploy/dokploy/README.md
# gives; never automatic.
#
#   deploy/dokploy/migrate-auditor-db.sh OLD_CONTAINER NEW_CONTAINER
#
# OLD_CONTAINER: a temporary postgres:17-alpine container on the old volume
# auditor-pgdata (README.md has the docker run command). NEW_CONTAINER: the
# container of the shared instance probono-db-hr40lv, whose schema auditor
# `/auditor migrate` has prepared. Both are reached with docker exec over the
# local socket; if PGPASSWORD is set it is passed on to the shared instance,
# never printed.
#
# In the old database the schema public is renamed to auditor for the dump,
# so the dump names the new schema itself and no line of it is rewritten; it
# is renamed back when the script ends, however it ends. The dump is a file in
# $TMPDIR (mode 0600) and holds the labs' requests and answers; it is removed
# when the script ends, however it ends.
#
# The load is one transaction: it locks the tables, checks again that they
# hold nothing of the new auditor's own, empties them, loads the dump, and
# compares every table (row count and a checksum of its rows) and every
# identity sequence with the old database. Any error or difference rolls it
# all back, and the new schema is as it was: the script can be run again.
#
# It stops on the first error. It refuses to run while any other session of
# the login auditor is open on the shared instance (keep auditor and
# auditor-worker at scale 0), when the two databases are at different
# migrations or hold different tables, and when the new schema holds anything
# the new auditor could not have read from the topic at a start (an audit, a
# job, a result, a delisting action, an outbox row that is not imported).
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: $0 OLD_CONTAINER NEW_CONTAINER" >&2
  exit 2
fi
old=$1
new=$2
old_user=${OLD_USER:-auditor}
old_db=${OLD_DB:-auditor}
new_user=${NEW_USER:-auditor}
new_db=${NEW_DB:-probono}
schema=${NEW_SCHEMA:-auditor}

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

load=
renamed=
cleanup() {
  if [ -n "$load" ]; then
    rm -f "$load"
  fi
  if [ -n "$renamed" ]; then
    if old_sql -c "ALTER SCHEMA $schema RENAME TO public"; then
      echo "migrate-auditor-db: the old database's schema is public again" >&2
    else
      echo "migrate-auditor-db: could not rename the old database's schema $schema back to public: do it by hand" >&2
    fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

for c in "$old" "$new"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || fail "container $c is not running"
done

[ "$(old_sql -c 'SELECT current_user')" = "$old_user" ] || fail "cannot log in to $old as $old_user"
[ "$(new_sql -c 'SELECT current_user')" = "$new_user" ] || fail "cannot log in to $new as $new_user"
[ "$(new_sql -c 'SELECT current_schema()')" = "$schema" ] ||
  fail "on $new the login $new_user does not work in schema $schema: check its search_path"

others=$(new_sql -c "SELECT count(*) FROM pg_stat_activity WHERE usename = current_user AND pid <> pg_backend_pid()")
[ "$others" = 0 ] || fail "$others other session(s) of $new_user are open on $new: scale auditor and auditor-worker to 0 first"

schemas=$(old_sql -c "SELECT COALESCE(string_agg(nspname, ' ' ORDER BY nspname), '') FROM pg_namespace WHERE nspname IN ('public', '$schema')")
[ "$schemas" = public ] || fail "the old database has the schemas ($schemas), want public only"
old_sql -c "ALTER SCHEMA public RENAME TO $schema"
renamed=1

version="SELECT COALESCE(max(version_id), 0) FROM $schema.goose_db_version WHERE is_applied"
old_version=$(old_sql -c "$version")
new_version=$(new_sql -c "$version")
[ "$old_version" = "$new_version" ] ||
  fail "the old database is at migration $old_version, the new schema at $new_version: run the same auditor's migrate on the new one"

tables="SELECT COALESCE(string_agg(tablename, ' ' ORDER BY tablename), '') FROM pg_tables WHERE schemaname = '$schema' AND tablename <> 'goose_db_version'"
old_tables=$(old_sql -c "$tables")
new_tables=$(new_sql -c "$tables")
[ -n "$old_tables" ] || fail "the old database has no tables"
[ "$old_tables" = "$new_tables" ] || fail "the tables differ: old ($old_tables), new ($new_tables)"
qualified=
for t in $old_tables; do
  qualified+="${qualified:+, }$schema.$t"
done

blocking="(SELECT count(*) FROM $schema.audits) + (SELECT count(*) FROM $schema.jobs) + (SELECT count(*) FROM $schema.results)
  + (SELECT count(*) FROM $schema.delisting_actions) + (SELECT count(*) FROM $schema.outbox WHERE NOT imported)"
held=$(new_sql -c "SELECT $blocking")
[ "$held" = 0 ] || fail "the new schema already holds $held row(s) of its own (audits, jobs, results, delisting actions or outbox rows written there): nothing copied"

# What the old database holds: per table its row count and a checksum of its
# rows, independent of their order; and every sequence's last value.
expected=
for t in $old_tables; do
  stats=$(old_sql -c "SET TimeZone TO 'UTC';
    SELECT count(*) || ' ' || COALESCE(md5(string_agg(md5(x::text), '' ORDER BY md5(x::text))), '-') FROM $schema.$t x")
  read -r count sum <<<"$stats"
  expected+="${expected:+, }('$t', $count, '$sum')"
done
sequences="SELECT COALESCE(string_agg(sequencename || '=' || COALESCE(last_value::text, 'unset'), ' ' ORDER BY sequencename), '') FROM pg_sequences WHERE schemaname = '$schema' AND sequencename <> 'goose_db_version_id_seq'"
old_sequences=$(old_sql -c "$sequences")

umask 077
load=$(mktemp)
{
  cat <<SQL
BEGIN;
SET LOCAL lock_timeout TO '10s';
LOCK TABLE $qualified IN ACCESS EXCLUSIVE MODE;
DO \$\$
DECLARE
  held bigint;
BEGIN
  SELECT $blocking INTO held;
  IF held > 0 THEN
    RAISE EXCEPTION 'the new schema holds % row(s) of its own: nothing copied', held;
  END IF;
END
\$\$;
TRUNCATE $qualified RESTART IDENTITY;
SQL
  docker exec "$old" pg_dump -U "$old_user" -d "$old_db" --data-only --no-owner --no-privileges \
    --schema="$schema" --exclude-table="$schema.goose_db_version"
  cat <<SQL
SELECT pg_catalog.set_config('TimeZone', 'UTC', true);
SET LOCAL client_min_messages TO notice;
DO \$\$
DECLARE
  r record;
  n bigint;
  checksum text;
  sequences text;
  differ text := '';
BEGIN
  FOR r IN SELECT * FROM (VALUES $expected) AS v (name, count, sum) LOOP
    EXECUTE format('SELECT count(*), COALESCE(md5(string_agg(md5(x::text), '''' ORDER BY md5(x::text))), ''-'') FROM %I.%I x', '$schema', r.name)
      INTO n, checksum;
    RAISE NOTICE '% old % new % %', rpad(r.name, 20), lpad(r.count::text, 8), lpad(n::text, 8),
      CASE WHEN n = r.count AND checksum = r.sum THEN 'same' ELSE 'DIFFERENT' END;
    IF n <> r.count OR checksum <> r.sum THEN
      differ := differ || ' ' || r.name;
    END IF;
  END LOOP;
  $sequences INTO sequences;
  RAISE NOTICE 'sequences old: %', '$old_sequences';
  RAISE NOTICE 'sequences new: %', sequences;
  IF sequences <> '$old_sequences' THEN
    differ := differ || ' sequences';
  END IF;
  IF differ <> '' THEN
    RAISE EXCEPTION 'the copy differs from the old database in:%: rolled back, nothing copied', differ;
  END IF;
END
\$\$;
COMMIT;
SQL
} >"$load"

if ! new_sql <"$load" >/dev/null; then
  fail "the load failed (see above) and was rolled back: the new schema is as it was"
fi
echo "migrate-auditor-db: copied and committed, every table and sequence matches: $old_tables"
echo "migrate-auditor-db: now remove AUDITOR_SCALE in Dokploy (or set it to 1) and deploy"
