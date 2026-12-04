# probono plugin for Claude Code

Connects Claude Code to the Probono MCP server, which lets the model hand tasks to stronger models from Probono providers. Each question is paid in testnet HBAR from the lab's Hedera account; the server holds that account and enforces the limits.

## Install

```
/plugin install probono --marketplace zelenevn/probono
```

On older Claude Code: `/plugin marketplace add zelenevn/probono`, then `/plugin install probono@probono`.

## Configure

The server needs a token. Ask the Probono team for it and set it before starting Claude Code:

```sh
export PROBONO_MCP_TOKEN=<token>
```

The server is `https://api.fluffyliberta.com/mcp` by default; `PROBONO_MCP_URL` points the plugin at another one, such as a local `http://127.0.0.1:8090/mcp`.

Check the connection with `/mcp`: `plugin:probono:probono` should be connected, with the tools `list_models`, `ask` and `budget`.

## Use

Ask Claude to look at what Probono offers and to hand a hard part of the task to a stronger model, for example: "List the models in probono and their prices, then ask the strongest one to check this proof." Every `ask` costs money from the lab account; `list_models` and `budget` are free.

The server is a proof of concept: testnet only, one lab account, one shared token, spending limits kept in memory. See [`spikes/agent-mcp`](../README.md).
