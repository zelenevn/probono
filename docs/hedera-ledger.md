# Hedera ledger setup

Probono uses native Hedera features instead of a Solidity escrow: an x402 payment on Hedera is a transfer signed by the paying account, so the spending rules sit in the account's key and in the policy signer. There is no contract code in the repository.

| Piece | What it is | Where it lives |
| --- | --- | --- |
| Grant account | One Hedera account per grant with the nested key `policy AND (lab OR refund)`, and one automatic token association so the first USDC transfer associates USDC | Opened by the policy signer ([`backend/policy-signer`](../backend/policy-signer/README.md), `src/open-grant.ts`, `src/grant-key.ts`). Why the key is nested and not a flat 2-of-3: [decision 0001](./decisions/0001-x402-payer.md) |
| HCS topics | Request feed and receipt log, no admin or submit key | IDs in [`packages/shared/config/probono.json`](../packages/shared/config/probono.json); created by `packages/shared/scripts/create-topics.ts` (see [`packages/shared`](../packages/shared/README.md)) |
| USDC | Testnet USDC `0.0.429274` | [`packages/shared/config/probono.json`](../packages/shared/config/probono.json) |
| HBAR→USDC swaps | The donor's swap on SaucerSwap testnet | [`agents/tools`](../agents/tools/README.md), [decision 0004](./decisions/0004-saucerswap.md) |

## Not built yet

- **Agent accounts with an owner override:** a 1-of-2 key (agent, owner) so the owner can always move an agent's funds.
- **Solidity contracts:** none so far. If one is added (for example a provider stake to slash), give it its own top-level folder then.

The original open risks (two-signature transfer through a facilitator, USDC on testnet, SaucerSwap testnet liquidity) are answered in decisions [0001](./decisions/0001-x402-payer.md) and [0004](./decisions/0004-saucerswap.md).
