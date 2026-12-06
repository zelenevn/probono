# Agents

**Owner:** Nikolay
**Stack:** TypeScript (the Hedera x402 client ships as `@x402/hedera`)

We write tools, not an agent loop. Lab, donor and provider agents are Claude Code or Codex with our plugin installed.

| Folder | Purpose |
| --- | --- |
| [`tools/`](./tools) | `@probono/tools`: the functions behind every tool (quote, pay, open and fund grants, swap, choose and serve an open model) and the `probono` command line |
| [`grant-tools/`](./grant-tools) | One MCP server with all market tools, each a thin wrapper over `tools/` |
| [`plugins/claude-code/`](./plugins/claude-code) | Thin Claude Code plugin wrapper |
| [`plugins/codex/`](./plugins/codex) | Thin Codex plugin wrapper |

## Tools

- **Lab:** `quote_provider`, `open_grant`, `publish_request`, `paid_call`, `post_result`, and for a fixed job `job_items`, `synthesis_prompt`, `build_report`
- **Donor:** `list_requests`, `verify_request`, `quote_swap`, `propose_swap`, `execute_swap`, `fund_grant`
- **Provider:** `market_snapshot`, `node_capacity`, `propose_serving`, `serving_status`, `apply_serving`, `provider_earnings`: which open model the provider's node serves and at which prices, decided by a fixed function from the owner's policy file ([`deploy/provider-node`](../deploy/provider-node))

Checks, the payment sequence and spending limits run inside the tools. The model chooses; it cannot skip a check or pass a limit.

## Spending controls

Three limits are hard: they hold whatever the agent's process does, because the ledger or a second party enforces them.

1. **The account's balance.** The ledger never lets an account spend what it does not hold.
2. **The policy signer's co-signature.** A grant account's key is `policy AND (lab OR refund)`, so no payment leaves a grant without the signer's signature, and the signer checks the plan, the unit price, the budget, the per-call cap, its rate limit and the provider's status before it signs.
3. **A swap's minimum output.** The minimum goes into the router call; the router reverts if the pool pays less.

Everything else is a rule in code that the agent's operator runs: in the tool functions (`agents/tools`) or in the agent tools server's process (`agents/grant-tools`). They are tested and they stop an honest process, but someone who controls that process or holds the agent's key can step around them. Read them as guard rails, not guarantees.

