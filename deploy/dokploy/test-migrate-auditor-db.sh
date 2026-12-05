#!/usr/bin/env bash
# Tests migrate-auditor-db.sh on throwaway containers, never on a real
# database: an old auditor database on a volume of its own, filled with rows
# that look like statements of a dump, and a new instance with the login
# auditor as the shared instance has it. It runs the refusals, a row that
# appears between the check and the load, a copy that differs and is rolled
# back, the full copy and a rerun, and removes everything it made. Needs
# Docker and Go (it migrates both sides with `go run ./cmd/auditor migrate`).
#
#   deploy/dokploy/test-migrate-auditor-db.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
script=$here/migrate-auditor-db.sh
auditor=$here/../../backend/auditor
id=sdb-test-$$
new=$id-new
old=$id-old
volume=${id}_auditor-pgdata
work=$(mktemp -d)
real_docker=$(command -v docker)

cleanup() {
  docker rm -f "$new" "$old" "$id-init" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

failures=0
check() {
  local what=$1 want=$2 got=$3
  if [ "$want" = "$got" ]; then
    echo "ok   $what"
  else
    echo "FAIL $what: got [$got], want [$want]"
    failures=$((failures + 1))
  fi
}

wait_ready() {
  for _ in $(seq 60); do
    if docker logs "$1" 2>&1 | grep -q 'init process complete' && docker exec "$1" pg_isready -q -h 127.0.0.1 -U "$2"; then
      return
    fi
    sleep 1
  done
  echo "$1 did not start" >&2
  exit 1
}

port() {
  docker port "$1" 5432/tcp | head -1 | sed 's/.*://'
}

new_admin() {
  docker exec -i "$new" psql -X -q -At -v ON_ERROR_STOP=1 -U admin -d probono "$@"
}

migrate() {
  (cd "$auditor" && AUDITOR_DATABASE_URL=$1 go run ./cmd/auditor migrate >/dev/null)
}

# The new instance: the login auditor owns the schema auditor and nothing
# else, has it as its search_path, and has no right on public.
docker run -d --name "$new" -e POSTGRES_USER=admin -e POSTGRES_PASSWORD=admin -e POSTGRES_DB=probono \
  -p 127.0.0.1::5432 postgres:17-alpine >/dev/null
wait_ready "$new" admin
new_admin <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE ROLE auditor LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD 'auditor';
CREATE SCHEMA auditor AUTHORIZATION auditor;
ALTER ROLE auditor SET search_path = auditor;
SQL
migrate "postgres://auditor:auditor@127.0.0.1:$(port "$new")/probono"

# The old database, as auditor-db had it: superuser auditor, schema public.
docker volume create "$volume" >/dev/null
docker run -d --name "$id-init" -e POSTGRES_USER=auditor -e POSTGRES_PASSWORD=old -e POSTGRES_DB=auditor \
  -p 127.0.0.1::5432 -v "$volume:/var/lib/postgresql/data" postgres:17-alpine >/dev/null
wait_ready "$id-init" auditor
migrate "postgres://auditor:old@127.0.0.1:$(port "$id-init")/auditor"
docker exec -i "$id-init" psql -X -q -v ON_ERROR_STOP=1 -U auditor -d auditor >/dev/null <<'SQL'
INSERT INTO providers (name, account, registered, score, passes, fails, delisted, delisted_reason) VALUES
  ('honest.providers.probono.eth', '0.0.2002', true, 70, 5, 0, false, NULL),
  ('cheat.providers.probono.eth', '0.0.2003', true, 20, 1, 3, true, 'score 20 after failed audit'),
  ('COPY public.audits (id) FROM stdin;', NULL, false, 60, 0, 0, false, NULL),
  ('SELECT pg_catalog.setval(''public.audits_id_seq'', 99, true);', NULL, false, 60, 0, 0, false, 'public.audits');
INSERT INTO audits (tx_id, provider, payee, grant_id, model, model_hash, request, response, receipt, res_hash,
                    state, verdict, similarity, metric, runs, settled_at)
SELECT '0.0.7162784-17964025' || g || '-000000001',
       CASE WHEN g % 3 = 0 THEN 'cheat.providers.probono.eth' ELSE 'honest.providers.probono.eth' END,
       '0.0.2002', 'grant-' || g, 'llama3.2:3b', repeat('a', 64),
       convert_to('{"content":"hi ' || g || E' ü\nCOPY public.audits"}', 'UTF8'), '\x00ff'::bytea || convert_to('answer ' || g, 'UTF8'),
       convert_to('{"r":' || g || '}', 'UTF8'), repeat('b', 64),
       CASE WHEN g <= 40 THEN 'settled' ELSE 'accepted' END,
       CASE WHEN g <= 40 THEN (CASE WHEN g % 3 = 0 THEN 'fail' ELSE 'pass' END) END,
       CASE WHEN g <= 40 THEN 900 END, CASE WHEN g <= 40 THEN 'words' END,
       CASE WHEN g <= 40 THEN '[{"resHash":"x","similarity":900}]'::jsonb END, CASE WHEN g <= 40 THEN now() END
FROM generate_series(1, 50) g;
INSERT INTO jobs (audit_id, model_hash, state, claimed_by, claimed_at, lease_until, attempts, last_error)
SELECT id, model_hash, CASE WHEN state = 'settled' THEN 'done' WHEN id = 45 THEN 'claimed' ELSE 'ready' END,
       CASE WHEN id = 45 THEN 'w1' END, CASE WHEN id = 45 THEN now() END, CASE WHEN id = 45 THEN now() + interval '5 min' END,
       id % 2, CASE WHEN id % 2 = 1 THEN 'timeout' END
FROM audits;
INSERT INTO results (audit_id, worker, runs, metric, settled_at, outcome)
SELECT id, 'w1', '[{"resHash":"x","similarity":900}]', 'words', CASE WHEN id <= 40 THEN now() END, CASE WHEN id <= 40 THEN 'settled' END
FROM audits WHERE id <= 42;
INSERT INTO outbox (key, message, attempt, valid_start, posted_at, topic_seq, imported)
SELECT 'audit.result:' || tx_id, convert_to('{"n":' || id || '}', 'UTF8'), CASE WHEN id = 40 THEN '0.0.1@1.2' END,
       CASE WHEN id = 40 THEN now() END, CASE WHEN id < 40 THEN now() END, CASE WHEN id < 40 THEN id END, id < 5
FROM audits WHERE id <= 40;
INSERT INTO outbox (key, message) VALUES ('provider.delisted:cheat.providers.probono.eth', '\x7b7d');
INSERT INTO delisting_actions (provider, action, state, error, attempts, tx_hash, tx_sent_at) VALUES
  ('cheat.providers.probono.eth', 'names-file', 'done', NULL, 1, NULL, NULL),
  ('cheat.providers.probono.eth', 'ens', 'pending', 'sent, not mined', 2, '0xabc', now());
INSERT INTO binding (network, account, topic) VALUES ('hedera:testnet', '0.0.1', '0.0.2');
INSERT INTO workers (id, model_hashes) VALUES ('w1', ARRAY[repeat('a', 64)]), ('w2', ARRAY[]::text[]);
SELECT setval(pg_get_serial_sequence('audits', 'id'), 60);
SQL
docker stop "$id-init" >/dev/null
check "a stopped old container still counts as using the volume" 1 "$(docker ps -a -q --filter volume="$volume" | wc -l | tr -d ' ')"
docker rm "$id-init" >/dev/null
check "nothing else uses the volume" "" "$(docker ps -a -q --filter volume="$volume")"
# As README.md starts it.
docker run -d --rm --name "$old" --network none -v "$volume:/var/lib/postgresql/data" postgres:17-alpine >/dev/null
until docker exec "$old" pg_isready -q -U auditor -d auditor; do sleep 1; done

old_schemas() {
  docker exec "$old" psql -X -At -U auditor -d auditor -c "SELECT string_agg(nspname, ',') FROM pg_namespace WHERE nspname IN ('public', 'auditor')"
}
new_rows() {
  new_admin -c "SELECT (SELECT count(*) FROM auditor.audits) + (SELECT count(*) FROM auditor.workers) + (SELECT count(*) FROM auditor.providers)"
}
run() {
  "$script" "$old" "$new" >"$work/out" 2>&1 && echo 0 || echo $?
}

docker exec "$new" psql -U auditor -d probono -c 'SELECT pg_sleep(8)' >/dev/null 2>&1 &
sleep 2
check "refused while another session of auditor is open" 1 "$(run)"
grep -q 'other session' "$work/out" || cat "$work/out"
wait

new_admin -c "INSERT INTO auditor.providers (name) VALUES ('p');
  INSERT INTO auditor.audits (tx_id, provider, payee, model, model_hash, request, response, receipt, res_hash)
  VALUES ('t', 'p', 'x', 'm', 'h', '\x00', '\x00', '\x00', 'r')"
check "refused when the new schema holds an audit" 1 "$(run)"
check "the old schema is public again" public "$(old_schemas)"
new_admin -c "TRUNCATE auditor.audits, auditor.providers CASCADE" 2>/dev/null

# A shim of docker that acts while the dump is taken.
shim() {
  mkdir -p "$work/$1"
  cat >"$work/$1/docker"
  chmod +x "$work/$1/docker"
}
shim race <<EOF
#!/usr/bin/env bash
if [[ " \$* " == *" pg_dump "* ]]; then
  "$real_docker" exec "$new" psql -X -q -U admin -d probono -c "INSERT INTO auditor.providers (name) VALUES ('race');
    INSERT INTO auditor.audits (tx_id, provider, payee, model, model_hash, request, response, receipt, res_hash)
    VALUES ('race', 'race', 'x', 'm', 'h', '\\\\x00', '\\\\x00', '\\\\x00', 'r')" >&2
fi
exec "$real_docker" "\$@"
EOF
shim corrupt <<EOF
#!/usr/bin/env bash
if [[ " \$* " == *" pg_dump "* ]]; then
  "$real_docker" "\$@" | sed 's/^w2\t/w9\t/'
  exit "\${PIPESTATUS[0]}"
fi
exec "$real_docker" "\$@"
EOF

status=$(PATH=$work/race:$PATH run)
check "an audit written between the check and the load stops the load" 1 "$status"
grep -q 'holds 1 row(s) of its own' "$work/out" || cat "$work/out"
check "and nothing was copied" 2 "$(new_rows)"
new_admin -c "TRUNCATE auditor.audits, auditor.providers CASCADE" 2>/dev/null

status=$(PATH=$work/corrupt:$PATH run)
check "a copy that differs is refused" 1 "$status"
grep -q 'differs from the old database in: workers' "$work/out" || cat "$work/out"
check "and rolled back" 0 "$(new_rows)"
check "the old schema is public again" public "$(old_schemas)"

check "the copy after a failed compare" 0 "$(run)"
grep -q 'every table and sequence matches' "$work/out" || cat "$work/out"
check "every row is there" 50/4/41/2 "$(new_admin -c "SELECT (SELECT count(*) FROM auditor.audits) || '/' || (SELECT count(*) FROM auditor.providers)
  || '/' || (SELECT count(*) FROM auditor.outbox) || '/' || (SELECT count(*) FROM auditor.workers)")"
check "names that look like dump statements are unchanged" \
  "COPY public.audits (id) FROM stdin;|SELECT pg_catalog.setval('public.audits_id_seq', 99, true);|public.audits" \
  "$(new_admin -c "SELECT string_agg(name, '|' ORDER BY name) || '|' || max(delisted_reason) FILTER (WHERE name LIKE 'SELECT%') FROM auditor.providers WHERE name LIKE '%public.%'")"
check "the next audit id follows the old ones" 61 "$(new_admin -c "SELECT nextval('auditor.audits_id_seq')")"
check "a rerun is refused" 1 "$(run)"
check "the old schema is public again" public "$(old_schemas)"

if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
