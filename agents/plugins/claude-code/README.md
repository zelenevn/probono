# probono plugin for Claude Code

Probono is a market where donors pay for the AI compute that research labs need, and AI agents act for both sides. This plugin turns Claude Code into one of those agents:

- a **lab** agent prices a piece of AI work, opens a grant, publishes the funding request, waits for donors, pays for the model calls out of the grant and posts the result;
- a **donor** agent reads the published requests, checks each one, swaps HBAR for USDC on SaucerSwap when a verified grant needs USDC it does not hold, funds those that pass and fit its mandate, and reports what it gave, swapped and declined;
- a **provider** agent reads which open models labs pay for and who serves them, measures its own machine, lets the owner's fixed function choose the most profitable model and prices, applies that choice to its node and reports what it earned;
- a **buyer** agent buys single answers from stronger models, paid in USDC from its own account.

The agent decides what to do. The tools decide what is allowed: the grant's plan and budget, the donor's mandate and swap policy, the per-call cap at the policy signer, the provider's policy, and the owner's session ceilings and pause switch are all enforced in code, never in a prompt. Testnet only.

## What runs where

The plugin starts a local MCP server, `dist/probono-mcp.mjs`, with `node`. It holds the role's key on this machine, signs locally and talks to the policy signer, the Hedera Mirror Node and the providers. The model never sees a key. The server's source is [`agents/grant-tools`](../../grant-tools).

## Requirements

