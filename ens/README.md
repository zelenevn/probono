# ENS namespace

**Owner:** Frontend engineer (ivanEremeev00)
**Network:** Ethereum Sepolia, ENSv2
**Status:** live. Names resolve, test providers are admitted, and the platform reads them. The registrar script (T14) is not written yet.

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

Any component, with only a Sepolia RPC URL:

```ts
import { createPublicClient, http } from 'viem'
import { sepolia } from 'viem/chains'

const client = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) })
const blockNumber = await client.getBlockNumber()
const name = 'open-models.providers.probono.eth'
const account = await client.getEnsText({ name, key: 'hedera.account', blockNumber })
const status = await client.getEnsText({ name, key: 'status', blockNumber })
// Pay only if status === 'active'. Log the name, account and blockNumber with the payment.
```

From the command line: `cd spikes/ens && npm install && npm run read -- open-models.providers.probono.eth hedera.account status`.

Public RPC note: `https://ethereum-sepolia-rpc.publicnode.com` works for `eth_call` at recent blocks. viem's default Sepolia RPC can hang. For production use an Alchemy key.

## Write records (admit, update or delist an agent)

Only the operator can write. Until T14's script exists, follow [decision 0002, "Write procedure"](../docs/decisions/0002-ens-v2-records.md#write-procedure-for-t14). In short:

1. Look up the resolver with `getEnsResolver({ name: 'providers.probono.eth' })`.
2. Encode each full name as DNS wire format (`packetToBytes` from `viem/ens`). The deployed resolver's setters take the encoded name, as in `setText(bytes name, string key, string value)`, not a node hash.
3. Put every `setText` in one `multicall(bytes[])`. When admitting or removing a label, include an update of `agent-index` on the namespace name.
4. Simulate from the operator address, then send with about twice the estimated gas.
5. Read the records back at the new block.

The 2026-12-04 writes were signed from the operator's Zerion wallet in a browser console. The transaction examples are in decision 0002.

## Operator key

The operator key controls the whole allowlist: whoever holds it can make any account a payee. Handle it like a production secret, even on testnet.

- **Storage:** put it only in your local, untracked `.env` as `ENS_ADMIN_PRIVATE_KEY=0x…`. The root `.gitignore` already covers `.env`.
- **Never** commit it, paste it into chat, issues, PRs or agent prompts, or put it in any `VITE_*` variable or a Cloudflare Worker.
- **Sharing:** share it through a password manager or another end-to-end encrypted channel, with the people who run the registrar only.
- **If it leaks:** register a new operator, re-point the parent's resolver roles, and rewrite the records.

## Still to do

| Task | What is missing |
| --- | --- |
| T14 | Registrar script: admit, update and delist agents, and keep `agent-index` in sync. Shared `resolveAgent(name)` in `packages/shared` for the signer, tools and platform. Register the demo lab, donor and two providers |
| T06 → T14 | Write `agent-endpoint[…]` once the provider node is public |
| T24 | Auditor key allowed to set `status` only. The deployed resolver lacks the `authorizeTextRoles`/`authorizeNameRoles` functions the architecture assumed. Check its role functions first, or fall back to the operator setting `status` on the auditor's request |
| Platform | The directory reads `agent-index` live ([PR #9](https://github.com/zelenevn/probono/pull/9)). Labs and donors pages still use sample data |
