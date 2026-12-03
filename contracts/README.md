# Contracts: Hedera ledger setup

**Owner:** Nikolay

The design uses native Hedera features instead of a Solidity escrow, because an x402 payment on Hedera is a transfer signed by the paying account.

## What lives here

- **Grant account:** per-grant Hedera account with a 2-of-3 threshold key (lab agent, policy, refund), associated with testnet USDC.
- **HCS topics:** request feed and receipt log.
- **Agent accounts:** 1-of-2 key (agent, owner) for owner override.
- Any Solidity contracts if we add them later (e.g. provider stake to slash).

## Open risks

- Two-signature transfer through an x402 facilitator (risk 1).
- USDC on testnet with the chosen facilitator (risk 3).
- HBAR/USDC liquidity on SaucerSwap testnet (risk 6).
