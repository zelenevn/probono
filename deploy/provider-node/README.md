# Provider node

What a provider runs to earn by serving an open model on Probono, on one machine: Ollama, the model server, and the [provider gateway](../../backend/provider-gateway) in front of it, which sells the model's answers per call for USDC on Hedera testnet. The provider agent (`AGENT_ROLE=provider`, see [`agents/plugins/claude-code`](../../agents/plugins/claude-code)) decides which open model this node serves and at which prices, and reconfigures it.

## The services

| Service | From | Address |
| --- | --- | --- |
| `ollama` | `ollama/ollama:0.40.21`, the image the local stack pins | `127.0.0.1:11434` (`PROVIDER_NODE_OLLAMA_PORT` moves it) |
| `provider-gateway` | built from `backend/provider-gateway` | `127.0.0.1:8093` |

Both are published on 127.0.0.1 only. The gateway reads its upstream as `http://ollama:11434/v1`, its price file from `state/prices.json` and its account settings from `.env`. Models are kept in the `ollama` volume, the receipts the gateway has not posted yet in the `receipts` volume.

## Start it

1. Copy `.env.example` to `.env` and fill it in: the provider's testnet account and its key, its ENS name and the receipt topic. `.env` is git-ignored and readable by you only (`chmod 600 .env`); never commit it.
2. Copy `provider-policy.example.json` somewhere outside the repository and set your own figures, above all `costPerHourUsdc`, what one hour of this machine costs you, `feePerCallUsdc`, what each served call costs you in fees, and `maxModelGb`. The example's fee per call, 0.0005 USDC, is the fee per credit measured on a local stack, rounded up; `probono provider-earnings` prints the observed fee per credit to set it from, and warns when it is more than 20% above the policy's.
3. Start the model server: `docker compose up -d ollama`. The gateway does not start before the agent has written a price file.
4. Point the agent at this folder and at the policy: `PROBONO_PROVIDER_NODE_DIR=<this folder>`, `PROBONO_PROVIDER_POLICY=<the policy file>`, and `PROBONO_OLLAMA_URL` if you moved the port. The agent's account (`AGENT_ACCOUNT_ID`) must be the gateway's payee, `PROVIDER_GATEWAY_PAY_TO`.

Then run a round: `probono provider-plan` shows the ranking and the verdict and changes nothing; the agent's `propose_serving` saves a decision, and `apply_serving` (or `probono provider-apply --decision <id>`) applies it.

## How the agent changes the node

Only `apply_serving` changes anything, and only for the newest saved decision whose verdict is `serve`, younger than the policy's `maxDecisionAgeSeconds`, made under the policy file as it is now:

1. It pulls the model through Ollama if it is missing.
2. It benchmarks the model and runs the decision function again with the measured speed; if the answer is no longer `serve` for this model, it stops and changes nothing.
3. It writes `state/prices.json` (the gateway's price file, one model, a tier for every output size up to the largest the model writes within `maxAnswerSeconds`) and `state/gateway.env` (`PROVIDER_GATEWAY_MAX_IN_FLIGHT`), atomically, keeping the previous ones as `prices.previous.json` and `gateway.previous.env`.
4. It runs `docker compose up -d --force-recreate --wait provider-gateway` in this folder, without a shell.
5. It checks that the gateway lists the model and that an unpaid request for the reference tier gets a 402 with the decided price and the provider's account as payee.
6. If the restart or the check fails, it puts the previous files back and restarts the gateway again (on a first application, it removes the new files and stops the gateway), and says whether that worked.

The agent never stops a node that has become unprofitable: it reports `idle`, and stopping is the owner's choice (`docker compose stop provider-gateway`).

After the model changed, the market finds it under the provider's name only when the provider's ENS `models` record lists it. The registry's admin writes that record; ask for it.

## Limits

- One model at a time, on one machine. The node knows the machine through what Ollama reports; it detects no GPU beyond that.
- The gateway writes a zero model hash in its receipts today, so the auditor cannot check which open model answered.
- `costPerHourUsdc` is your own figure. Only revenue and fees are ledger facts.
- The earnings report counts what the provider's account received since the decision was applied. It cannot tell two gateways on one account apart: on the local stack the node shares its account with the stack's own gateway, so a credit in the window can come from either.
