# Deploy to Dokploy

The whole backend runs on Dokploy at https://dokploy.zlnck.dev, project `probono`, one compose service `backend` built from [`compose.yaml`](./compose.yaml). The frontend is not here: it deploys to Cloudflare Workers (`.github/workflows/frontend.yml`).

| Service | Address | Notes |
| --- | --- | --- |
| `provider-gateway` | https://probono-api.zlnck.dev | x402 gateway in front of `simple-adapter` (Anthropic). Prices in [`config/prices.json`](./config/prices.json) |
| `indexer` | https://probono-indexer.zlnck.dev | Reads the request feed and the receipt topic; Postgres `indexer-db` |
| `policy-signer` | https://probono-signer.zlnck.dev | Opens grants and decides payments; names from ENS on Sepolia (`probono.eth`) |
| `auditor` | https://probono-auditor.zlnck.dev | Audits receipts; Postgres `auditor-db`, `auditor-worker` with Ollama (`llama3.2:3b`) as the reference. Registry in [`config/auditor-registry.json`](./config/auditor-registry.json) |
| `simple-adapter`, `indexer-db`, `auditor-db`, `auditor-worker`, `ollama` | not public | Only on the stack's own network |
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

**Memory while building.** The server has 16 GB of RAM and runs other stacks. On 2026-12-06 a deploy that rebuilt every image at once (three Go services, four TypeScript services) ran it out of memory with no swap, and the machine stalled until it was restarted. Since then:

- the server has an 8 GB swapfile (`/swapfile`, in `/etc/fstab`), so a memory peak slows the build down instead of freezing the machine;
- the auditor's image is built once: `auditor-worker` runs the same `probono/auditor:latest` with `pull_policy: never` and has no build of its own;
- set `COMPOSE_PARALLEL_LIMIT=1` in the compose service's environment in Dokploy. Dokploy writes it to the `.env` next to `compose.yaml`, and Compose then builds one image at a time (checked with Compose 5.8.1, default bake builder: three builds took 19 s instead of 6 s). A full rebuild takes a few minutes longer, and its memory peak is that of the largest single build, `simple-adapter`, about 2.5 GB.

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
| `PLATFORM_AUTO_APPROVE`, `ENS_ADMIN_PRIVATE_KEY` | demo only | `PLATFORM_AUTO_APPROVE=1` makes the platform API approve every lab, donor and provider application and issue its ENS name itself. The ENS key is passed to the platform API only while it is on; then the platform API holds that key |
| `WEB_RUNNER_ALLOWED_ORIGINS`, `PROBONO_POLICY_KEY` | for the web runner | The platform's origins, comma-separated, and the policy public key as raw hex (the signer's `GET /policy-key`); it also uses `POLICY_SIGNER_TOKEN`. Without them only the web runner fails to start |
| `COMPOSE_PARALLEL_LIMIT` | recommended | `1`, so a deploy builds one image at a time; see "Memory while building" |
| `PLATFORM_FRONTEND_URL` | no | The platform's address, default `https://platform.probono-lab.app` in `compose.yaml`; a pairing's link is `<address>/connect/<code>` |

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