The owner's key is the stop that does not depend on the agent. An agent account made with `probono owner-create-agent` has the key "1 of 2: the agent's key or the owner's key", so the owner can empty it (`owner-withdraw`) or take the agent's key off it (`owner-revoke`) with the owner's key alone, and the ledger accepts it whatever the agent's process does. The commands are in [`tools/README.md`](./tools/README.md#owner-commands). They are command line only: no agent role has them as tools, and the tools server never reads `OWNER_ACCOUNT_KEY` (`agents/tools/src/cli-owner.test.ts` fails if either changes).

The pause file is not that stop. It stops an honest process at once: the tools server checks it on every call. It does nothing against a process that ignores it or against a leaked agent key. The owner's key stops the account whatever the process does.

| Limit | Where its value is set | What enforces it | Test that shows a refused action |
| --- | --- | --- | --- |
| Account balance | What the account holds: the HBAR `owner-create-agent --hbar` puts in, plus what is sent to it | the ledger | `agents/tools/src/fund-grant.test.ts` "fundGrant > a gift stays pending until the Mirror Node answers definitely > is failed when the Mirror Node shows another result"; `agents/tools/src/paid-call.test.ts` "paidCall retries > ends with payment_failed when the payment reached consensus but failed". Both feed in the ledger's `INSUFFICIENT_TOKEN_BALANCE`; no test spends past a balance on testnet. |
| The owner's key | `OWNER_ACCOUNT_ID`, `OWNER_ACCOUNT_KEY` when the agent account is created: its key is 1 of 2 (agent, owner) | the ledger | `agents/tools/test/network/owner.test.ts` "an agent account the owner controls > takes the agent's key off: the agent's signature is then refused and the owner's accepted" (testnet); `agents/tools/src/owner.test.ts` "revokeAgentKey > sets the account's key to the owner's key alone, signed by the owner alone" |
| Grant's plan | The `plan` of the lab's `grant.request`, held by the signer | the policy signer | `backend/policy-signer/src/decide-payment.test.ts` "decidePayment > refuses $name with $reason", row "a provider the plan does not name" |
| Grant's unit price | `plan[].unitPrice` of the `grant.request` | the policy signer | same test, row "an amount one unit above the unit price" |
| Grant's budget | `budget` of the `grant.request` (equal to the plan's calls × unit prices) | the policy signer | same test, row "an amount that, with what is spent and reserved, exceeds the budget"; `backend/policy-signer/src/payments.test.ts` "paymentDesk > approves exactly two of five simultaneous requests against room for two" |
| Per-call cap | `PER_CALL_CAP_USDC` in the signer's settings (no cap when unset) | the policy signer | `backend/policy-signer/src/app.test.ts` "payments through the wired signer > refuses an amount above PER_CALL_CAP_USDC with its own reason" |
| Signer's rate limit | `MAX_DECISIONS_PER_GRANT` (120) per `DECISION_WINDOW_SECONDS` (60) in `backend/policy-signer/src/payments.ts` | the policy signer | `backend/policy-signer/src/payments.test.ts` "paymentDesk > the rate limit > answers 429 to the 121st decision for a grant within a minute" |
| Provider's status | The provider's ENS status record (or the names file that stands in for it) | the policy signer when it signs; tool code before a request is posted or a call is made | `backend/policy-signer/src/decide-payment.test.ts` "decidePayment > refuses $name with $reason", row "a delisted provider"; `agents/tools/src/post-request.test.ts` "postRequest > refuses a provider whose status is %s, and quotes nothing"; `agents/tools/src/cli-grants.test.ts` "probono grant-call > refuses a provider whose status is %s before asking the signer" |
| Mandate: amount per grant | `maxPerGrantUsdc` in the file at `PROBONO_DONOR_MANDATE` | tool code | `agents/tools/src/fund-grant.test.ts` "fundGrant > refuses to exceed each mandate limit > maxPerGrant" |
| Mandate: share of one grant | `maxSharePercent`, same file | tool code | same describe, "maxSharePercent" |
| Mandate: total | `totalBudgetUsdc`, same file | tool code | same describe, "totalBudget, counting a pending gift to another grant" |
| Funding gap | The signer's gap for the grant and the grant account's balance (`budget − balance`) | tool code | `agents/tools/src/fund-grant.test.ts` "fundGrant > never sends more than the gap > refuses an explicit amount above the gap" |
| Treasury: swap size | `maxSwapHbar` in the file at `PROBONO_TREASURY_POLICY` | tool code | `agents/tools/src/treasury-policy.test.ts` "decideSwap > rejects with %s when only that rule fails", row `max_swap` |
| Treasury: daily total | `maxDailyHbar`, same file | tool code | same test, row `max_daily`; at execution `agents/tools/src/treasury.test.ts` "executeSwap > refuses with %s", the `swap_limit_exceeded` row with 49 HBAR already swapped |
| Treasury: HBAR reserve | `minReserveHbar`, same file | tool code | same test, row `hbar_reserve`; at execution "executeSwap > refuses with %s", the `swap_limit_exceeded` row with a 3 HBAR balance |
| Treasury: price deviation | `maxDeviationBps`, same file | tool code | same test, row `max_deviation` |
| Treasury: slippage | `maxSlippageBps`, same file; it sets the minimum output and the coverage allowance | tool code | `agents/tools/src/treasury-policy.test.ts` "decideSwap > allows an output up to the need plus the slippage allowance, and not one unit more"; `agents/tools/src/treasury.test.ts` "executeSwap > refuses with %s", row `policy_changed` (a decision made under another slippage limit) |
| Treasury: quote age | `maxQuoteAgeSeconds`, same file | tool code | `agents/tools/src/treasury-policy.test.ts` "decideSwap > rejects with %s when only that rule fails", row `quote_age`; `agents/tools/src/treasury.test.ts` "executeSwap > refuses with %s", row `decision_stale` |
| Treasury: verified grants only | `verifiedGrantsOnly`, same file | tool code | `agents/tools/src/treasury-policy.test.ts` "decideSwap > rejects with %s when only that rule fails", row `verified_grants` |
| Swap's minimum output | `minOut` of the approved `treasury.decision`: the quote less `maxSlippageBps` | the ledger (the router reverts below it) | `agents/tools/src/treasury.test.ts` "executeSwap > writes the decision minimum into the signed router call, so the router refuses any output below it". It checks the signed call and feeds in a revert; no test makes the router revert on testnet. |
| Provider: the decision | `PROBONO_PROVIDER_POLICY`: costs, price bounds, undercut, margin, lookback, tiers, switch threshold, allowed models | tool code (`decideServing` is pure; the same readings give the same decision ID) | `agents/tools/src/serving-decision.test.ts` "idle > when %s", "switching > keeps the current model when the best is not better by the switch threshold", "the unit price > %s" |
| Provider: model size and answer time | `maxModelGb`, `maxAnswerSeconds` (below the gateway's 75 s) in the same file | tool code | `agents/tools/src/serving-decision.test.ts` "feasibility > rules out a model too large for the machine", "rules out a model too slow for the reference tier" |
| Provider: which decision may be applied | the newest saved decision, verdict `serve`, younger than `maxDecisionAgeSeconds`, under the same policy hash | tool code | `agents/tools/src/provider-apply.test.ts` "applyServing > refuses %s and touches nothing", "refuses a keep decision", "refuses a decision made under another policy" |
| Provider: real speed before changing the node | the model is benchmarked and the decision re-run before any file is written | tool code | `agents/tools/src/provider-apply.test.ts` "applyServing > stops with decision_changed when the real speed overturns the choice" |
| Provider: the node as it was | the previous price file and `gateway.env`, kept beside the new ones | tool code | `agents/tools/src/provider-apply.test.ts` "applyServing > puts the previous prices back when the check after the restart fails", "on a first application that fails, removes the new prices and stops the gateway" |
| Provider: price and payee on the node | the decided reference-tier price and `AGENT_ACCOUNT_ID`, checked against the restarted gateway's 402 | tool code before the change is kept; afterwards the gateway, which charges what its price file says, to `PROVIDER_GATEWAY_PAY_TO` in the node's `.env` | same file, "puts the previous prices back when the check after the restart fails" (a 402 to another payee) |
| Provider: `apply_serving` while paused, and its count | `AGENT_PAUSE_FILE`, `AGENT_SESSION_MAX_CALLS` | the tools server's process | `agents/grant-tools/src/provider-tools.test.ts` "apply_serving > is refused while the agent is paused, and nothing is applied", "is refused when the session has no calls left" |
| Session ceiling: USDC | `AGENT_SESSION_MAX_USDC` (default 0.10) | the tools server's process | `agents/grant-tools/src/controls.test.ts` "the session ceilings > refuses a call whose maximum is above what the session has left, before paying" |
| Session ceiling: HBAR | `AGENT_SESSION_MAX_HBAR` (default 10) | the tools server's process | `agents/grant-tools/src/swap-tools.test.ts` "the HBAR session ceiling > refuses a swap larger than what the session has left, before signing" |
| Session ceiling: calls | `AGENT_SESSION_MAX_CALLS` (default 10) | the tools server's process | `agents/grant-tools/src/controls.test.ts` "the session ceilings > refuses money-moving calls past the call ceiling" |
| Pause file | `AGENT_PAUSE_FILE` (default `<data>/PAUSED`) | the tools server's process | `agents/grant-tools/src/controls.test.ts` "the pause file > refuses %s while it exists, and moves nothing"; `agents/grant-tools/src/runtime.test.ts` "the pause file > counts as paused when its folder cannot be read" |
| Decision log fails closed | `AGENT_DECISION_LOG` (default `<data>/decisions.jsonl`) | the tools server's process | `agents/grant-tools/src/controls.test.ts` "the decision log > refuses a money-moving call with decision_log_failed when the line before cannot be written" |

Two rows are not testnet proofs: their cited tests feed in the ledger's answer instead of getting it from the ledger. **Account balance**: the tests hand the code an `INSUFFICIENT_TOKEN_BALANCE` result; no test spends past a balance on testnet. **Swap's minimum output**: the test checks that the minimum is in the signed router call and hands the code a revert; no test makes the router revert on testnet, because a swap is out of scope for these tests.

The provider's figures are of two kinds. Revenue and HBAR fees are ledger facts: `provider_earnings` reads them from the Mirror Node. `costPerHourUsdc` and `feePerCallUsdc` are the owner's own figures: no tool can check them, and a decision is only as good as they are. The demand the function counts is a rule of thumb (paid calls, planned calls and hints at a fraction, shared equally among providers), not a market model, and a speed is estimated until the model is pulled and measured. The function decides; it does not keep a node from losing money, and it does not stop one: `idle` is reported and stopping is the owner's choice. A new model reaches the market only when the registry's admin updates the provider's ENS `models` record.
