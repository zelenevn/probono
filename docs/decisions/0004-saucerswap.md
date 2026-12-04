# SaucerSwap testnet has no route from HBAR to the project's USDC

**Date:** 2026-12-04

**Status:** blocked at stage 0 of T04/T17. Stages 1 to 3 wait for a decision by Nikolay.

## Finding

There is no route on SaucerSwap testnet from HBAR to USDC `0.0.429274`, the token grants and providers use. Steps 2 to 5 of stage 0 (quotes, a swap, a refused swap) could therefore not be run for that token, and no HBAR or USDC was spent.

What was checked, on 2026-12-04, with the scripts in [`spikes/saucerswap`](../../spikes/saucerswap):

| Check | How | Result |
| --- | --- | --- |
| A V2 pool WHBAR/USDC at fee 500, 1500, 3000 or 10000 | `getPool(WHBAR, USDC, fee)` on the V2 factory through the Mirror Node's `contracts/call` (`npm run routes`) | None at any fee |
| A V1 pair WHBAR/USDC | `getPair(WHBAR, USDC)` on the V1 factory | None |
| The same with the deprecated WHBAR token `0.0.2230359` | Both factories | None |
| Any pool that holds `0.0.429274` | SaucerSwap's testnet REST API: `GET /v2/pools`, `GET /pools`, `GET /tokens/associated-pools/0.0.429274` | One V2 pool, `0.0.11720262`: USDC/tSTOCK (`0.0.11720127`, "MakerMind Test Stock"), fee 3000, about 4.3 of each, created 2026-12-03. No V1 pool. |
| A two-hop route through tSTOCK | tSTOCK against WHBAR and the deprecated WHBAR on both factories | None |
| A quote | `quoteExactInput(WHBAR → fee 3000 → USDC, 1 / 5 / 20 HBAR)` on QuoterV2 (`npm run quote`) | `CONTRACT_REVERT_EXECUTED` for every size |
| The V3 order book | `GET https://testnet-orderbook-api.saucerswap.finance/books` | `503 Service Temporarily Unavailable` |

The factory probe was checked against pools that do exist: WHBAR with SaucerSwap's own testnet USDC `0.0.5449` returns a pool on both factories, and USDC `0.0.429274` with tSTOCK returns pool `0.0.11720262`.

Every pool on testnet named HBAR/USDC uses another USDC: `0.0.5449`, `0.0.2256364`, `0.0.2202688`, `0.0.4385062`, `0.0.11692678` and others. None of them counts.

## For comparison: a pool that exists but does not count

WHBAR → fee 3000 → `0.0.5449`, V2 pool `0.0.9283328`, quoted the same way:

| HBAR in | Out (micro-USDC) | Per HBAR | Moved from the 1 HBAR quote | From the reference price |
| --- | --- | --- | --- | --- |
| 1 | 1 968 921 | 1 968 921 | 0 | 410 458 bps |
| 5 | 9 840 522 | 1 968 104 | 4 bps | 410 283 bps |
| 20 | 39 300 943 | 1 965 047 | 19 bps | 409 630 bps |

The reference price is Hedera's exchange rate from the Mirror Node (`GET /api/v1/network/exchangerate`): 140 486 cents per 30 000 HBAR, so 46 828 micro-USDC per HBAR. Testnet pools are priced by whoever filled them, so this pool pays about 42 times the reference. It is deep enough, but a deviation limit would rightly refuse it.

## IDs used

| What | ID |
| --- | --- |
| Project USDC | `0.0.429274` (6 decimals) |
| WHBAR token (HBAR in a path) | `0.0.15058` (8 decimals); deprecated `0.0.2230359` |
| SaucerSwapV2Factory | `0.0.1197038` |
| SaucerSwapV2QuoterV2 | `0.0.1390002` |
| SaucerSwapV2SwapRouter | `0.0.1414040` |
| SaucerSwapV1Factory | `0.0.9959` |
| SaucerSwapV1RouterV3 | `0.0.19264` |

From the [contract deployments page](https://docs.saucerswap.finance/developers/contracts.md). The calls follow the documentation: a V2 path is `token (20 bytes) · fee (3 bytes) · token`; HBAR enters a path as WHBAR; the swap would be `multicall([exactInput({path, recipient, deadline, amountIn, amountOutMinimum}), refundETH()])` sent as a `ContractExecuteTransaction` with the HBAR as payable amount, and the router reverts with `Too little received` when the output is below `amountOutMinimum`.

## Options

1. **Create a pool for WHBAR and `0.0.429274` ourselves on testnet**, seeded at the reference price. This uses Nikolay's funds, so it waits for his approval. Read on 2026-12-04 (`npm run pool-cost`):
   - V1 pair: the factory's `pairCreateFee` is 20 000 000 000 tinycent ($2), 42.7 HBAR at the current rate. For a 5 HBAR swap to move the price by less than 2 percent, the pool needs about 245 HBAR or more and the matching 11.5 USDC. In all about 290 HBAR and 11.5 USDC from the operator, of which all but the creation fee and the network fees can be taken out again with the LP tokens. The operator holds about 636 HBAR and 40.18 USDC.
   - V2 pool with one concentrated position (for example ±20 % around the reference): the mint fee is 500 000 000 tinycent ($0.05), about 1.07 HBAR, and the same depth needs roughly a tenth of the capital (about 25 HBAR and 1.2 USDC). The setup is more work: the pool's starting `sqrtPriceX96` for 8 and 6 decimals, ticks on the fee tier's spacing, and the position manager's calls, all to be taken from the documentation and tried.
   - Either way the pool would be priced by us, so the deviation check would pass by construction and the price impact would be what we chose to deposit. The ledger would still enforce the minimum output, which is the point of step 5, and anyone on testnet could trade against the pool and move its price.
2. **Use a USDC that already has a pool**, such as `0.0.5449`. Ruled out by the brief: grants and providers use `0.0.429274`, and Blocky402 and the provider gateway are set up for it. Its price is also 42 times the reference.
3. **Wait for the V3 order book on testnet.** Its API answers 503 today, and there is no sign of a book for `0.0.429274`.
4. **Simulate the exchange.** Stages 1 and 2 could be built against a fake router, but nothing would be proved on the ledger, which is what the prize asks for.

Recommendation: option 1 with a V1 pair, because it is the simplest to build and to explain, the documentation covers it fully, and most of the money comes back. If 290 HBAR is too much, a V2 position.

## Not measured

No swap was made, so there are no transaction IDs, no confirmed output, no refused swap and no time from signing to the Mirror Node.
