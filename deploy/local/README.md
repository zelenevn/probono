# Local stack

The whole system on one machine with Docker Compose, on Hedera testnet, with throwaway accounts and scratch topics: a local model, the provider gateway in front of it, the policy signer, and the indexer with its database. One script prepares a throwaway environment, one drives a grant through every part, and one gives the money back.

Everything it creates on the ledger is throwaway. It never uses the live policy key, the shared request feed or the shared receipt log.

## What it needs

- Docker with Compose v2, and about 6 GB of disk for the images and the model (`llama3.2:3b` is a 2 GB download, kept in the `probono-local_ollama` volume across runs).
- Node 22.18 or later.
- The repo-root `.env` with `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY`. The operator needs at least 30 HBAR and 0.008 USDC. Of the rest of the root `.env`, setup reads only `LOCAL_MODEL`, if it is set there; the stack and the run never read the root `.env`.
- Ports 8081, 8083 and 8084 free on 127.0.0.1. `LOCAL_SIGNER_PORT`, `LOCAL_GATEWAY_PORT` and `LOCAL_INDEXER_PORT` move the published ports in Compose only: the run script and the name file always use 8081, 8083 and 8084, so keep the defaults to run the script.

## Run it

```sh
cd deploy/local
./setup.sh                                  # about 20 s
docker compose up -d --build --wait         # first time: build and model download, 5 to 15 min
./run-grant.sh                              # about 3.5 min, 2 of them waiting for the closing job
./teardown.sh                               # about 30 s
```

`./setup.sh` installs the Node packages it needs (`packages/shared`, `agents/tools`, this folder) if they are missing, then:

