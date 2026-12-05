# Agents

**Owner:** Nikolay
**Stack:** TypeScript (the Hedera x402 client ships as `@x402/hedera`)

We write tools, not an agent loop. Lab, donor and provider agents are Claude Code or Codex with our plugin installed.

| Folder | Purpose |
| --- | --- |
| [`tools/`](./tools) | `@probono/tools`: the functions behind every tool (quote, pay, open and fund grants, swap) and the `probono` command line |
| [`grant-tools/`](./grant-tools) | One MCP server with all market tools, each a thin wrapper over `tools/` |
| [`plugins/claude-code/`](./plugins/claude-code) | Thin Claude Code plugin wrapper |
| [`plugins/codex/`](./plugins/codex) | Thin Codex plugin wrapper |

## Tools

- **Lab:** `quote_provider`, `open_grant`, `post_request`, `paid_call`, `post_result`, and for a fixed job `job_items`, `synthesis_prompt`, `build_report`
- **Donor:** `list_requests`, `verify_request`, `quote_swap`, `propose_swap`, `execute_swap`, `fund_grant`
- **Provider:** `start_node`, `set_price`, `subcontract_call`, `show_books`

Checks, the payment sequence and spending limits run inside the tools. The model chooses; it cannot skip a check or pass a limit.
