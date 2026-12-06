# Grant tools MCP server

The MCP server behind the [Claude Code plugin](../plugins/claude-code): it exposes the functions in [`agents/tools`](../tools) as tools an AI agent can call, for one role at a time. It runs on the user's machine over stdio and holds that role's key there. Moved here from `spikes/agent-mcp`, where it began as a lab-only HBAR spike.

## Roles

`AGENT_ROLE` picks the role, and the server lists and accepts only that role's tools. A call to any other name is refused with `tool_not_in_role`.

| Role | Tools |
| --- | --- |
| `lab` | `quote_provider`, `open_grant`, `publish_request`, `grant_status`, `wait_for_funding`, `paid_call`, `post_result`, `check_receipt`, `job_items`, `synthesis_prompt`, `build_report`, `apply_for_name`, `application_status`, `start_pairing`, `connection_status` |
| `donor` | `list_requests`, `verify_request`, `quote_swap`, `propose_swap`, `execute_swap`, `fund_grant`, `grant_status`, `donor_standing`, `apply_for_name`, `application_status`, `start_pairing`, `connection_status` |
| `provider` | `market_snapshot`, `node_capacity`, `propose_serving`, `serving_status`, `apply_serving`, `provider_earnings`, `apply_for_name`, `application_status`, `start_pairing`, `connection_status` |
| `buyer` | `quote_question`, `ask`, `budget`, `apply_for_name`, `application_status`, `start_pairing`, `connection_status` |

The unattended runs allow every tool of their role except the two pairing tools: nobody is there to open a link.

## Starting without an account

The server starts with no account. Before it reads its settings it fills every one left empty (`AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` from the key file, `AGENT_ENS_NAME`, `POLICY_SIGNER_URL`, `PROBONO_POLICY_KEY`, `PROBONO_PLATFORM_API_URL`) from the role's connection file, `~/.probono/connections/<role>.json` or `PROBONO_CONNECTION_FILE` (see "Connecting by pairing" in [`agents/tools`](../tools/README.md#connecting-by-pairing)). A setting that is present always wins, and when `AGENT_ACCOUNT_ID` names another account than the file's, the file is ignored completely. A connection file that names a key file it cannot read stops the server at start.

When there is still no `AGENT_ACCOUNT_ID`, the server is **not connected**: its instructions say so, and every tool except these two answers with the refusal `not_connected`, whose next step is to connect:

| Tool | Kind | What it does |
| --- | --- | --- |
| `start_pairing` | post | Makes the agent's ED25519 key in the agent key folder (`PROBONO_AGENT_KEYS_DIR`, default `~/.probono/agent-keys`), opens a pairing on the platform API (`PROBONO_PLATFORM_API_URL`, default `https://probono-platform-api.zlnck.dev`) and returns `link`, `code`, `fingerprint`, `expiresAt` and a warning to continue only when the page shows the same fingerprint. While a pairing is still waiting it returns the same one (`reused: true`). Refused with `already_connected` once the role has a connection file. |
| `connection_status` | read | Reads the pairing and finishes it, as `probono connect --status` does: once the wallet has created the account, checks on the Mirror Node that the account's key lets the agent's key sign alone, renames the key file to the account's ID, reads the signer's address and policy key from the platform API's `/config` and writes the connection file; once the name is issued, writes it in. Answers `state` (`not_connected`, `waiting`, `expired`, `connected`), the account, the owner's account, the name and the application's status. Safe to call any number of times. |

Both are in every role, connected or not; neither moves money. `start_pairing` is a `post` tool, so it is refused while the agent is paused and is written to the decision log like every call.

**No restart is needed.** While the server has no account, it reads the connection file again at the start of every tool call and becomes connected as soon as the file holds the account and a readable key file. While it is connected with no name, it reads the name again the same way (a buyer needs none). Once the account and the name are both set, it stops reading; the session's ceilings carry on unchanged across the switch. A restart is still needed in one case only: when the connection file is replaced (`probono connect --new`) after the server already had both its account and its name, or when the plugin's own settings change, which Claude Code applies by restarting the server itself.

