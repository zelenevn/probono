# Spike: lab agent MCP server

Question: can a weak model in an ordinary agent client choose a model, see its price and pay a provider gateway for a stronger model's answer, through tools alone? Yes: Claude Code on Haiku, with only this server's tools, listed the models, picked the cheapest price, paid 0.01 HBAR and reported the answer, the cost and the transaction.

Proof of concept. Testnet only, one provider gateway, one lab account. The gateway names the asset in its 402, HBAR or USDC (`0.0.429274`), and the server pays in that asset.

The server signs every payment with the lab's key, so it runs on the lab's machine: the Claude Code plugin in [`plugin/`](./plugin) starts it over stdio and asks the user for the account and the key when the plugin is installed. The key never leaves that machine. The model calls `ask`; quoting, the checks, signing and paying happen inside the server, so the model never handles transaction bytes or the key.

## Tools

| Tool | Paid | What it does |
| --- | --- | --- |
| `list_models` | no | `GET /v1/models` on the gateway, then one unpaid request per model at 256, 1024 and 4096 tokens to read the price from the 402 |
| `ask` | yes | `model`, `prompt`, `max_tokens` (default 1024): reads the price, checks the limits, signs the transfer, sends the paid request, returns the answer, the price and the HashScan link |
| `budget` | no | Per asset: spent since start, budget left, per-question limit, and the lab account's balance from the Mirror Node |

The server also sends instructions to the client at connect time: what each tool costs and that the stronger model sees only the prompt.

Limits are set by the user in the plugin settings, never by the model: the most one question may cost and the budget since the server started (one Claude Code session), held in memory. HBAR and USDC have separate limits; the asset is the gateway's choice, not the model's. An answer cut by `max_tokens`, an empty answer and an answer over 12,000 characters are marked as such. A failure says whether money may have moved (the gateway withheld the answer after a settle, or the paid request got no answer) and asks the model not to repeat the question without telling the user.

## Run

```sh
npm install --registry=https://registry.npmjs.org/
cp .env.example .env     # fill in the lab account
npm run bundle           # plugin/dist/probono-mcp.mjs: the server and its dependencies in one file
npm run try -- --stdio plugin/dist/probono-mcp.mjs --free   # start it the way the plugin does; list_models and budget
npm run try -- --stdio plugin/dist/probono-mcp.mjs          # plus one paid ask
```

Run `npm run bundle` after changing `src/` and commit the bundle: the plugin runs that file, and a lab needs only Node.js 20 or later.

`npm start` serves the same tools over Streamable HTTP on `127.0.0.1:8090/mcp` with a bearer token, for local tests (`npm run try` without `--stdio`).

| Variable | Default | Notes |
| --- | --- | --- |
| `AGENT_ACCOUNT_ID`, `AGENT_ACCOUNT_KEY` | required | The lab's account, the payer. DER or raw hex; for raw hex the key type is read from the Mirror Node. Never printed. |
| `PROVIDER_GATEWAY_URL` | `https://api.fluffyliberta.com` | The provider gateway to buy from. Empty counts as unset, for every variable here: the plugin passes `""` for a blank setting |
| `AGENT_MAX_PER_CALL_HBAR` or `AGENT_MAX_PER_CALL_TINYBARS` | 0.2 HBAR | Most one question may cost |
| `AGENT_BUDGET_HBAR` or `AGENT_BUDGET_TINYBARS` | 2 HBAR | Most this process may spend; resets on restart |
| `AGENT_MAX_PER_CALL_USDC` | 0.1 USDC | Most one question may cost when the gateway charges USDC |
| `AGENT_BUDGET_USDC` | 1 USDC | Most this process may spend in USDC; resets on restart |
| `AGENT_MCP_TOKEN` | required over HTTP | Clients send `Authorization: Bearer <token>`; not used over stdio |
| `AGENT_MCP_HOST`, `AGENT_MCP_PORT` | `127.0.0.1`, `8090` | HTTP only; the endpoint is `/mcp` |

## Claude Code plugin

[`plugin/`](./plugin) runs `dist/probono-mcp.mjs --stdio` with `node` and passes it the plugin settings (`userConfig` in `plugin.json`): the lab account, its private key (`sensitive`, kept in the system keychain), the gateway and the limits. The repository is a plugin marketplace ([`.claude-plugin/marketplace.json`](../../.claude-plugin/marketplace.json)):

```
/plugin install probono --marketplace zelenevn/probono
```

Claude Code asks for the settings when the plugin is installed or enabled; `/plugin configure probono@probono` changes them. Installation and OpenCode setup: [`plugin/README.md`](./plugin/README.md).

## Findings

- Claude Code on Haiku used the tools as intended: `list_models` and `budget` first, then one `ask` at the smallest tier, then reported the answer, the price and the link. When the 256-token answer was cut, it said so and did not pay again on its own.
- A weak model picks `max_tokens` too small. The cut marker comes from the gateway's `finish_reason: length`.
- With `max_tokens` 40, Haiku returned no text and the call was still paid: the gateway charges for any 2xx.
- With tools described as "hand tasks to stronger models", Haiku answered "where can I buy inference?" with a web search even though the tools were connected. Describing `list_models` as where to buy inference, naming the gateway host and asking in the server instructions to use these tools rather than a web search made it call `list_models` first, also for "api.fluffyliberta.com, show the prices".
- The gateway gives a price only through a 402 for a given body, so `list_models` makes one unpaid request per model and price point. A price list on the gateway would save those calls.

## Not built

- Several gateways or labs, ENS lookup, a choice of asset when a gateway offers more than one (the first known one is taken), the grant account with two signatures, spending kept across restarts.
- `@probono/tools` (T08) is the real client; this spike does not use it because T08 pays only in USDC and sends the canonical request body. See [`docs/decisions/0001-x402-payer.md`](../../docs/decisions/0001-x402-payer.md) for the wire format.
