# Grant tools MCP server

The MCP server behind the [Claude Code plugin](../plugins/claude-code): it exposes the functions in [`packages/tools`](../../packages/tools) as tools an AI agent can call, for one role at a time. It runs on the user's machine over stdio and holds that role's key there. Moved here from `spikes/agent-mcp`, where it began as a lab-only HBAR spike.

## Roles

`AGENT_ROLE` picks the role, and the server lists and accepts only that role's tools. A call to any other name is refused with `tool_not_in_role`.

| Role | Tools |
| --- | --- |
| `lab` | `quote_provider`, `open_grant`, `publish_request`, `grant_status`, `wait_for_funding`, `paid_call`, `post_result`, `check_receipt` |
| `donor` | `list_requests`, `verify_request`, `fund_grant`, `grant_status`, `donor_standing` |
| `buyer` | `quote_question`, `ask`, `budget` |

Each tool is a thin wrapper around one function in `packages/tools`, reached through [`src/backend.ts`](./src/backend.ts) and the environment-driven operations in `packages/tools/src/operations.ts`, which the `probono` command line uses too. The donor's tools are listed in [`src/donor-tools.ts`](./src/donor-tools.ts); the HBAR-to-USDC swap tools planned for a later task go into that list, as donor tools, with `kind: 'spend'` so the controls below apply to them.

Inputs are plain values: IDs, names, amounts as USDC strings, text. No tool takes a key, a file path or the result of a check. `fund_grant` takes a grant ID and runs the checks itself. `publish_request` and `post_result` take the specification and result as text, store them under the data folder and compute their SHA-256, so the agent never supplies a hash.

## Results

Every call returns JSON, also as MCP `structuredContent`:

```json
{ "ok": true, "tool": "paid_call", "data": { "answer": "...", "paidUsdc": "0.01" },
  "transactions": [{ "what": "payment for this call", "id": "0.0.7162784-1796375000-000000001", "hashscan": "https://hashscan.io/testnet/transaction/0.0.7162784-1796375000-000000001" }] }
{ "ok": false, "tool": "fund_grant", "reason": "mandate_exceeded", "detail": "...", "next": "Your mandate does not allow this gift. ...", "transactions": [] }
```

A refusal or failure is a normal result (`isError` set, nothing thrown) with its reason code, a detail and a sentence saying what to do next. The reason codes are those of `packages/tools` (see its README) plus the server's own:

| Code | Meaning |
| --- | --- |
| `agent_paused` | The pause file exists; a tool that moves money or posts refused |
| `session_spend_ceiling` | The call could move more USDC than the session has left |
| `session_call_ceiling` | The session has made all of its money-moving calls |
| `input_invalid` | An input is missing or malformed, such as an amount that is not a USDC string |
| `tool_not_in_role` | The tool belongs to another role, or does not exist |

Every result that moved money or posted a message lists the transaction IDs with their HashScan links, also on failures that carry one.

## Controls in the server

On top of what the functions already enforce (the grant's plan, prices and budget at the policy signer, the per-call cap, the donor's mandate and the funding gap), the server adds, from configuration:

- **Session ceilings.** `AGENT_SESSION_MAX_USDC` caps the USDC that money-moving tools (`paid_call`, `fund_grant`, `ask`) may spend or give while this server process runs; `AGENT_SESSION_MAX_CALLS` caps how many such calls it lets through. Before a call, the most it can move is held: the `max_usdc` the agent must give for a paid call, the `amount_usdc` of a gift, or, for a gift without an amount, everything the session has left, passed to `fundGrant` as its `limit`. Holds make parallel calls unable to overspend together. After the call the hold is released and the actual amount counted. A failure that carries a transaction ID counts the whole hold as spent unless it says the money certainly did not move (`payment_failed`, `payment_expired`, `funding_failed`). A call refused further down still counts as a call.
- **The pause file** (`AGENT_PAUSE_FILE`, default `<data>/PAUSED`). While it exists, every tool that moves money or posts a message (`open_grant`, `publish_request`, `post_result`, `paid_call`, `fund_grant`, `ask`) refuses with `agent_paused`. Reading tools keep working. It is checked on every call, so it takes effect at once.
- **The decision log** (`AGENT_DECISION_LOG`, default `<data>/decisions.jsonl`). One line per tool call, appended, mode 0600: `time`, `role`, `tool`, `inputs`, `ok`, `reason`, `transactions`. The text fields `prompt`, `spec` and `result` appear only as `{ chars, sha256 }`. A line is written for refused and malformed calls too.

