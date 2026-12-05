# Deploy to Dokploy

The whole backend runs on Dokploy at https://dokploy.zlnck.dev, project `probono`, one compose service `backend` built from [`compose.yaml`](./compose.yaml). The frontend is not here: it deploys to Cloudflare Workers (`.github/workflows/frontend.yml`).

| Service | Address | Notes |
| --- | --- | --- |
| `provider-gateway` | https://probono-api.zlnck.dev | x402 gateway in front of `simple-adapter` (Anthropic). Prices in [`config/prices.json`](./config/prices.json) |
| `indexer` | https://probono-indexer.zlnck.dev | Reads the request feed and the receipt topic; schema `indexer` in the shared Postgres `probono-db-hr40lv` |
| `policy-signer` | https://probono-signer.zlnck.dev | Opens grants and decides payments; names from ENS on Sepolia (`probono.eth`) |
| `auditor` | https://probono-auditor.zlnck.dev | Audits receipts; schema `auditor` in the shared Postgres `probono-db-hr40lv`, `auditor-worker` with Ollama (`llama3.2:3b`) as the reference. Registry in [`config/auditor-registry.json`](./config/auditor-registry.json) |
| `simple-adapter`, `auditor-worker`, `ollama` | not public | Only on the stack's own network |
| `platform-api` | https://probono-platform-api.zlnck.dev | Registration, `/config`, request checks, specifications and reports; holds no key. State in the volume `platform-api-state` |
| `web-runner` | https://probono-web-runner.zlnck.dev | Opens grants and runs paid calls for labs signed in with a wallet; opens grants at `policy-signer` with its token; volume `web-runner-state` holds those grants' lab keys |

Topology: the shared request feed `0.0.11726411`, provider names from ENS, receipts on `RECEIPT_TOPIC` (default: the scratch topic `0.0.11730527`, as the netcup stack; `0.0.11726414` is the shared log). The indexer trusts grants opened by `HEDERA_OPERATOR_ID`, the signer's operator.

## How a deploy runs

[`.github/workflows/deploy-dokploy.yml`](../../.github/workflows/deploy-dokploy.yml):

1. **When.** A push to `main` that touches `backend/`, `packages/shared/` or `deploy/dokploy/` (Markdown does not count), or by hand: Actions → deploy-dokploy → Run workflow.
2. **Gate.** On a push it waits for the backend test workflows of the same commit (`provider-gateway`, `simple-adapter`, `indexer`, `auditor`, `typescript`) and stops if any of them failed.
3. **Deploy.** It calls the Dokploy API (`compose.deploy`) and follows the deployment until Dokploy reports `done` or `error`. Dokploy clones the branch the compose service is set to, builds every image on the server (`docker compose up -d --build`) and replaces the containers whose image or settings changed.
4. **Smoke check.** `GET /healthz` on the four public addresses.

Dokploy's own auto-deploy on push is off, so an untested commit never deploys. One deploy runs at a time.

## Settings

