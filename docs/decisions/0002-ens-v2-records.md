**Question:** can the operator write an agent's ENS records on ENSv2 Sepolia as plain resolver records, with no sub-registry and no subname token, and can anyone read them back through standard resolution with no resolver address in code?
**Answer:** yes. One `multicall` on the operator's resolver wrote three text records for `test.providers.probono.eth`, which has no registry entry, and viem reads them through the Universal Resolver.

Date: 2026-12-04. Task: T03. Spike code: [`spikes/ens/`](../../spikes/ens/README.md). Library: viem 2.58.8.

## What exists on Sepolia

| Thing | Value |
| --- | --- |
| Parent name | `probono.eth`, ENSv2, registered 2026-12-03, expires 2027-12-04 |
| Operator (admin) address | `0xA166AB3eA874981B6758D110F7640aDa73974824`, a hackathon-only testnet wallet |
| Operator resolver | `0xDc976B182674c836472a8b5cf9E7381115CC0dA6`, a `PermissionedResolver` created by the ENS app at registration; the operator holds root roles |
| Universal Resolver | `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` (viem's `sepolia` default, never configured by us) |
| Test record | `test.providers.probono.eth`: `hedera.account=0.0.4901002`, `status=active`, `agent-context` |
| Write transaction | [`0x3a74bf69…9496f`](https://sepolia.etherscan.io/tx/0x3a74bf6989e58d63d73a8e2abf6dfce4efce6174a156f3c271ec7ceec369496f), block 12269315, 97,176 gas |
| Test providers and index | [`0xea1d9aa9…54b1b`](https://sepolia.etherscan.io/tx/0xea1d9aa929b98fde918070483271ceccde64ca8adcaa200106b318aebd754b1b), block 12269507, 2,152,634 gas: `open-models` (`0.0.11718303`, `active`, `models=llama-3.3-70b`), `retired-node` (`0.0.11718303`, `delisted`), and `agent-index=open-models,retired-node,test` on `providers.probono.eth` |

`labs`, `donors` and `providers` were also created as subnames on 2026-12-03, and `labs` and `providers` got their own sub-registries (`0x9abd…7A7A`, `0x875D…07fd`). The architecture does not use sub-registries; they stay on chain unused and do not interfere with resolution.

## How resolution works without a sub-registry

`test.providers.probono.eth` has no registry entry. The Universal Resolver walks the registries as far as they go, then calls the last resolver it found (the operator resolver on `providers.probono.eth`) with ENSIP-10 `resolve(name, data)`. The `PermissionedResolver` stores records per full name, so a record written for any name under the parent resolves. Writing a record is therefore enough to admit an agent.

## Write procedure (for T14)

1. **Find the resolver now in use:** `getEnsResolver({ name: '<parent>' })` through the Universal Resolver. Never store it.
2. **Encode the name as DNS wire format** (`packetToBytes` from `viem/ens`). The deployed `PermissionedResolver` is newer than `ensdomains/contracts-v2` `main`: its setters take the DNS-encoded name, e.g. `setText(bytes name, string key, string value)` (selector `0xc7279f88`), not `setText(bytes32 node, …)`. Calls with a node hash revert with no data.
3. **Batch the setters with `multicall(bytes[])`** so one transaction writes all of an agent's records.
4. **Simulate first** from the operator address. A non-operator address reverts with custom error `0x4b27a133` (missing role).
5. **Send with a gas limit set explicitly:** about twice the estimate. The estimate for the first write was about 0.92 M; actual use was 97 k. Wallets such as Zerion underestimate ENSv2 calls, and some ENSv2 calls ran out of gas on 2026-12-03.
6. **Read back with `getEnsText` at a fixed block**: `npm run read -- <name> <keys…>` in `spikes/ens/`.

Signing was done from the operator's Zerion wallet in a regular browser (devtools console, `eth_sendTransaction`), because the Orca built-in browser had no wallet. T14's registrar script needs the operator key in the root `.env` as `ENS_ADMIN_PRIVATE_KEY` to write without a wallet prompt.

## Findings that affect other tasks

- **Discovery (T14, T16).** The resolver's record event carries the record key and value but no readable name: its indexed fields are a version and a resource hash. The directory cannot list provider names from record events alone. **Decision:** the text record `agent-index` on `providers.probono.eth` (and later on `labs`/`donors`) holds the comma-separated agent labels. The registrar script rewrites it with each admission or removal; readers resolve it through the Universal Resolver, then resolve each `<label>.providers.probono.eth`. A delisted provider stays in the index with `status=delisted` so the directory can show it. `0.0.11718303` is the payee account from the T02 x402 spike; `agent-endpoint` is left unset until the T06 provider node is public.
- **Auditor role (T24).** The deployed resolver has no `authorizeTextRoles(bytes,string,address,bool)` and no `authorizeNameRoles(…)` (selectors absent from the implementation bytecode, unlike `contracts-v2` `main`). Granting the auditor a `status`-only role needs the deployed contract's own role functions; check before T24.
- **Frontend.** The provider directory switches from sub-registry events to `agent-index`.

## Fallback

Not needed. ENSv2 registration and writes work on Sepolia, so the ENSv1 fallback is dropped.