Results and log lines go through one redaction step: the configured `AGENT_ACCOUNT_KEY` and `POLICY_SIGNER_TOKEN`, with or without `0x`, and any DER-encoded ED25519 or secp256k1 private key are replaced by `[redacted]`. The functions already never put keys in errors; this is a second guard.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `AGENT_ROLE` | required | `lab`, `donor` or `buyer` |
| `AGENT_DATA_DIR` | `~/.probono/<role>` | The plugin passes `${CLAUDE_PLUGIN_DATA}` |
| `AGENT_PAUSE_FILE` | `<data>/PAUSED` | |
| `AGENT_DECISION_LOG` | `<data>/decisions.jsonl` | Reports of unattended runs are written next to it |
| `AGENT_SESSION_MAX_USDC` | `0.10` | USDC string, at most 6 decimals |
| `AGENT_SESSION_MAX_CALLS` | `10` | Whole number, 0 allowed |
| `AGENT_WAIT_MAX_SECONDS` | `600` | The cap on one `wait_for_funding` call |
| `PROBONO_GRANT_KEYS_DIR`, `PROBONO_RECORDS_DIR`, `PROBONO_DONATIONS_PATH` | under `<data>` | Unlike the command line, the server never keeps these next to its own code, which the plugin replaces on update |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY`, `AGENT_ENS_NAME`, `POLICY_SIGNER_URL`, `POLICY_SIGNER_TOKEN`, `PROBONO_POLICY_KEY`, `PROBONO_NAME_DIRECTORY`, `PROBONO_DONOR_MANDATE`, `REQUEST_FEED_TOPIC_ID`, `RECEIPT_LOG_TOPIC_ID`, `HEDERA_NETWORK` | | As in [`packages/tools`](../../packages/tools/README.md) |

Empty values and the `0.0.xxxxx` placeholders count as unset, because the plugin passes `""` for a setting left blank. A malformed `AGENT_*` value stops the server at start with a message naming the variable.

## The unattended donor

[`src/run-donor.ts`](./src/run-donor.ts), bundled as `dist/run-donor.mjs` in the plugin, runs one donor round headless. It:

1. reads the configuration above with the role forced to `donor`; a malformed value exits `2`;
2. stops at once with exit `3` if the funding lock `<donations>.lock` exists, then takes its own run lock `<data>/donor-run.lock` with `wx`, also exiting `3` if another run holds it. The funding lock in `packages/tools` already makes a second gift impossible while one is being prepared; the run lock keeps two scheduled runs from overlapping at all;
3. starts `claude -p` with the donor instruction file from the plugin as an appended system prompt, this server as the only MCP server (`--mcp-config` with `--strict-mcp-config`), no built-in tools (`--tools ""`), only the donor tools allowed (`--allowedTools mcp__probono__…`) and `--permission-mode dontAsk`, so a call that would need a person is denied instead of waiting. The server's settings are passed as `${NAME}` references that Claude Code fills in from the environment, so no key appears in a command line or a file;
4. writes the agent's final report to `<decision log folder>/donor-<time>-report.md` and a summary (turns, cost estimate, usage, exit) to `donor-<time>-run.json`, both redacted;
5. exits `0` when the agent run completed, `1` otherwise, and removes the run lock.

[`src/headless.ts`](./src/headless.ts) holds the part that does not depend on the role; the proof run uses it for the lab too.

## Develop

```sh
cd packages/shared && npm install && npm run build
cd ../tools && npm install
cd ../../agents/grant-tools && npm install
npm run check                     # type-check, Biome, unit tests (offline)
npm run bundle                    # ../plugins/claude-code/dist: probono-mcp.mjs and run-donor.mjs
npm run try -- --role donor       # start the server from source and list the tools
npm run try -- --role lab --call grant_status --args '{"grant_id":"grant-0123456789abcdef"}'
```

`npm start` and `npm run try` read the repo-root `.env`. Run `npm run bundle` after changing `src/` or `packages/tools` and commit the bundles: the plugin runs them, and a user needs only Node.js 20 or later.

## The proof run

`npm run proof` ([`test/proof/run.ts`](./test/proof/run.ts)) runs the agents for real on Hedera testnet, against a policy signer started in the process with a fresh policy key, refund key and token, two scratch topics, the test provider from `packages/tools` (0.01 USDC a call) and a stand-in name directory. It needs `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` and stops if the operator holds less than 30 HBAR. Stages, chosen with `--only` (comma-separated); `--model` sets the agent model (default `sonnet`):

| Stage | What happens |
| --- | --- |
| `donor-pass` | The lab's library functions open and publish a grant whose checks pass; one unattended donor run funds it and the grant becomes `active` |
| `donor-fail` | A request published under a lab name that resolves to another account; one unattended donor run funds nothing and its report names the failed check (`labName`) |
| `lab` | One headless lab run summarises three short texts: it opens a grant, publishes the request, waits while the harness funds it as a donor, makes paid calls and posts the result |
| `pause` | One unattended donor run with the pause file present, against a request that passes: nothing moves |
| `ceilings` | No agent: the tools server, started with a 0.001 USDC ceiling and then with zero calls, refuses `fund_grant` with `session_spend_ceiling` and `session_call_ceiling` |

It then scans every decision log, report and run summary for the run's keys and token, sends the USDC left in the throwaway accounts and grant accounts back to the operator (signing the grant accounts with the throwaway policy and refund keys), returns the throwaway accounts' HBAR, and writes all IDs to `evidence.json` in a temporary folder whose path it prints. It spends, from the operator: three throwaway accounts (lab 4 HBAR, donor 3 HBAR, payee 0, the HBAR returned at the end), two scratch topics, four grant accounts, 0.05 USDC to the donor, a top-up if the lab's budget is above the mandate, and the topic messages; the provider is paid 0.01 USDC per call through Blocky402. The agent runs cost model tokens on the Claude account `claude` is logged in to; each run's summary records Claude Code's cost estimate and turn count.
