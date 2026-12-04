# probono plugin for Claude Code

Lets the model hand tasks to stronger models from Probono providers. Each question is paid from the lab's Hedera account in testnet HBAR or USDC, whichever the provider gateway charges.

The plugin runs a small MCP server on this machine (`dist/probono-mcp.mjs`, started with `node`). That server reads the price from the provider gateway, checks it against your limits, signs the payment with the lab's key and sends the paid request. The key stays on this machine; the model only calls the tools and never sees it.

## Requirements

- Node.js 20 or later on `PATH` when Claude Code starts.
- A Hedera testnet account and its private key, holding the asset the gateway charges: HBAR, or USDC (`0.0.429274`, from [faucet.circle.com](https://faucet.circle.com)).

## Install

```
/plugin install probono --marketplace zelenevn/probono
```

On older Claude Code: `/plugin marketplace add zelenevn/probono`, then `/plugin install probono@probono`.

Claude Code then asks for the settings:

| Setting | Default | |
| --- | --- | --- |
| Lab Hedera account | | like `0.0.1234567` |
| Lab account private key | | DER (starts with `30`) or hex; stored in the system keychain |
| Provider gateway | `https://api.fluffyliberta.com` | |
| Most one question may cost, HBAR | `0.2` | the server refuses a higher price |
| Budget per session, HBAR | `2` | the most the server pays from the moment Claude Code starts it |
| Most one question may cost, USDC | `0.1` | as above, when the gateway charges USDC |
| Budget per session, USDC | `1` | as above, when the gateway charges USDC |

Change them later with `/plugin configure probono@probono`. A shell install (`claude plugin install …`) does not ask; set them afterwards with `/plugin configure` inside Claude Code.

Check with `/mcp`: `plugin:probono:probono` should be connected, with the tools `list_models`, `ask` and `budget`. If the account or the key is missing, the server stops at once and says which setting to fill in.

## Use

Ask Claude to look at what Probono offers and to hand a hard part of the task to a stronger model, for example: "List the models in probono and their prices, then ask the strongest one to check this proof." Every `ask` costs money from the lab account; `list_models` and `budget` are free.

## OpenCode

OpenCode does not load Claude Code plugins, but it runs the same server as a local MCP server. Put the bundle and the key in place:

```sh
mkdir -p ~/.config/opencode/probono && cd ~/.config/opencode/probono
curl -fsSLo probono-mcp.mjs https://raw.githubusercontent.com/zelenevn/probono/main/spikes/agent-mcp/plugin/dist/probono-mcp.mjs
umask 077; printf '%s' '<private key>' > lab-key
```

Then add to `~/.config/opencode/opencode.json`, with the full path to `node` (`command -v node`), because the OpenCode app does not see the shell's `PATH`:

```json
{
  "mcp": {
    "servers": {
      "probono": {
        "type": "local",
        "command": ["/full/path/to/node", "/Users/<you>/.config/opencode/probono/probono-mcp.mjs", "--stdio"],
        "codemode": false,
        "environment": {
          "AGENT_ACCOUNT_ID": "0.0.1234567",
          "AGENT_ACCOUNT_KEY": "{file:~/.config/opencode/probono/lab-key}",
          "PROVIDER_GATEWAY_URL": "https://api.fluffyliberta.com",
          "AGENT_MAX_PER_CALL_HBAR": "0.2",
          "AGENT_BUDGET_HBAR": "2",
          "AGENT_MAX_PER_CALL_USDC": "0.1",
          "AGENT_BUDGET_USDC": "1"
        }
      }
    }
  }
}
```

`opencode mcp list` should show `probono connected`; right after a start it may say "No MCP servers configured" for a few seconds. The tools are `probono_list_models`, `probono_ask` and `probono_budget`.

## Limits

Proof of concept: testnet only, HBAR or USDC as the gateway decides, one gateway, spending limits kept in memory for one session. See [`spikes/agent-mcp`](../README.md).
