# Deploy to Dokploy

The whole backend runs on Dokploy at https://dokploy.zlnck.dev, project `probono`, one compose service `backend` built from [`compose.yaml`](./compose.yaml). The frontend is not here: it deploys to Cloudflare Workers (`.github/workflows/frontend.yml`).

| Service | Address | Notes |
| --- | --- | --- |
| `provider-gateway` | https://probono-api.zlnck.dev | x402 gateway in front of `simple-adapter` (Anthropic). Prices in [`config/prices.json`](./config/prices.json) |
| `indexer` | https://probono-indexer.zlnck.dev | Reads the request feed and the receipt topic; Postgres `indexer-db` |
| `policy-signer` | https://probono-signer.zlnck.dev | Opens grants and decides payments; names from ENS on Sepolia (`probono.eth`) |
| `auditor` | https://probono-auditor.zlnck.dev | Audits receipts; Postgres `auditor-db`, `auditor-worker` with Ollama (`llama3.2:3b`) as the reference. Registry in [`config/auditor-registry.json`](./config/auditor-registry.json) |
| `simple-adapter`, `indexer-db`, `auditor-db`, `auditor-worker`, `ollama` | not public | Only on the stack's own network |
| `platform-api` | https://probono-platform-api.zlnck.dev | Registration, `/config`, request checks, specifications and reports; holds no key. State in the shared Postgres, schema `platform_api` |
| `web-runner` | https://probono-web-runner.zlnck.dev | Opens grants and runs paid calls for labs signed in with a wallet; opens grants at `policy-signer` with its token; volume `web-runner-state` holds those grants' lab keys |
| `db-setup` | not public | Runs once per deploy and exits: creates or updates the logins and schemas on the shared Postgres (see [Shared Postgres](#shared-postgres)); the services that use the database start after it succeeds |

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
| `INDEXER_DB_PASSWORD`, `AUDITOR_DB_PASSWORD` | yes | The two Postgres passwords |
| `AUDITOR_ACCOUNT_ID`, `AUDITOR_ACCOUNT_KEY` | for the auditor | Its own Hedera account; without them only the auditor fails to start |
| `AUDITOR_TOKEN`, `AUDITOR_ENS_PRIVATE_KEY` | no | Bearer token for `POST /audits`; ENS delisting |
| `RECEIPT_TOPIC`, `REQUEST_FEED_TOPIC_ID`, `SEPOLIA_RPC_URL`, `PER_CALL_CAP_USDC`, `SIMPLE_ADAPTER_MODELS`, `INDEXER_CORS_ORIGINS`, `REFERENCE_MODEL` | no | Defaults in `compose.yaml` |
| `MAX_OPEN_GRANTS_PER_LAB` | no | Most open grants one lab account may hold at the policy signer, default 3 in `compose.yaml` |
| `MAX_GRANTS_PER_LAB_PER_DAY` | no | Most grants one lab account may open at the policy signer in any 24 hours, default 10 in `compose.yaml` |
| `PLATFORM_ADMIN_TOKEN`, `PLATFORM_ALLOWED_ORIGINS` | for the platform API | The admin token (32+ characters) and the frontend's origins, comma-separated; without either only the platform API fails to start. `PLATFORM_API_PUBLIC_URL`, `POLICY_SIGNER_PUBLIC_URL` and `WEB_RUNNER_URL` have defaults in `compose.yaml` |
| `WEB_RUNNER_ALLOWED_ORIGINS`, `PROBONO_POLICY_KEY` | for the web runner | The platform's origins, comma-separated, and the policy public key as raw hex (the signer's `GET /policy-key`); it also uses `POLICY_SIGNER_TOKEN`. Without them only the web runner fails to start |
| `PROBONO_DB_ADMIN_PASSWORD` | for the database | The password of `probono_admin` on the shared Postgres, as set in Dokploy's Postgres service. Without it `db-setup` stops with a clear message, and the services that use the database do not start |
| `PROBONO_DB_INDEXER_PASSWORD`, `PROBONO_DB_AUDITOR_PASSWORD`, `PROBONO_DB_POLICY_SIGNER_PASSWORD`, `PROBONO_DB_PLATFORM_API_PASSWORD`, `PROBONO_DB_WEB_RUNNER_PASSWORD`, `PROBONO_DB_PROVIDER_GATEWAY_PASSWORD` | each for its service | The password of each service's login, hex only (`openssl rand -hex 32`), because compose writes it into the service's database URL. An empty one makes `db-setup` skip that login; the platform API needs `PROBONO_DB_PLATFORM_API_PASSWORD` |

A change to a variable takes effect at the next deploy (Dokploy → Deploy, or run the workflow).

## Shared Postgres

Every backend service that keeps state in Postgres uses one instance managed by Dokploy, not part of this compose file: the Postgres service `probono-db-hr40lv` (port 5432, database `probono`, admin `probono_admin`). The instance is attached to the dedicated external Docker network `probono-db`, created on the server for it; only the services that use the database, and `db-setup`, join it, listing `networks: [default, probono-db]`. Nothing else on the server is on that network.

**One login and one schema per service:** `indexer`, `auditor`, `policy_signer`, `platform_api`, `web_runner`, `provider_gateway`. Each login owns the schema of the same name and has `search_path` set to it, so a service connects with a plain URL, `postgres://<login>:<password>@probono-db-hr40lv:5432/probono`, and its migrations create their tables in its own schema without naming it. No login has any right on another login's schema, and `CREATE` on `public` is revoked from `PUBLIC`.

**`db-setup`** ([`db-setup/`](./db-setup)) is a one-shot service (`restart: "no"`) built from `postgres:17-alpine`. At every deploy it connects as `probono_admin` and, for each login whose `PROBONO_DB_<NAME>_PASSWORD` is set: creates the role if it is missing, sets its password (so changing the variable and redeploying rotates it), resets its attributes (`nosuperuser nocreatedb nocreaterole noinherit nobypassrls noreplication`, no connection limit), creates the schema `AUTHORIZATION` the role if it is missing, sets the role's `search_path`, revokes `PUBLIC`'s rights on the schema, and grants the role `CONNECT` on `probono`. For the database as a whole it revokes `CREATE` on `public`, `CONNECT` and `TEMPORARY` on `probono`, and `CONNECT` on `template1` from `PUBLIC` (the last only when the admin is a superuser or owns `template1`; otherwise it says so and goes on). It stops with an error, changing nothing more, when a schema of a login's name exists and is owned by another role, and before it connects at all when a login password holds a character outside `0-9 A-Z a-z . _ ~ -`, because the password goes into a URL unescaped; the message names the variable, never the value. A login whose variable is empty is skipped with a log line, so the logins can be filled in one at a time. It never prints a password: the script reads each one with psql's `\getenv`. Without `PROBONO_DB_ADMIN_PASSWORD` it exits non-zero. Every service that uses the database depends on it with `condition: service_completed_successfully` and no `required: false`: **when `db-setup` fails, those services do not start and the deploy stops. That is intended**, so a service never runs against a database that is not prepared. The provider gateway is the one exception: it does not depend on `db-setup`, so the paid API never waits on it, and it connects lazily and retries. `./db-setup/test.sh` checks all of this against a throwaway Postgres container (two runs, a schema owned by someone else, refused passwords, reset attributes, isolation, database rights, rotation, no password in the output).

**Setup order:**

1. Create the Postgres service in Dokploy (done: `probono-db-hr40lv`) and note its admin password.
2. Set `PROBONO_DB_ADMIN_PASSWORD` and each service's `PROBONO_DB_<NAME>_PASSWORD` (hex) in the compose service's environment.
3. Deploy. `db-setup` runs first; the services that use the database start once it has succeeded and migrate their own schemas.

**Backups:** Dokploy's Postgres backups of `probono-db-hr40lv` (Dokploy → the Postgres service → Backups) cover every service's schema at once.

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