- creates two scratch topics (request feed, receipt log), with no admin or submit key;
- generates a policy key, a refund key, a signer token and a database password;
- creates three accounts, each with its own new key and associated with USDC: the provider (2 HBAR, for receipt fees), the lab (3 HBAR, 0.005 USDC) and the donor (3 HBAR, 0.003 USDC);
- writes `deploy/local/.env` (all keys, mode 0600) and `.state/` (the name file, the price file, the donor's mandate, an inventory of what it created). Both are git-ignored;
- prints what it created, with transaction IDs, and what it cost. It never prints a key.

Setup refuses to run while `.env` or `.state/` exists, so it can never leave funds behind by running twice: run `./teardown.sh` first. If setup stops halfway, what it already created is in `.env` and `.state/ledger.json`, and `./teardown.sh` returns it.

`./teardown.sh`:

1. stops the stack. If the gateway's receipt outbox still holds receipts it has not posted, it stops there; start the stack, wait, and run it again (or pass `--force` to drop them);
2. removes the volumes that belong to this environment (receipt outbox, signer registry, database) and keeps the model;
3. sends any USDC left in a grant account back to the operator (signed with the throwaway policy and refund keys);
4. sends the lab's, donor's and provider's USDC back to the operator, then deletes the three accounts with the operator as the beneficiary, which returns every remaining tinybar;
5. checks again: every balance is read until two Mirror Node reads a few seconds apart agree, so a lagging zero is never taken as an answer. Every grant account must hold no USDC and the three throwaway accounts must be deleted;
6. removes `.env` and `.state/` only if all of that holds. Otherwise, or if a grant key file cannot be read, it keeps both, with every key, lists what is left, and can be run again.

Topics and grant accounts stay on the ledger; grant accounts never hold HBAR (the signer creates them with none) and teardown empties their USDC.

## The services

| Service | From | Address | Health check |
| --- | --- | --- | --- |
| `ollama` | `ollama/ollama:0.40.21`, pulls `LOCAL_MODEL` at start | inside the network only | the model is pulled (`ollama show`) |
| `provider-gateway` | `backend/provider-gateway` | http://127.0.0.1:8083 (`/docs`) | `/provider-gateway healthcheck` |
| `policy-signer` | `backend/policy-signer/Dockerfile` | http://127.0.0.1:8081 | `GET /healthz` |
| `indexer-db` | `postgres:17-alpine` | inside the network only | `pg_isready` |
| `indexer` | `backend/indexer` | http://127.0.0.1:8084 (`/docs`) | `/indexer healthcheck` |

`docker compose up --wait` returns only when every service is healthy. Ports are published on 127.0.0.1 only. The receipt outbox, the signer's registry cache, the database and the model are named volumes.

Settings, all from `.env` (written by setup):

- **Gateway:** upstream `http://ollama:11434/v1`; paid in testnet USDC to the provider account; one price for the model, 0.001 USDC, as a single tier of 256 output tokens (`.state/prices.json`); receipts on, signed by the provider's key, posted to the scratch receipt topic under the name `provider.providers.probono.eth`.
- **Signer:** the root operator pays for grant accounts, refunds and its messages; throwaway policy and refund keys; `PER_CALL_CAP_USDC` 0.01; the scratch topics (`REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID`); the name file as its provider directory, chosen with `PROBONO_NAME_SOURCE=file` (allowed because both topics are scratch topics; the startup line says `names resolved with the stand-in provider directory`); closing job at its defaults (first run 136 s after start, then every 30 s).
- **Indexer:** watches the lab's own account as the escrow (as `deploy/netcup` does) and the scratch receipt topic, polling every 15 s. It reads grants from the scratch request feed and takes the root operator as the signer's operator, so `GET /grants` lists the grants this stack opens.

The model can be changed before setup with `LOCAL_MODEL=<ollama model> ./setup.sh`; the price file names it.

### The vendor adapter

The simple adapter is not part of the default stack. `docker compose --profile vendor up -d --build` adds it (with a small busybox probe, since its image has no shell for a health check). To route the gateway to it, set `LOCAL_UPSTREAM_URL=http://simple-adapter:8085/v1`, `LOCAL_UPSTREAM_KEY` and `SIMPLE_ADAPTER_SECRET` (the same value, 32+ characters), `ANTHROPIC_API_KEY` and `SIMPLE_ADAPTER_MODELS` in `deploy/local/.env`, and price the adapter's model in `.state/prices.json`. That costs real vendor money; the default stack does not.

## The end-to-end run

`./run-grant.sh` runs the project's own command line (`agents/tools/src/bin.ts`) from the host against the stack, as the lab or the donor, with an environment it builds from `.env` only (never the root `.env`), with names read from the stand-in name file (`PROBONO_NAME_SOURCE=file`) because no ENS name points at the throwaway accounts. The file uses the real namespaces (`lab.labs.probono.eth`, `donor.donors.probono.eth`, `provider.providers.probono.eth`) and gives the gateway as the provider's `openai` base URL, `http://127.0.0.1:8083/v1`, which the tools call at `/chat/completions`; and checks each step against the Mirror Node, the signer and the indexer:

1. Quote the gateway; one plain paid call from the lab's own account; the answer is model text; the ledger shows the provider paid.
2. The gateway's `usage.receipt` for that call is on the scratch receipt topic, posted by the provider, and `check-receipt` reports `matched`.
3. `open-grant`, then `post-request` for two calls; the budget is twice the quoted price.
4. The donor runs `list-requests`, `verify-request` (five passes) and `fund-grant` with the exact budget; the signer shows the grant `active`.
5. `grant-call` through the signer and the gateway; the ledger shows the grant account paying the provider; the signer shows the amount spent.
6. The receipt for that call appears and matches.
7. `post-result`; the closing job refunds the unspent half to the donor, posts `grant.closed`, and the signer shows the grant `closed` with a zero balance. This waits for the closing job, up to about 3 minutes.
8. The indexer's `GET /payments` shows both payments with their receipts matched.

It stops at the first step that fails and names it. A step that cannot pass because of a known mismatch between the parts is reported as blocked, with the reason, and the run goes on. Then it sends one request twice with the same seed and records whether the text is identical.

Each run writes `.state/runs/run-<time>.json`: every step's status, transaction and account IDs, the answers, and the cost.

Step 8 is reported as blocked today: the indexer reads one configured escrow account (here the lab's own account), so it lists the plain payment but not the payment from the grant's own account. See "Known mismatches" below.

## Costs

Measured on 2026-12-05 with the operator's balances before and after:

| | HBAR | USDC |
| --- | --- | --- |
| `./setup.sh` | 15.6 leave the operator: 8 to the three accounts, about 7.6 in fees (topics, accounts, associations) | 0.008 to the lab and donor |
| `./run-grant.sh` | about 2.9 in fees across all accounts, about 1.5 of it for the grant account the signer opens | 0.004 paid to the throwaway provider (three plain calls, one grant call); the donor's unspent 0.001 comes back by the refund |
| `./teardown.sh` | about 6.3 come back; its own fees are under 0.5 | all 0.008 come back |
| **One full cycle** | **about 12 HBAR, net** | **0** |

Time, after the first build and model download: setup 20 s, `docker compose up --wait` 20 to 50 s, the run 3.5 min (2 min of it waiting for the closing job), teardown 20 s.

## Known mismatches between the parts

Found by running the stack on 2026-12-05. Fixed in this folder's neighbours: the signer now reads `REQUEST_FEED_TOPIC_ID` and `RECEIPT_LOG_TOPIC_ID` (it could not run on scratch topics before), and the tools retry a 409 from the gateway and read its OpenAI-shaped errors. Open, for the owners of `backend/`:

- **The indexer reads one escrow account** (`INDEXER_ESCROW_ACCOUNT`); every grant pays from its own account, so grant payments are not listed. Step 8 is blocked by it.
- **The gateway does not read `maxTokens`.** The tools send the canonical request; the gateway reads only `max_tokens`/`max_completion_tokens`, so it prices every canonical request at its top tier and inserts `max_tokens` = the top tier. The model ignores `maxTokens` and `template` (measured: `maxTokens: 5` gave 52 tokens). Harmless here because the price file has one tier of 256, the same as the tools' default.
- **Receipts carry no `grantId`, and `modelHash` is 64 zeros** (the gateway's provisional rules); the request and response hashes do match the tools' records.
- **Timeouts:** the tools wait 60 s for a provider; the gateway may legitimately take its 75 s upstream timeout plus settlement and up to 30 s for the Mirror Node.

## Logs

```sh
docker compose ps                         # health of every service
docker compose logs -f provider-gateway   # one JSON line per chat request: outcome, amount, transaction, receipt
docker compose logs -f policy-signer      # startup line names the topics; closing job lines
docker compose logs -f indexer
docker compose logs -f ollama             # model download progress
docker compose exec ollama ollama list
```

The gateway's lines carry `outcome` (`served`, `payment_required`, `replay`, ...) and `receipt` (`queued`). The signer logs every `closing <grant> ...` step and every refusal reason.

## Pointing a local web platform at it

- **Indexer:** a setting. The platform reads `VITE_INDEXER_URL`, whose default `http://localhost:8084` is this stack's indexer; CORS allows any origin here.
- **Topics:** not a setting today. The platform reads the request feed and the receipt log from `packages/shared/config/probono.json` at build time (`frontend/platform/src/integrations/probono.ts`), so a locally run platform shows the shared topics, not this stack's scratch topics. Showing the scratch topics needs a change in `frontend/` (for example `VITE_` overrides for the two topic IDs, as the tools and the signer read `REQUEST_FEED_TOPIC_ID` and `RECEIPT_LOG_TOPIC_ID`); editing the shared config file would move every other component too.

## Tests

```sh
npm run check     # type-check, Biome, unit tests of the scripts' pure parts
```
