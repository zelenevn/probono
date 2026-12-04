# Spike T04: HBAR to USDC on SaucerSwap testnet

Question: can the donor swap HBAR for USDC `0.0.429274` on SaucerSwap testnet, with the ledger enforcing the minimum output? The answer and evidence are in [`docs/decisions/0004-saucerswap.md`](../../docs/decisions/0004-saucerswap.md): not today, because no pool on SaucerSwap testnet connects HBAR to that token.

Throwaway code. Testnet only: every call goes to `https://testnet.mirrornode.hedera.com`. The scripts only read; none signs or spends anything.

## Setup

```sh
npm install
```

Node 22.18 or later. The scripts read the repo-root `.env`; only `npm run pool-cost` uses it, for `HEDERA_OPERATOR_ID`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run routes` | Asks the V2 factory for a WHBAR/USDC pool at every fee tier and the V1 factory for a WHBAR/USDC pair |
| `npm run quote [-- <token> <fee>]` | Quotes 1, 5 and 20 HBAR on QuoterV2 along WHBAR → fee → token (default the project's USDC, fee 3000) and compares each with Hedera's exchange rate |
| `npm run pool-cost` | Reads the V1 pair creation fee, the V2 mint fee and the exchange rate, and the operator's HBAR and USDC |
| `npm run typecheck` | Type-checks the scripts |

Contract and token IDs are in `src/saucerswap.ts`, taken from SaucerSwap's contract deployments page.