Environment variables of the compose service in Dokploy (Environment tab). Dokploy writes them to `.env` next to `compose.yaml`.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY` | yes | The policy signer's operator; the indexer trusts grant accounts it opened |
| `POLICY_KEY`, `REFUND_KEY`, `POLICY_SIGNER_TOKEN` | yes | See `backend/policy-signer/README.md` |
| `SIMPLE_ADAPTER_SECRET` | yes | Shared by the adapter and the gateway, 32+ characters |
| `ANTHROPIC_API_KEY` | yes | The adapter's vendor key |
| `PROVIDER_GATEWAY_PAY_TO` | yes | The account the gateway is paid to |
| `PROVIDER_GATEWAY_ACCOUNT_KEY`, `PROVIDER_GATEWAY_PROVIDER_NAME` | for receipts | The key of `PAY_TO` and the provider's ENS name; receipts are off while the key is empty |
| `AUDITOR_ACCOUNT_ID`, `AUDITOR_ACCOUNT_KEY` | for the auditor | Its own Hedera account; without them only the auditor fails to start |
| `AUDITOR_TOKEN`, `AUDITOR_ENS_PRIVATE_KEY` | no | Bearer token for `POST /audits`; ENS delisting |
| `RECEIPT_TOPIC`, `REQUEST_FEED_TOPIC_ID`, `SEPOLIA_RPC_URL`, `PER_CALL_CAP_USDC`, `SIMPLE_ADAPTER_MODELS`, `INDEXER_CORS_ORIGINS`, `REFERENCE_MODEL` | no | Defaults in `compose.yaml` |
| `MAX_OPEN_GRANTS_PER_LAB` | no | Most open grants one lab account may hold at the policy signer, default 3 in `compose.yaml` |
| `MAX_GRANTS_PER_LAB_PER_DAY` | no | Most grants one lab account may open at the policy signer in any 24 hours, default 10 in `compose.yaml` |
| `PLATFORM_ADMIN_TOKEN`, `PLATFORM_ALLOWED_ORIGINS` | for the platform API | The admin token (32+ characters) and the frontend's origins, comma-separated; without either only the platform API fails to start. `PLATFORM_API_PUBLIC_URL`, `POLICY_SIGNER_PUBLIC_URL` and `WEB_RUNNER_URL` have defaults in `compose.yaml` |
| `WEB_RUNNER_ALLOWED_ORIGINS`, `PROBONO_POLICY_KEY` | for the web runner | The platform's origins, comma-separated, and the policy public key as raw hex (the signer's `GET /policy-key`); it also uses `POLICY_SIGNER_TOKEN`. Without them only the web runner fails to start |
| `PROBONO_DB_INDEXER_PASSWORD`, `PROBONO_DB_AUDITOR_PASSWORD` | for the indexer and the auditor | Passwords of the logins `indexer` and `auditor` on the shared Postgres (database `probono`); the auditor worker uses `auditor`'s. Without them only these three fail to start. `AUDITOR_SCALE` (default 1) is 0 only while the auditor's data is moved (below) |

A change to a variable takes effect at the next deploy (Dokploy → Deploy, or run the workflow).

## One-time setup

**Dokploy (done).** Project `probono`, compose service `backend`: source GitHub `zelenevn/probono`, compose path `./deploy/dokploy/compose.yaml`, auto-deploy off, domains as in the table above (Let's Encrypt).

**GitHub (repository owner).** Create an API key in Dokploy (Settings → Profile → API/CLI), then:

```sh
gh api -X PUT repos/zelenevn/probono/environments/dokploy
gh secret set DOKPLOY_API_KEY -R zelenevn/probono -e dokploy          # paste the key
gh variable set DOKPLOY_COMPOSE_ID -R zelenevn/probono -e dokploy -b <composeId>
```

## netcup

The netcup stack (Coolify, [`deploy/netcup`](../netcup/README.md)) belongs to another developer. Its workflow `deploy.yml` no longer runs on push; it can still be run by hand with `confirm` set to `netcup`.

## Indexer and auditor: moving to the shared Postgres

The indexer and the auditor (with its worker) used to have a Postgres container each, `indexer-db` and `auditor-db`. They now use the shared instance `probono-db-hr40lv` (database `probono`) over the external network `probono-db`, as the logins `indexer` and `auditor`; each login owns the schema of its name and has it as its `search_path`, so goose's `goose_db_version` and every table land there. `db-setup` creates the logins and schemas. Each of the three holds at most 5 connections (its pgx pool's `MaxConns`), 15 in all. The old volumes `indexer-pgdata` and `auditor-pgdata` stay declared in `compose.yaml` but are no longer mounted, so the old data stays on the server until it is removed by hand (step 5).

| Table | Rebuildable | If it is lost |
| --- | --- | --- |
| indexer: `cursors`, `transfers`, `receipts`, `grants`, `grant_notices` | yes: ledger facts, read again from the Mirror Node from the start | The indexer re-reads everything; until it has, `/payments`, `/receipts` and `/grants` are incomplete (`indexedAt` is `null` after the start) and the auditor answers `payment_not_indexed` (retried). The `id`s, the API's page cursors, are numbered afresh |
| auditor: `audits` | no | Lab requests and answers, kept nowhere else. Audits without a verdict are lost (the lab would have to send them again); settled ones lose their detail and `POST /audits` answers `already_audited` |
| auditor: `jobs`, `results` | no | The queue and the workers' findings: audits waiting for a run or a settle would never be settled |
| auditor: `outbox` | posted rows yes (imported from the topic at start), unposted no | Verdicts and delistings decided but not yet posted are never posted; the transaction ID of a try in progress is forgotten |
| auditor: `delisting_actions` | no | Pending ENS or names-file actions are not retried; the hash of a sent ENS transaction is forgotten, so another may be sent |
| auditor: `providers` | mostly: registry and topic at start | Scores are recomputed from the topic, but unposted outbox rows no longer count |
| auditor: `binding`, `workers` | yes | Rewritten at start from the settings and by the workers' heartbeats |

So the indexer is not copied: it re-indexes into its empty schema. The auditor's whole database is copied by [`migrate-auditor-db.sh`](./migrate-auditor-db.sh), by hand, never automatically, and the auditor never serves on the new schema before the copy: it is deployed at scale 0, its schema is made by `/auditor migrate` (migrations only, no binding, no server), the data is copied in, and only then is it started.

What the script does: in the temporary old database it renames the schema `public` to `auditor`, so that `pg_dump --data-only` names the new schema itself and no line of the dump is rewritten, and renames it back when it ends, however it ends. The load is one transaction as the login `auditor`: it locks the tables, counts again what would block a copy, empties them, loads the dump and compares every table (row count and a checksum of its rows) and every identity sequence with the old database; any error or difference rolls the whole transaction back. It refuses to start while any other session of `auditor` is open, when the two sides are at different migrations or hold different tables, or when the new schema already holds an audit, job, result, delisting action or outbox row of its own. **The dump is a file in `$TMPDIR` (mode 0600) while the script runs and holds the labs' requests and responses**; the script removes it when it ends, also on an error or Ctrl-C. [`test-migrate-auditor-db.sh`](./test-migrate-auditor-db.sh) runs all of this against throwaway containers (Docker and Go needed).

The order, on the server, as root:

1. **Variables.** In Dokploy set `PROBONO_DB_INDEXER_PASSWORD` and `PROBONO_DB_AUDITOR_PASSWORD`, the same values `db-setup` gives the two logins, and `AUDITOR_SCALE=0`.
2. **Deploy** (Dokploy → Deploy). `db-setup` creates the logins and schemas, the indexer starts reading from the start, and `auditor` and `auditor-worker` get no container (their image is still built). `indexer-db` and `auditor-db` are no longer in the file; Dokploy removes them as orphans and their volumes stay. Then make the auditor's schema, with the image just built:

   ```sh
   P=$(docker ps --filter label=com.docker.compose.service=indexer --format '{{.Label "com.docker.compose.project"}}' | head -1)
   docker ps -a --filter label=com.docker.compose.project=$P --filter label=com.docker.compose.service=auditor   # expect nothing
   read -rs PW     # the value of PROBONO_DB_AUDITOR_PASSWORD
   export AUDITOR_DATABASE_URL="postgres://auditor:$PW@probono-db-hr40lv:5432/probono"
   docker run --rm --network probono-db -e AUDITOR_DATABASE_URL probono/auditor:latest migrate
   unset PW AUDITOR_DATABASE_URL
   ```

3. **Copy.** First make sure nothing uses the old volume; if `auditor-db` is still there (Dokploy did not remove it), stop it with `docker stop` and do not remove it, then use it itself in place of the temporary container below (`docker start` it, `--network none` does not apply). Otherwise start the old database on its volume, temporarily and with no network; with existing data it needs no password variable, and `--rm` removes only the container when it stops:

   ```sh
   V=${P}_auditor-pgdata
   docker volume inspect "$V" >/dev/null                        # the volume exists
   if [ -n "$(docker ps -a -q --filter volume=$V)" ]; then
     docker ps -a --filter volume=$V; echo "the volume is in use: stop here"
   else
     docker run -d --rm --name probono-old-auditor-db --network none \
       -v "$V:/var/lib/postgresql/data" postgres:17-alpine
   fi
   until docker exec probono-old-auditor-db pg_isready -q -U auditor -d auditor; do sleep 1; done
   NEW=$(docker ps -q --filter name=probono-db-hr40lv)
   # only if the shared instance asks for a password over its local socket:
   # read -rs PGPASSWORD && export PGPASSWORD
   /etc/dokploy/compose/$P/code/deploy/dokploy/migrate-auditor-db.sh probono-old-auditor-db "$NEW"
   docker stop probono-old-auditor-db
   ```

   If the script stops, nothing was copied: every check before the load changes nothing, and the load is one transaction that was rolled back, so the new schema is exactly as `migrate` left it (and the old database's schema is `public` again). Fix the cause it names and run it again. Only "the new schema already holds … row(s) of its own" means an auditor ran on the new schema; then which data wins has to be decided before anything else.
4. **Start the auditor.** Remove `AUDITOR_SCALE` in Dokploy (or set it to 1) and deploy. Check: its log shows the reconcile with no score warning; `GET https://probono-auditor.zlnck.dev/healthz` shows the `unsettledAudits` and `unpostedMessages` of before; `GET /providers` the same scores. The indexer's `/healthz` answers, `indexedAt` stops being `null` once it has read every source, and `/grants` lists the grants again.
5. **Remove the old volumes**, once both are checked: `docker volume rm ${P}_indexer-pgdata ${P}_auditor-pgdata`, then drop their two lines from `compose.yaml` and the old `INDEXER_DB_PASSWORD` and `AUDITOR_DB_PASSWORD` from Dokploy.
