# Spike: lab agent MCP server

Question: can a weak model in an ordinary agent client choose a model, see its price and pay a provider gateway for a stronger model's answer, through tools alone? Yes: Claude Code on Haiku, with only this server's tools, listed the models, picked the cheapest price, paid 0.01 HBAR and reported the answer, the cost and the transaction.

Proof of concept. Testnet only, HBAR only, one provider gateway, one lab account. The server holds the lab's key and runs in our infrastructure; labs connect over HTTP with a token.

## Tools

| Tool | Paid | What it does |
| --- | --- | --- |
| `list_models` | no | `GET /v1/models` on the gateway, then one unpaid request per model at 256, 1024 and 4096 tokens to read the price from the 402 |
| `ask` | yes | `model`, `prompt`, `max_tokens` (default 1024): reads the price, checks the limits, signs the HBAR transfer, sends the paid request, returns the answer, the price and the HashScan link |
| `budget` | no | Spent since start, budget left, per-question limit, the lab account's balance from the Mirror Node |

The server also sends instructions to the client at connect time: what each tool costs and that the stronger model sees only the prompt.

Limits are set by the operator, never by the model: `AGENT_MAX_PER_CALL_TINYBARS` per question and `AGENT_BUDGET_TINYBARS` in total since start, held in memory. An answer cut by `max_tokens`, an empty answer and an answer over 12,000 characters are marked as such. A failure says whether money may have moved (the gateway withheld the answer after a settle, or the paid request got no answer) and asks the model not to repeat the question without telling the user.

## Run

```sh
npm install --registry=https://registry.npmjs.org/
cp .env.example .env     # fill in the lab account and a token
npm start                # http://127.0.0.1:8090/mcp
npm run try -- --free    # list_models and budget through a real MCP client
npm run try              # plus one paid ask
```

| Variable | Default | Notes |
| --- | --- | --- |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` | required | The lab's account, the payer. DER or raw hex; for raw hex the key type is read from the Mirror Node. Never printed. |
| `AGENT_MCP_TOKEN` | required | Clients send `Authorization: Bearer <token>` |
| `PROVIDER_GATEWAY_URL` | `http://127.0.0.1:8083` | The provider gateway to buy from |
| `AGENT_MCP_HOST`, `AGENT_MCP_PORT` | `127.0.0.1`, `8090` | Endpoint is `/mcp`, Streamable HTTP, stateless |
| `AGENT_MAX_PER_CALL_TINYBARS` | `5000000` (0.05 HBAR) | Most one question may cost |
| `AGENT_BUDGET_TINYBARS` | `50000000` (0.5 HBAR) | Most this process may spend; resets on restart |

## Claude Code plugin

[`plugin/`](./plugin) connects Claude Code to the server. The repository is also a plugin marketplace ([`.claude-plugin/marketplace.json`](../../.claude-plugin/marketplace.json)):

```
/plugin install probono --marketplace zelenevn/probono
```

The plugin reads `PROBONO_MCP_TOKEN` and, optionally, `PROBONO_MCP_URL` (default `https://api.fluffyliberta.com/mcp`). To try a local copy: `claude --plugin-dir spikes/agent-mcp/plugin` with `PROBONO_MCP_URL=http://127.0.0.1:8090/mcp`.

Any other client that speaks MCP over HTTP can use the same URL and header.

## Findings

- Claude Code on Haiku used the tools as intended: `list_models` and `budget` first, then one `ask` at the smallest tier, then reported the answer, the price and the link. When the 256-token answer was cut, it said so and did not pay again on its own.
- A weak model picks `max_tokens` too small. The cut marker comes from the gateway's `finish_reason: length`.
- With `max_tokens` 40, Haiku returned no text and the call was still paid: the gateway charges for any 2xx.
- The gateway gives a price only through a 402 for a given body, so `list_models` makes one unpaid request per model and price point. A price list on the gateway would save those calls.

## Not built

- Several gateways or labs, ENS lookup, USDC, the grant account with two signatures, spending kept across restarts.
- `@probono/tools` (T08) is the real client; this spike does not use it because T08 pays only in USDC and sends the canonical request body. See [`docs/decisions/0001-x402-payer.md`](../../docs/decisions/0001-x402-payer.md) for the wire format.