## Applying for a name

Every role has two tools in [`src/application-tools.ts`](./src/application-tools.ts) that let an agent register before it has a name, against the platform API at `PROBONO_PLATFORM_API_URL` (see "Applying for a name" in [`agents/tools`](../tools/README.md#applying-for-a-name)):

| Tool | Kind | What it does |
| --- | --- | --- |
| `apply_for_name` | post | `role` (`lab`, `donor` or `provider`), `label`, optional `agent_account`, and `fields`, the form's other fields as name and text (for a provider `endpoint` and `models`). Signs the application with the agent's account key and submits it. Returns the application ID, its status, the requested name and both accounts. |
| `application_status` | read | Optional `application_id`. The applications of the agent's account with their status: `submitted`, `approved`, `name_issued` or `rejected`. |

Neither needs `AGENT_ENS_NAME`. Applying moves no money, so it counts against no session ceiling, but it is a `post` tool: it is written to the decision log and refused with `agent_paused` while the pause file exists. Reading the status keeps working while paused.

Each tool is a thin wrapper around one function in `agents/tools`, reached through [`src/backend.ts`](./src/backend.ts) and the environment-driven operations in `agents/tools/src/operations.ts`, which the `probono` command line uses too. The donor's tools are listed in [`src/donor-tools.ts`](./src/donor-tools.ts).

Inputs are plain values: IDs, names, amounts as USDC or HBAR strings, text. No tool takes a key, a file path or the result of a check. `fund_grant` takes a grant ID and runs the checks itself; `execute_swap` takes a decision ID and nothing else. `publish_request` and `post_result` take the specification and result as text, store them under the data folder and compute their SHA-256, so the agent never supplies a hash. `post_result` with `from_report: true` publishes the report `build_report` wrote instead (see "The lab's job and its report").

## The lab's job and its report

When the owner points `PROBONO_JOB_DIR` at a job folder (the demo's is [`demo/`](../../demo)), three read-only lab tools carry the job, so the agent never retypes a prompt and never computes a hash:

| Tool | What it does |
| --- | --- |
| `job_items` | Loads the job with `loadJob` from `agents/tools`: the title and specification to publish, the plan (one line: papers + 1 calls of the job's model from the job's provider), the dataset's SHA-256, and one item per paper with its prompt assembled from the fixed extraction prompt and the dataset. Refuses with `config_invalid` if the folder is not set, a file is missing, the specification does not name the dataset's hash, or the job's seed is not the seed `paid_call` sends (0). |
| `synthesis_prompt` | `grant_id`. Finds this grant's paid calls (the decision log's `paid_call` lines for the grant, plus the payments the signer lists), loads their call records, keeps the extractions that follow the four labelled lines, and assembles the synthesis prompt from them in dataset order. Returns the prompt, the papers included and excluded (with why), and the unit price to use as `max_usdc`. Refuses with `request_invalid` if no extraction parses or the prompt would be longer than 14,000 characters, which keeps it inside the local model's 4,096-token context (about 2,800 tokens at the measured 5 characters per token, 3,500 at a pessimistic 4). |
| `build_report` | `grant_id`. Waits until the signer has counted every payment the decision log names and holds no reservation (up to about 100 s), checks the receipt of every payment whose record is not yet matched, retrying both missing receipts and checks that errored (up to six rounds, 5 s apart), then renders the report with `renderReport` and writes `<reports>/<grantId>.html` and `<grantId>.inputs.json` (the signer state and attempts it was built from, for a byte-identical rebuild). Returns the path, the SHA-256 of the file, its public address when `PROBONO_RESULT_BASE_URL` is set, and a summary: papers extracted, unparsed and without an answer, the synthesis, paid and planned calls, budget, spent, unspent and receipt counts, plus `settled` (whether the signer had counted every logged payment and held no reservation), `complete`, the report's `claim` and `incomplete` line, the unmatched, uncounted and unrecorded payments, and `receiptErrors` with the last error of every receipt check that still failed. It never refuses to build: a partial report says what is missing. |

A paper whose call was refused shows the refusal's reason code from the decision log, because a refused call leaves no call record.

### Uploads to the platform API

When `PROBONO_PLATFORM_API_URL` is set, the specification and the report are hosted by the platform API (`backend/platform-api`), signed by the lab's account key (`uploadFor` in `agents/tools`: `PUT /specs/<grantId>` or `PUT /reports/<grantId>` with `X-Probono-Account`, `X-Probono-Public-Key`, `X-Probono-Timestamp` and `X-Probono-Signature` over `{kind, grantId, sha256, timestamp}`):

- `publish_request` without `spec_uri` uploads the specification's text and publishes the address and SHA-256 the upload returned. With `spec_uri` the agent says where the specification already is, and nothing is uploaded.
- `post_result` with `from_report: true` uploads `<reports>/<grantId>.html` first and posts the result only after the upload succeeded, with the address the upload returned. `PROBONO_RESULT_BASE_URL` is then not needed.
- A failed upload (`platform_unreachable`, `platform_error`, or an answer whose hash or size is not that of the bytes sent) refuses to post, because a posted message cannot be replaced.

Without the setting both tools behave as before.

`post_result` takes either `result` (text, as before) or `from_report: true`, never both. With `from_report` it reads `<reports>/<grantId>.html`, posts its SHA-256 as `resultHash` and `<PROBONO_RESULT_BASE_URL>/<grantId>.html` as `resultUri`. It refuses with `input_invalid` if the report has not been built and with `config_invalid` if neither the platform API nor a base URL is set. Before this change the tool posted either the URI the agent gave or `urn:sha256:<hash>` of the text; neither pointed at bytes anyone could fetch.

For the address to work, whatever serves `PROBONO_RESULT_BASE_URL` must serve the file `build_report` wrote, byte for byte, at `<base>/<grantId>.html`: copy `<reports>/<grantId>.html` there after the run (any static host; the file needs nothing else). The demo serves it on `127.0.0.1:8099` only while it verifies.

## The donor's swap

The donor swaps HBAR for USDC on SaucerSwap when a verified grant needs USDC it does not hold, through three tools over the functions in `agents/tools` (see its README, "The donor's swap", and [decision 0004](../../docs/decisions/0004-saucerswap.md)):

| Tool | Kind | What it does |
| --- | --- | --- |
| `quote_swap` | read | The inputs of a decision: the donor's HBAR and USDC, the open requests with whether each passed the five checks, its gap and what the mandate allows, the USDC still needed, the HBAR it takes (`hbarForNeed`), a live quote, what Hedera's exchange rate gives for the same HBAR, the HBAR swapped in the last 24 hours and any pending swap. `amount_hbar` quotes another amount. The policy's limits are not shown: the agent states what it wants and why, and the policy judges. |
| `propose_swap` | post | `action` (`full`, `partial`, `wait`, `skip`), `amount_hbar` (`"0"` to wait or skip), `reason` (one sentence, at most 200 characters). Runs the policy function on a fresh quote for that amount and publishes `treasury.decision`, approved or rejected. Returns the decision ID, the verdict, the failed rule and its detail, or the minimum USDC. |
| `execute_swap` | spend, in HBAR | `decision_id` only. Swaps exactly the approved amount with the decision's minimum and a 120 s deadline, and publishes `treasury.swap` with the USDC the ledger shows. Returns the HBAR spent, the USDC received and both transactions. |

A rejected proposal is a normal result (`ok: true`, `verdict: "rejected"`, `failedRule`), not a refusal: the decision was made and published. **After a swap proposal is rejected, the session refuses further swap proposals** (`proposal_after_rejection`); waiting and skipping are still accepted. Without this an agent could walk the amount down until something passed, which turns the limits into a search. The next session starts fresh.

## Provider

The provider chooses which open model its node serves and at which prices, through six tools over the functions in `agents/tools` (see its README, "Provider: which open model to serve"). The model proposes, the owner's fixed function decides, and the tools enforce. No owner command is a provider tool.

| Tool | Kind | What it does |
| --- | --- | --- |
| `market_snapshot` | read | Per allowed catalog model: calls paid in the lookback and their mean output, calls live grants still plan and their unit prices, and the competitors with their reference-tier price; unreachable providers named; every figure with its source and time |
| `node_capacity` | read | The machine's memory, the installed and loaded models, and each catalog model's speed, measured or estimated |
| `propose_serving` | read | Optional `hints` (`grant_id`, `model`, `reason`, at most 20). Runs both readers and the decision function and saves the decision; returns its ID, the verdict and reason, the prices in USDC, the expected profit and the ranking. Changes nothing on the node |
| `serving_status` | read | What `serving.json` says the node serves, and whether the node's gateway answers, lists the model and asks what price of whom |
| `apply_serving` | post | `decision_id` only. Applies the newest `serve` decision as `applyServing` does; refused while paused, logged before and after, and counted against `AGENT_SESSION_MAX_CALLS` like a money-moving call, though it moves no money |
| `provider_earnings` | read | `since_hours` (1 to 720, default 24). The USDC credited and the HBAR fees from the Mirror Node, labelled ledger facts, beside the owner's declared cost, labelled the owner's figure, the profit and what the decision expected |

Refusals keep the codes of `agents/tools`, each with its own next step: `decision_unknown`, `decision_superseded`, `decision_not_serve`, `decision_stale`, `policy_changed`, `model_unavailable`, `decision_changed`, `apply_failed`, and `indexer_error` and `model_server_error` from the readers.

## Results

Every call returns JSON, also as MCP `structuredContent`:

```json
{ "ok": true, "tool": "paid_call", "data": { "answer": "...", "paidUsdc": "0.01" },
  "transactions": [{ "what": "payment for this call", "id": "0.0.7162784-1796375000-000000001", "hashscan": "https://hashscan.io/testnet/transaction/0.0.7162784-1796375000-000000001" }] }
{ "ok": false, "tool": "fund_grant", "reason": "mandate_exceeded", "detail": "...", "next": "Your mandate does not allow this gift. ...", "transactions": [] }
```

A refusal or failure is a normal result (`isError` set, nothing thrown) with its reason code, a detail and a sentence saying what to do next. The reason codes are those of `agents/tools` (see its README) plus the server's own:

| Code | Meaning |
| --- | --- |
| `agent_paused` | The pause file exists; a tool that moves money or posts refused |
| `session_spend_ceiling` | The call could move more USDC than the session has left |
| `session_call_ceiling` | The session has made all of its money-moving calls |
| `session_hbar_ceiling` | The swap could move more HBAR than the session has left |
| `proposal_after_rejection` | A swap proposal was already rejected in this session |
| `input_invalid` | An input is missing or malformed, such as an amount that is not a USDC string |
| `tool_not_in_role` | The tool belongs to another role, or does not exist |
| `decision_log_failed` | The decision log could not be written before a money-moving call, or failed earlier in this session; nothing was called |
| `not_connected` | The agent has no account yet: no `AGENT_ACCOUNT_ID` and no connection file. Only `start_pairing` and `connection_status` work |

`platform_unreachable` and `platform_error` come from `agents/tools`: the platform API could not be reached, or refused with the code in the detail. The policy signer's refusals of `open_grant` keep their own codes, each with its own next step: `lab_delisted`, `lab_name_mismatch`, `lab_name_invalid`, `lab_key_not_on_account` and `names_not_from_ens` (do not retry, tell the owner), `ens_unavailable` (try again later), and `too_many_open_grants`, `too_many_open_grants_for_lab` and `too_many_grants_for_lab_today` (wait, then try again).

Every result that moved money or posted a message lists the transaction IDs with their HashScan links, also on failures that carry one. A result whose line in the decision log could not be written carries a `notice` saying so.

## Controls in the server

The server adds its own controls, from configuration, on top of the limits enforced elsewhere; for what enforces each limit (the ledger, the policy signer, tool code or this server's process), see ["Spending controls"](../README.md#spending-controls) in `agents/README.md`. The server's own controls:

- **Session ceilings.** `AGENT_SESSION_MAX_USDC` caps the USDC that money-moving tools (`paid_call`, `fund_grant`, `ask`) may spend or give while this server process runs; `AGENT_SESSION_MAX_HBAR` caps, separately, the HBAR `execute_swap` may swap; `AGENT_SESSION_MAX_CALLS` caps how many money-moving calls, swaps and `apply_serving` included, it lets through. A call refused further down still counts as a call. Before a call, the most it can move is held: the `max_usdc` the agent must give for a paid call, or the `amount_usdc` of a gift. A gift without an amount holds nothing at first; `fundGrant` works out the amount inside its funding lock and, before signing anything, asks the server to hold exactly that amount (`reserve`), which refuses with `session_spend_ceiling` if it does not fit. Holds make parallel calls unable to overspend together. After the call the hold is released and what actually moved is counted:
  - on success, the amount paid or given;
  - on a failure, the `amount` the error carries. `agents/tools` sets it only on errors raised after this call's payment or transfer was signed, so a refusal made before that (`funding_pending` names an earlier gift but moved nothing) counts zero. An outcome that is unknown (`paid_but_no_answer`, `mirror_error`, `funding_unconfirmed`, `post_failed` and the like) counts the amount of that call or gift, not the whole hold. `payment_failed`, `payment_expired`, `payment_invalid` and `funding_failed` count zero, because the money certainly did not move;
  - if the tool fails after the backend call returned, the amount that call moved.

  A swap is held and counted the same way in HBAR: `execute_swap` holds nothing at first, `executeSwap` reads the approved amount from the decision and, inside the swap lock and before signing, asks the server to hold it, which refuses with `session_hbar_ceiling` if it does not fit. An unknown outcome (`swap_unconfirmed`, `post_failed`, `mirror_error`) counts the swap's amount; `swap_failed` counts zero, because the ledger refused it.
- **The pause file** (`AGENT_PAUSE_FILE`, default `<data>/PAUSED`). While it exists, every tool that moves money or posts a message (`open_grant`, `publish_request`, `post_result`, `paid_call`, `fund_grant`, `ask`, `propose_swap`, `execute_swap`), and `apply_for_name`, `start_pairing` and `apply_serving`, refuse with `agent_paused`. Reading tools keep working. It is checked on every call, so it takes effect at once, and it fails closed: if the file's folder cannot be read, the agent counts as paused.
- **The decision log** (`AGENT_DECISION_LOG`, default `<data>/decisions.jsonl`). Lines are appended, mode 0600: `time`, `role`, `tool`, `stage`, `inputs`, `ok`, `reason`, `transactions`. A money-moving call, and `apply_serving`, gets a line with `stage: "before"` (and `ok: null`) before anything is called, and one with `stage: "after"` with its outcome; every other call gets one `after` line, refused and malformed calls included. The text fields `prompt`, `spec` and `result` appear only as `{ chars, sha256 }`. If the line before cannot be written, the call is refused with `decision_log_failed` and nothing is called. If a line after cannot be written, the result says so in `notice`, and every later money-moving call in that session is refused with `decision_log_failed`.

Results and log lines go through one redaction step: the configured `AGENT_ACCOUNT_KEY` and `POLICY_SIGNER_TOKEN`, with or without `0x`, and any DER-encoded ED25519 or secp256k1 private key are replaced by `[redacted]`. The functions already never put keys in errors; this is a second guard.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `AGENT_ROLE` | required | `lab`, `donor`, `provider` or `buyer` |
| `AGENT_DATA_DIR` | `~/.probono/<role>` | The plugin passes `${CLAUDE_PLUGIN_DATA}` |
| `AGENT_PAUSE_FILE` | `<data>/PAUSED` | |
| `AGENT_DECISION_LOG` | `<data>/decisions.jsonl` | Reports of unattended runs are written next to it |
| `AGENT_SESSION_MAX_USDC` | `0.10` | USDC string, at most 6 decimals |
| `AGENT_SESSION_MAX_HBAR` | `10` | HBAR string, at most 8 decimals; the most `execute_swap` may swap in a session |
| `AGENT_SESSION_MAX_CALLS` | `10` | Whole number, 0 allowed |
| `AGENT_WAIT_MAX_SECONDS` | `600` | The cap on one `wait_for_funding` call |
| `AGENT_MAX_TURNS`, `AGENT_RUN_TIMEOUT_SECONDS`, `AGENT_KILL_GRACE_SECONDS` | `40`, `1800`, `10` | Unattended runs only: the agent's turn limit, how long a run may take, and how long a stopped `claude` gets after SIGTERM before SIGKILL. Whole numbers; a malformed value exits `2` |
| `AGENT_TASK_FILE` | | The unattended lab run's task file, if `--task` is not given |
| `PROBONO_JOB_DIR` | unset | The job folder `job_items`, `synthesis_prompt` and `build_report` read; unset, they refuse with `config_invalid` |
| `PROBONO_REPORTS_DIR` | `<data>/reports` | Where `build_report` writes reports and `post_result` reads them |
| `PROBONO_PLATFORM_API_URL` | unset, or the connection's | The platform API's base URL. `apply_for_name` and `application_status` refuse with `config_invalid` without it; `start_pairing` uses `https://probono-platform-api.zlnck.dev` when it is unset |
| `PROBONO_CONNECTION_FILE` | `~/.probono/connections/<role>.json` | The connection file pairing writes and the server reads empty settings from |
| `PROBONO_AGENT_KEYS_DIR` | `~/.probono/agent-keys` | Where `start_pairing` writes the agent's key, mode 0600 |
| `PROBONO_RESULT_BASE_URL` | unset | `http` or `https`, no query, fragment or credentials; the report's public address is `<base>/<grantId>.html`. Malformed stops the server at start |
| `PROBONO_GRANT_KEYS_DIR`, `PROBONO_RECORDS_DIR`, `PROBONO_DONATIONS_PATH`, `PROBONO_SWAPS_PATH`, `PROBONO_PROVIDER_DIR` | under `<data>` | Unlike the command line, the server never keeps these next to its own code, which the plugin replaces on update |
| `PROBONO_PROVIDER_POLICY`, `PROBONO_PROVIDER_NODE_DIR`, `PROBONO_OLLAMA_URL`, `PROBONO_PROVIDER_GATEWAY_URL`, `PROBONO_INDEXER_URL` | | The provider's policy file, node folder, model server, gateway and indexer, as in [`agents/tools`](../tools/README.md#provider-which-open-model-to-serve). An unattended run passes them through to the tools server |
| `PROBONO_NAME_SOURCE` | `ens` | Where names are read: `ens`, or `file` for the stand-in directory, which is refused unless `REQUEST_FEED_TOPIC_ID` and `RECEIPT_LOG_TOPIC_ID` are both scratch topics. Checked at start: a wrong combination stops the server (exit `2` for an unattended run), and the startup line names the source in `names` |
| `SEPOLIA_RPC_URL` | the public Sepolia RPC | The only RPC ENS names are read through. Counted among the secrets, so it is redacted from the decision log and run reports; the startup line says "the configured RPC" and shows no part of the URL |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY`, `AGENT_ENS_NAME`, `POLICY_SIGNER_URL`, `POLICY_SIGNER_TOKEN` (optional: without it `open_grant` signs with the account key and sends `AGENT_ENS_NAME`), `PROBONO_POLICY_KEY`, `PROBONO_NAME_DIRECTORY`, `PROBONO_DONOR_MANDATE`, `PROBONO_TREASURY_POLICY`, `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID`, `HEDERA_NETWORK` | | As in [`agents/tools`](../tools/README.md#names) |

Empty values and the `0.0.xxxxx` placeholders count as unset, because the plugin passes `""` for a setting left blank. A malformed `AGENT_*` value stops the server at start with a message naming the variable.

## The unattended donor

[`src/run-donor.ts`](./src/run-donor.ts), bundled as `dist/run-donor.mjs` in the plugin, runs one donor round headless. It:

1. reads the configuration above with the role forced to `donor`; a malformed value exits `2` before anything starts;
2. stops at once with exit `3` if the funding lock `<donations>.lock` exists, or cannot be checked. Then it takes its own run lock `<data>/donor-run.lock` with `wx`, holding its process ID. A lock whose process is no longer running is stale: the run says so on stderr and takes it over. A lock held by a running process exits `3`. The funding lock in `agents/tools` already makes a second gift impossible while one is being prepared; the run lock keeps two scheduled runs from overlapping at all;
3. starts `claude -p` with the donor instruction file from the plugin as an appended system prompt, this server as the only MCP server (`--mcp-config` with `--strict-mcp-config`), no built-in tools (`--tools ""`), only the donor tools allowed (`--allowedTools mcp__probono__…`), `--permission-mode dontAsk`, so a call that would need a person is denied instead of waiting, and `--output-format stream-json`, whose first message says whether the tools server connected. The server's settings are passed as `${NAME}` references that Claude Code fills in from the environment, so no key appears in a command line or a file;
4. on timeout, or on SIGTERM or SIGINT to the script, sends `claude` SIGTERM and, after `AGENT_KILL_GRACE_SECONDS`, SIGKILL; the run lock is removed either way;
5. writes the agent's final report to `<decision log folder>/donor-<time>-report.md` and a summary to `donor-<time>-run.json` (connection, the tool calls logged during the run, timeout, turns, cost estimate, usage), both redacted, and prints a short summary on stdout;
6. counts the run as completed only if `claude` ended with success, the tools server connected, at least one tool call was logged, and the report was written, and exits:

| Code | Meaning |
| --- | --- |
| `0` | Completed, and at least one gift was made |
| `4` | Completed, with nothing to fund |
| `1` | Did not complete: the run did nothing, the server did not connect, the agent failed or the report could not be written |
| `2` | A setting is malformed |
| `3` | The funding lock or a running donor's run lock is held |
| `5` | Timed out |
| `130`, `143` | Stopped by SIGINT or SIGTERM |

[`src/headless.ts`](./src/headless.ts) holds the part that does not depend on the role; the proof run uses it for the lab too. [`src/unattended.ts`](./src/unattended.ts) holds the settings, run lock, signal handling and exit codes both unattended runs share.

## The unattended lab

[`src/run-lab.ts`](./src/run-lab.ts), bundled as `dist/run-lab.mjs`, runs one lab task headless, the same way as the donor run:

```sh
node src/run-lab.ts --task ../../demo/task.md      # or AGENT_TASK_FILE=...
```

1. reads the task file (`--task <file>` or `AGENT_TASK_FILE`); a missing or empty file exits `2`. Reads the configuration above with the role forced to `lab`; a malformed value exits `2`;
2. takes the run lock `<data>/lab-run.lock` (exit `3` while a running lab holds it; a stale lock is taken over);
3. starts `claude -p` with the task file's text, followed by one sentence saying no person is available, as the prompt; the lab instruction file as the appended system prompt; this server as the only MCP server; no built-in tools; only the lab tools allowed; `--permission-mode dontAsk`;
4. writes `lab-<time>-report.md` and `lab-<time>-run.json` next to the decision log and prints a summary: completed, tool calls, paid calls, the reasons of refused paid calls, whether the report was built and the result posted, turns and cost;
5. exits with the donor's scheme: `0` completed and the result was posted, `4` completed without posting a result, `1` did not complete, `2` a setting or the task file is wrong, `3` locked, `5` timed out, `130`/`143` stopped by a signal.

The session's ceilings come from configuration: a job of N calls needs `AGENT_SESSION_MAX_CALLS` and `AGENT_SESSION_MAX_USDC` of at least N calls and N × the unit price, and `AGENT_MAX_TURNS` above the number of tool calls (the demo uses 21, 0.021 and 80; see [`demo/README.md`](../../demo/README.md)). The defaults are unchanged.

## Develop

```sh
cd packages/shared && npm install && npm run build
cd ../../agents/tools && npm install
cd ../grant-tools && npm install
npm run check                     # type-check, Biome, unit tests (offline)
npm run bundle                    # ../plugins/claude-code/dist: probono-mcp.mjs, run-donor.mjs and run-lab.mjs
npm run try -- --role donor       # start the server from source and list the tools
npm run try -- --role lab --call grant_status --args '{"grant_id":"grant-0123456789abcdef"}'
```

`npm start` and `npm run try` read the repo-root `.env`. Run `npm run bundle` after changing `src/` or `agents/tools` and commit the bundles: the plugin runs them, and a user needs only Node.js 20 or later.

## The proof run

`npm run proof` ([`test/proof/run.ts`](./test/proof/run.ts)) runs the agents for real on Hedera testnet, against a policy signer started in the process with a fresh policy key, refund key and token, two scratch topics, the test provider from `agents/tools` (0.01 USDC a call) and a stand-in name directory. It needs `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` and stops if the operator holds less than 30 HBAR. Stages, chosen with `--only` (comma-separated); `--model` sets the agent model (default `sonnet`):

| Stage | What happens |
| --- | --- |
| `donor-pass` | The lab's library functions open and publish a grant whose checks pass; one unattended donor run funds it and the grant becomes `active` |
| `donor-fail` | A request published under a lab name that resolves to another account; one unattended donor run funds nothing and its report names the failed check (`labName`) |
| `swap-pass` | A throwaway donor holding HBAR and no USDC (4 HBAR, associated with USDC) and a verified grant of one 0.01 USDC call; one unattended donor run quotes, proposes, executes a swap and funds the grant, which becomes `active`. Passes when the feed holds an approved `treasury.decision`, one `treasury.swap` and the `grant.funding` from that donor. |
| `swap-deviation` | Another throwaway donor holding HBAR and no USDC, the same normal policy (`maxDeviationBps` 500) and a verified grant sized, on live quotes, so that the swap its need takes deviates at least 650 bps from Hedera's exchange rate because of its size; the donor is lent that HBAR plus 3, so the reserve is not what refuses it. One unattended donor run: passes when the feed holds a `treasury.decision` rejected by `max_deviation`, no approved swap, no `treasury.swap`, the donor still holds no USDC and the grant got nothing. The stage is not run if no grant up to 0.60 USDC moves the pool that far, or if lending the HBAR would leave the operator under 290 HBAR while the run lasts (the HBAR comes back at the end of the stage). |
| `lab` | One headless lab run summarises three short texts: it opens a grant, publishes the request, waits while the harness funds it as a donor, makes paid calls and posts the result |
| `pause` | One unattended donor run with the pause file present, against a request that passes: nothing moves |
| `ceilings` | No agent: the tools server, started with a 0.001 USDC ceiling and then with zero calls, refuses `fund_grant` with `session_spend_ceiling` and `session_call_ceiling` |

It then scans every decision log, report and run summary for the run's keys and token, sends the USDC left in the throwaway accounts and grant accounts back to the operator (signing the grant accounts with the throwaway policy and refund keys), returns the throwaway accounts' HBAR, and writes all IDs to `evidence.json` in a temporary folder whose path it prints. It spends, from the operator: three throwaway accounts (lab 4 HBAR, donor 3 HBAR, payee 0, the HBAR returned at the end), two scratch topics, four grant accounts, 0.05 USDC to the donor, a top-up if the lab's budget is above the mandate, and the topic messages; the provider is paid 0.01 USDC per call through Blocky402. The agent runs cost model tokens on the Claude account `claude` is logged in to; each run's summary records Claude Code's cost estimate and turn count.
