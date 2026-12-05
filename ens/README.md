# ENS namespace

**Owner:** Frontend engineer (ivanEremeev00)
**Network:** Ethereum Sepolia, ENSv2
**Status:** live. Names resolve, test providers are admitted, and the platform reads them. The registrar script and the shared reader (T14) live in [`packages/shared`](../packages/shared/README.md#ens).

ENS names identify every party, and the `providers` namespace is the payee allowlist: the policy signer pays only accounts found under `providers.probono.eth` with `status=active`. The background and evidence are in [decision 0002](../docs/decisions/0002-ens-v2-records.md).

## What is live

| Thing | Value |
| --- | --- |
| Parent name | `probono.eth` (ENSv2, expires 2027-12-04) |
| Operator address | `0xA166AB3eA874981B6758D110F7640aDa73974824`. It owns the parent and holds every write role on the resolver |
| Operator resolver | `0xDc976B182674c836472a8b5cf9E7381115CC0dA6` (`PermissionedResolver`). For reference only; code finds it through the Universal Resolver and never stores it |
| Universal Resolver | the one in viem's `sepolia` chain (`0xeEeE…EeEe`). Nothing to configure |
| Namespaces | `labs.probono.eth`, `donors.probono.eth`, `providers.probono.eth` |

Admitted agents today:

| Name | `hedera.account` | `status` | Other records |
| --- | --- | --- | --- |
| `open-models.providers.probono.eth` | `0.0.11718303` (the T02 spike payee) | `active` | `models=llama-3.3-70b`, `agent-context` |
| `retired-node.providers.probono.eth` | `0.0.11718303` | `delisted` | `agent-context`. Kept to demo a removed payee; never pay it |
| `test.providers.probono.eth` | `0.0.4901002` | `active` | `agent-context`. The T03 spike record |

`providers.probono.eth` carries `agent-index = open-models,retired-node,test`. No lab or donor is admitted yet, and no provider has `agent-endpoint` yet, because the T06 provider node is not public.

## How it works

- **An agent is a set of text records, not a token.** `<label>.providers.probono.eth` has no registry entry. The Universal Resolver falls back to the parent's resolver, which stores records for any full name under it. Writing the records admits an agent.
- **Removing an agent** means setting `status=delisted`. Keep the label in `agent-index` so the directory still shows it.
- **Finding all agents of a kind:** read `agent-index` on `providers.probono.eth` (later also on `labs` and `donors`), split it on commas, then resolve each `<label>.providers.probono.eth`. Resolver events carry no readable name, so they cannot be used for this.
- **Sub-registries:** `labs` and `providers` also have sub-registries (`0x9abd…7A7A`, `0x875D…07fd`), created on 2026-12-03 before the architecture was settled. They are unused and harmless; do not build on them.

## Records

| Record | On | Holds | Read by |
| --- | --- | --- | --- |
| `hedera.account` | every agent | Hedera account ID, e.g. `0.0.11718303` | signer (payee check), donor agent (lab check), indexer |
| `status` | providers | `active` or `delisted` | signer refuses `delisted`; platform; lab agent |
| `agent-endpoint[<protocol>]` (ENSIP-26) | providers | inference endpoint URL; not set yet | lab agent, outside agents |
| `models` | providers | model name or manifest link | lab agent, auditor, platform |
| `agent-context` (ENSIP-26) | every agent | what the agent is and does | platform, other agents |
| `agent-index` | `providers`, later `labs`, `donors` | comma-separated labels of admitted agents | platform directory, anyone listing agents |

## Read records

Use `@probono/shared/ens` (viem 2.58.8 underneath). It reads through the Universal Resolver, at one fixed block, and falls back to the chain head when the public RPC has pruned that block:

```ts
import { createEnsReader } from '@probono/shared/ens'

const reader = createEnsReader({ rpcUrl: process.env.SEPOLIA_RPC_URL }) // falls back to publicnode
const agent = await reader.resolveAgent('open-models.providers.probono.eth')
// { name, account: '0.0.11718303', status: 'active', endpoints: {}, endpoint: null,
//   models: 'llama-3.3-70b', context: '…', block: 12270469n, readAt: 'block' }
// Pay only if agent.status === 'active'. Log the name, account and block with the payment.

const names = await reader.listAgents('providers') // full names from agent-index
const directory = await reader.resolveNamespace('providers') // every agent, one block
```

| Function | Returns |
| --- | --- |
| `createEnsReader({ rpcUrl?, client? })` | A reader. `client` is anything with viem's `getBlockNumber` and `getEnsText` (handy for tests) |
| `reader.blockNumber()` | Current Sepolia block |
| `reader.resolveAgent(name, { blockNumber? })` | `{ name, account, status, endpoints, endpoint, models, context, block, readAt }` |
| `reader.listAgents(namespace, { blockNumber? })` | Full names in the namespace's `agent-index`, trimmed and deduplicated |
| `reader.resolveNamespace(namespace, { blockNumber? })` | `{ namespace, block, readAt, agents }`, all read at one block |
| `reader.readRecords(name, keys, { blockNumber? })` | Raw text values (`null` when unset) |
| `providerResolver(reader, { namespace?, mapError? })` | `resolve(name) → { account, status, block } \| null`, the policy signer's `ResolveProvider` shape |

Rules: a name must be a namespace name (`providers.probono.eth`) or `<label>.<namespace>.probono.eth` with a configured namespace (`labs`, `donors`, `providers`), otherwise `EnsNameError`. `hedera.account` that is not `<shard>.<realm>.<num>` reads as `null`; `status` other than exactly `active` or `delisted` reads as `unknown`; an unset record is `null`. `endpoint` is the first of `agent-endpoint[openai]`, `agent-endpoint[http]` that is set. RPC, transport and contract failures throw `EnsReadError`, so a failed read never looks like a missing agent. The namespaces, index key and endpoint protocols come from `config.ens` in `packages/shared/config/probono.json`.

From the command line (no key needed):

```sh
cd packages/shared && npm install
npm run ens -- list providers
npm run ens -- show open-models.providers.probono.eth
```

Public RPC note: `https://ethereum-sepolia-rpc.publicnode.com` works for `eth_call` at recent blocks (about the last 128), not as an archive. viem's default Sepolia RPC can hang. For production set `SEPOLIA_RPC_URL` to an Alchemy URL.

## Write records (admit, update, delist or remove an agent)

Only the operator can write. Use the registrar script in `packages/shared`; it reads `ENS_ADMIN_PRIVATE_KEY` and `SEPOLIA_RPC_URL` from the repo-root `.env`:

```sh
cd packages/shared
npm run ens -- admit providers my-node --account 0.0.123 --endpoint openai=https://node.example/v1 --models llama-3.3-70b --context "What it does"
npm run ens -- update my-node.providers.probono.eth agent-endpoint[http]=https://node.example models=llama-3.3-70b
npm run ens -- delist my-node.providers.probono.eth          # status=delisted, stays in agent-index
npm run ens -- remove my-node.providers.probono.eth --yes    # clears its records, drops it from agent-index
```

| Command | Writes |
| --- | --- |
| `admit <namespace> <label> --account 0.0.x [--endpoint <protocol>=<url>]… [--models …] [--context …] [--status active\|delisted]` | The agent's records (status defaults to `active`) and the label appended to `agent-index`, in one multicall |
| `update <name> <key>=<value>…` | Only the given keys. Allowed: `hedera.account`, `status`, `models`, `agent-context`, `agent-endpoint[openai]`, `agent-endpoint[http]`. An empty value clears the record |
| `delist <name>` | `status=delisted` |
| `remove <name> --yes` | Empties every record the agent has and removes the label from `agent-index` |

Every write:

1. Looks up the resolver through the Universal Resolver at that moment (for the agent and its namespace; they must match). Nothing is stored.
2. Re-reads `agent-index` and the agent's records just before building, so a concurrent edit is not clobbered.
3. Builds DNS-encoded `setText(bytes,string,string)` calls in one `multicall(bytes[])` and prints the plan.
4. Simulates from the sender. A non-operator fails with `missing role (0x4b27a133)`.
5. Sends with gas = 2 × estimate, waits for the receipt, reads the records back at the receipt block, prints the diff and the Etherscan link, and fails if the read-back differs from the plan.

Flags for writes:

- `--dry-run`: steps 1 to 4 only, nothing sent.
- `--unsigned`: steps 1 to 4, then prints `{ chainId, from, to, data, gas }` and a browser-console snippet (`eth_sendTransaction` through `window.ethereum`, as in decision 0002), so a person can sign in the operator's wallet without exporting the key.

Without `ENS_ADMIN_PRIVATE_KEY`, a write refuses unless `--dry-run` or `--unsigned` is given; those then simulate from `ENS_ADMIN_ADDRESS`, or the operator address in `config.ens.operator`.

The underlying procedure and its evidence are in [decision 0002, "Write procedure"](../docs/decisions/0002-ens-v2-records.md#write-procedure-for-t14).

## Operator key

The operator key controls the whole allowlist: whoever holds it can make any account a payee. Handle it like a production secret, even on testnet.

- **Storage:** put it only in your local, untracked `.env` as `ENS_ADMIN_PRIVATE_KEY=0x…`. The root `.gitignore` already covers `.env`.
- **Never** commit it, paste it into chat, issues, PRs or agent prompts, or put it in any `VITE_*` variable or a Cloudflare Worker.
- **Sharing:** share it through a password manager or another end-to-end encrypted channel, with the people who run the registrar only.
- **If it leaks:** register a new operator, re-point the parent's resolver roles, and rewrite the records.

## Still to do

| Task | What is missing |
| --- | --- |
| T14 | Done: registrar script and `@probono/shared/ens`. Still to run: register the demo lab, donor and two providers; switch the signer from its file stand-in to `providerResolver` |
| T06 → T14 | Write `agent-endpoint[…]` once the provider node is public |
| T24 | Auditor key allowed to set `status` only. The deployed resolver lacks the `authorizeTextRoles`/`authorizeNameRoles` functions the architecture assumed. Check its role functions first, or fall back to the operator setting `status` on the auditor's request |
| Platform | The directory reads `agent-index` live ([PR #9](https://github.com/zelenevn/probono/pull/9)). Labs and donors pages still use sample data |
