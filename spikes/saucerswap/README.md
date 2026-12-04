# Spike T04: HBAR to USDC on SaucerSwap testnet

Question: can the donor swap HBAR for USDC `0.0.429274` on SaucerSwap testnet, with the ledger enforcing the minimum output? Yes, on a V1 pair the team created for it, because SaucerSwap testnet had none. Evidence, IDs and what the pool's price does and does not prove: [`docs/decisions/0004-saucerswap.md`](../../docs/decisions/0004-saucerswap.md).

Throwaway code. Testnet only: `HEDERA_NETWORK` must be `testnet` or unset, every client is `Client.forTestnet()`, and every read goes to `https://testnet.mirrornode.hedera.com`. Keys are never printed or written to disk.

## Setup

```sh
npm install
```

Node 22.18 or later. The scripts read `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY` from the repo-root `.env`.

## Commands

| Command | Spends | What it does |
| --- | --- | --- |
| `npm run routes` | nothing | Asks the V2 factory for a WHBAR/USDC pool at every fee tier and the V1 factory for a WHBAR/USDC pair |
| `npm run pool-cost` | nothing | The V1 pair creation fee, the V2 mint fee, the exchange rate, the operator's HBAR and USDC |
| `npm run quote` | nothing | Quotes 1, 5 and 20 HBAR on the V1 pair and compares each with Hedera's exchange rate. `-- --v2 <token> <fee>` quotes a V2 pool instead |
| `npm run create-pool [-- --already-spent <tinybar>] [-- --confirm]` | up to 300 HBAR and 12 USDC | Creates the V1 pair at Hedera's exchange rate. Without `--confirm` it prints the plan. It refuses if the pair exists or the operator could end below 300 HBAR; `--already-spent` counts earlier attempts against the 300 HBAR. Already run: the pair is `0.0.11735415`. |
| `npm run reserves` | nothing | The pair, its LP token, its reserves and its price against Hedera's exchange rate |
| `npm run swap` | about 1.3 HBAR | A throwaway account swaps 1 HBAR with a minimum from the quote, then 1 HBAR with a minimum above the quote, checks both on the Mirror Node, returns its USDC and HBAR to the operator and is deleted |
| `npm run withdraw [-- --confirm]` | network fees | Removes all of the operator's liquidity with a 1 % minimum. Without `--confirm` it prints the plan. Not run. |
| `npm run typecheck` | | Type-checks the scripts |

Contract and token IDs are in `src/saucerswap.ts`.