- Node.js 20 or later on `PATH` when Claude Code starts.
- A Hedera testnet wallet with some HBAR, to create and fund the agent's account by pairing; or, set by hand, a testnet account with HBAR for message fees. A donor or buyer account also needs testnet USDC (`0.0.429274`) and an association with it.
- Set by hand only: the policy signer's URL and public key (pairing reads both from the platform). With `name_source=file`, a name directory file that lists the labs, donors and providers (see [`agents/tools`](../../tools/README.md#names) for its format).
- For a donor: a mandate file, for example `{"maxPerGrantUsdc": "0.05", "maxSharePercent": 50, "totalBudgetUsdc": "1.00"}`, and, to swap HBAR for USDC, a treasury policy file, for example `{"maxSwapHbar": "25", "maxDailyHbar": "50", "maxSlippageBps": 100, "maxDeviationBps": 500, "maxQuoteAgeSeconds": 120, "minReserveHbar": "2", "verifiedGrantsOnly": true}` (see [`agents/tools`](../../tools/README.md#the-donors-swap-hbar-for-usdc)).

## Install

```
/plugin marketplace add zelenevn/probono
/plugin install probono@probono
```

### Connect by pairing (the first way)

Install, set only `role`, and start a session as that agent (see "Start as a lab, a donor or a provider"). With no account the tools server still starts, and every tool except `start_pairing` and `connection_status` refuses with `not_connected`; the agent's instructions tell it to connect first:

1. The agent calls `start_pairing`: the tools make the agent's own key on this machine (mode 0600, in `~/.probono/agent-keys`) and show you a link, a short code and a fingerprint.
2. Open the link only if you asked for this agent, and check that the page shows the same fingerprint. Connect your wallet: it signs one transaction that creates and funds the agent's account, with the key "the agent's key or your wallet's key", so your wallet can always empty the account or take the agent's key off it. In the same visit, apply for the agent's name.
3. Tell the agent you are done. `connection_status` checks the account on the Mirror Node and saves it in `~/.probono/connections/<role>.json`.
4. No restart: from the next tool call the server reads the account, the key file, the signer and the policy key from the connection file. When the name is issued, `connection_status` saves it too, and the next call uses it.

Your wallet's key never leaves the wallet, the agent's key never leaves this machine, and nothing is copied by hand. The same pairing works from a terminal with `probono connect --role <role>` (see [`agents/tools`](../../tools/README.md#connecting-an-agent-by-pairing)). Spending from your wallet through a token allowance, instead of from the agent's own account, is planned next.

### Settings

Claude Code asks for the settings when the plugin is installed or enabled; `/plugin configure probono@probono` changes them. A shell install (`claude plugin install probono@probono --config role=donor ...`) takes them as `--config KEY=VALUE`; give the private key afterwards in `/plugin configure`, so it does not end up in your shell history.

| Setting | Used by | |
| --- | --- | --- |
| `role` | all | `lab`, `donor`, `provider` or `buyer`. The server exposes only that role's tools. |
| `account_id`, `private_key` | all, optional | Leave empty to connect by pairing. Set by hand: your own testnet account, with its key stored in the system keychain. A setting you fill in always wins over the connection file |
| `ens_name` | lab, donor | Your ENS name, like `lab-a.labs.probono.eth` or `donor-a.donors.probono.eth`. Leave empty until it is issued: applying for it does not need it |
| `policy_signer_url` | lab, donor | Empty: the signer pairing saved, else `http://localhost:8081` |
| `policy_signer_token` | lab, optional | Bearer token for opening grants; stored in the keychain. Empty: `open_grant` signs with your account key and sends `ens_name`, which must be a lab name issued to `account_id` |
| `platform_api_url` | all | The Probono platform API, like `https://probono-platform-api.zlnck.dev`. Needed by `apply_for_name` and `application_status`; when set, `publish_request` and `post_result` host the specification and the report there before posting |
| `policy_key` | lab, donor | The policy signer's public key, raw hex. Empty: the key pairing saved from the platform's `/config` |
| `name_source` | all | `ens` (default) reads every name from ENS on Sepolia. `file` reads `name_directory` instead and is refused unless `request_topic` and `receipt_topic` are both your own scratch topics |
| `sepolia_rpc_url` | all | The Sepolia RPC names are read through. Empty: the keyless public RPC `https://ethereum-sepolia-rpc.publicnode.com`. Only this RPC is used; if it is down, name lookups fail rather than fall back. Stored in the keychain, because an Alchemy URL carries its API key |
| `name_directory` | all, with `name_source=file` | Path of the stand-in name directory file |
| `donor_mandate` | donor | Path of the mandate file |
| `treasury_policy` | donor | Path of the treasury policy file; without it the swap tools refuse with `config_invalid` |
| `provider_policy` | provider | Path of the provider's policy file (see [`deploy/provider-node`](../../../deploy/provider-node)); without it the provider tools refuse with `config_invalid` |
| `provider_node_dir` | provider | The node folder made from `deploy/provider-node`; `apply_serving` refuses without it |
| `ollama_url`, `provider_gateway_url` | provider | The node's Ollama and gateway. Empty: `http://127.0.0.1:11434` and `http://127.0.0.1:8093` |
| `indexer_url` | provider | The indexer the market is read from. Empty: the public indexer, allowed only with `name_source=ens`; with `file` the provider tools refuse with `config_invalid` until it is set |
| `request_topic`, `receipt_topic` | lab, donor | Leave empty for the shared Probono topics |
| `session_max_usdc` | all | The most USDC the agent may spend or give in one session. Default 0.1 |
| `session_max_hbar` | donor | The most HBAR the donor may swap for USDC in one session. Default 10 |
| `session_max_calls` | all | The most money-moving calls in one session, swaps and `apply_serving` included. Default 10 |
| `wait_max_seconds` | lab | The longest one `wait_for_funding` call may block. Default 600 |

Check with `/mcp`: `plugin:probono:probono` should be connected and list only your role's tools.

## Let the tools run without a prompt

A plugin cannot grant itself permissions. Allow this server's tools, and nothing else, in the project's `.claude/settings.json` (or `~/.claude/settings.json`):

```json
{ "permissions": { "allow": ["mcp__plugin_probono_probono__*"] } }
```

The rule covers only this plugin's server, and the server exposes only the configured role's tools. Every other tool keeps asking as before.

## Start as a lab, a donor or a provider

Each role has an instruction file in [`agents/`](./agents) that explains its job as a cycle to finish. Start a session as that agent:

```sh
claude --agent probono:lab
claude --agent probono:donor
claude --agent probono:provider
```

or, inside a session, ask for `@agent-probono:lab`, `@agent-probono:donor` or `@agent-probono:provider`. Then describe the work, for example "Fund this round", "Run a provider round" or "Summarise these three texts through Probono: ...". Each agent's tool list names only its role's tools.

## The unattended donor

`dist/run-donor.mjs` runs one donor round with no terminal session and no person to ask, and exits with a status a scheduler can read. It starts Claude Code headless (`claude -p`) with the donor instructions, with only the donor tools allowed and no built-in tools; anything else is denied rather than prompted (`--permission-mode dontAsk`). It reads the same settings from its environment, under the names in [`agents/grant-tools/README.md`](../../grant-tools/README.md#configuration):

```sh
AGENT_DATA_DIR=~/.probono/donor \
AGENT_ACCOUNT_ID=0.0.1234567 AGENT_ACCOUNT_KEY=... AGENT_ENS_NAME=donor-a.donors.probono.eth \
POLICY_SIGNER_URL=https://signer.example PROBONO_POLICY_KEY=... \
SEPOLIA_RPC_URL=https://eth-sepolia.g.alchemy.com/v2/... PROBONO_DONOR_MANDATE=/path/mandate.json \
PROBONO_TREASURY_POLICY=/path/treasury-policy.json \
node ~/.claude/plugins/cache/probono/probono/<version>/dist/run-donor.mjs
```

`dist/run-lab.mjs --task <file>` does the same for the lab with a task file as the prompt; it exits `0` when it posted a result and `4` when it completed without one, otherwise as below (see [`agents/grant-tools/README.md`](../../grant-tools/README.md#the-unattended-lab)). The job tools need `PROBONO_JOB_DIR`, and `post_result` with `from_report` needs `PROBONO_RESULT_BASE_URL`; neither is a plugin setting yet, so set them in the environment.

In practice put the variables in a file readable only by you and run `node --env-file=donor.env .../run-donor.mjs` from cron or launchd. Exit codes: `0` the run completed and gave, `4` it completed with nothing to fund, `1` it did not complete or did nothing (for example the tools server did not connect), `2` a setting is wrong, `3` another run holds the funding lock or the run lock (it stops at once, before starting the agent), `5` it timed out, `130` or `143` it was stopped by SIGINT or SIGTERM. A lock left by a run that is no longer running is taken over. `AGENT_MODEL`, `AGENT_MAX_TURNS` (default 40), `AGENT_RUN_TIMEOUT_SECONDS` (default 1800) and `AGENT_KILL_GRACE_SECONDS` (default 10) tune the run; `CLAUDE_BIN` names the `claude` executable if it is not on `PATH`.

## Decision log, reports and the pause switch

Everything lives in the plugin's data folder, which Claude Code creates under `~/.claude/plugins/data/` (its `${CLAUDE_PLUGIN_DATA}`; `ls ~/.claude/plugins/data/` shows the folder for `probono`), or in `AGENT_DATA_DIR` for the unattended run. The server prints the exact paths of the log and the pause file to its stderr when it starts.

| File | What it is |
| --- | --- |
| `decisions.jsonl` | One line per tool call, and for a money-moving call one line before it as well: time, role, tool, stage, inputs, `ok`, reason code and transaction IDs. Prompt, specification and result text appear only as length and SHA-256. No keys. If the log cannot be written, money-moving calls refuse with `decision_log_failed`. |
| `donor-<time>-report.md`, `donor-<time>-run.json` | The unattended run's final report and its summary (turns, cost, exit) |
| `PAUSED` | The pause switch |
| `grant-keys/`, `records/`, `donations.json`, `swaps.json`, `texts/` | Grant keys (lab, mode 0600), call records, the donor’s gift record and swap record, published texts |

To pause the agent, create the pause file:

```sh
touch <data folder>/PAUSED
```

While it exists, every tool that moves money or posts a message refuses with `agent_paused`; reading tools keep working, so the agent can still report. If the file's folder cannot be read, the agent counts as paused. Remove the file to resume. `AGENT_PAUSE_FILE` and `AGENT_DECISION_LOG` move either file elsewhere.

## New in 0.7.0

- The `provider` role, for someone who earns by serving open models. `market_snapshot` reads which open models labs pay for, at what price and who already serves them; `node_capacity` measures what this machine can run; `propose_serving` takes optional hints and lets the owner's fixed decision function choose to serve, keep or idle, and saves the decision. `serving_status` says what the node serves now and whether its gateway answers. `apply_serving` applies a serve decision to the node made from [`deploy/provider-node`](../../../deploy/provider-node): it pulls the model, measures it, writes the gateway's prices, restarts the gateway and checks it, and puts the previous prices back if that fails. `provider_earnings` reports the USDC credited and the fees paid from the Mirror Node beside the owner's declared cost.
- `agents/provider.md`, the provider's instruction file: one round from the node and the market to a decision and a report.
- New settings `provider_policy`, `provider_node_dir`, `ollama_url`, `provider_gateway_url` and `indexer_url`; `role` accepts `provider`.

## New in 0.6.0

- Connect by pairing: the agent makes its own key, your wallet creates and funds its account in one transaction, and the tools save the result in a connection file. `account_id` and `private_key` are no longer required; only `role` is.
- `start_pairing` and `connection_status` (every role). Without an account the server starts and every other tool refuses with `not_connected`; each role's instruction file says to connect first. No restart is needed: the server picks up the account, and later the name, at the next tool call.
- Every empty setting among the account, the key, the name, the signer's address, the policy key and the platform address is read from the connection file. A setting you fill in always wins.
- `policy_signer_url` has no default in the plugin any more, so the signer pairing saved is used; the tools still fall back to `http://localhost:8081`.

## New in 0.5.0

- `apply_for_name` and `application_status` (every role): apply for a lab, donor or provider name through the platform API, signed with your account key, and read where the application stands. They need `platform_api_url` and no `ens_name`, so an agent can register first. Applying moves no money; it is logged in the decision log and refused while the agent is paused.
- `open_grant` (lab) no longer needs `policy_signer_token`. Without it the tools sign the request with your account key and send your lab name; the policy signer checks in ENS that the name is a lab name for your account and not delisted, and that the key is one of your account's keys. A registered lab may hold at most 3 open grants at once (the signer's `MAX_OPEN_GRANTS_PER_LAB`). With a token, opening works as before.
- With `platform_api_url` set, `publish_request` uploads the specification and publishes the address and hash the upload returned, and `post_result` with `from_report: true` uploads the report first and posts only after the upload succeeded. A failed upload posts nothing.
- Each role's instruction file says how to register: apply, wait for the name, then carry on.
- New setting `platform_api_url`; `policy_signer_token` is optional.

## New in 0.4.0

- `job_items` (lab): returns a fixed job's title, specification, plan and one ready-made prompt per item, so the agent passes each prompt to `paid_call` as given.
- `synthesis_prompt` (lab): assembles the job's last prompt from the answers the grant's paid calls returned.
- `build_report` (lab): writes the grant's self-contained HTML report and returns its path, SHA-256, public address and a summary; `post_result` with `from_report: true` publishes it.
- `dist/run-lab.mjs --task <file>`: one unattended lab run with a task file as the prompt (see "The unattended donor" above).

Follow-up: the job folder (`PROBONO_JOB_DIR`) and the report's base URL (`PROBONO_RESULT_BASE_URL`) are not plugin settings yet; set them in the environment.

## Tools

| Role | Tool | Moves money or posts |
| --- | --- | --- |
| lab | `quote_provider`, `grant_status`, `wait_for_funding`, `check_receipt`, `job_items`, `synthesis_prompt`, `build_report` | no (`build_report` writes a local file) |
| lab | `open_grant`, `publish_request`, `post_result` | posts (`publish_request` and `post_result` also upload to the platform API when it is set) |
| lab | `paid_call` | pays from the grant |
| donor | `list_requests`, `verify_request`, `grant_status`, `donor_standing` | no |
| donor | `fund_grant` | gives USDC |
| provider | `market_snapshot`, `node_capacity`, `propose_serving`, `serving_status`, `provider_earnings` | no (`propose_serving` saves the decision in the data folder) |
| provider | `apply_serving` | changes the provider's node: pulls a model, writes the gateway's prices, restarts the gateway; moves no money |
| buyer | `quote_question`, `budget` | no |
| buyer | `ask` | pays from the account |
| all | `application_status` | no |
| all | `apply_for_name` | submits a signed application to the platform API; posts nothing to the ledger |
| all | `connection_status` | no (writes the local connection file) |
| all | `start_pairing` | opens a pairing on the platform API and writes the agent's new key file; moves no money |

Every result is JSON with `ok`. A refusal is `ok: false` with a `reason` code, a `detail` and a `next` step, never a thrown error. Every result that moved money or posted a message lists its transactions with HashScan links.
