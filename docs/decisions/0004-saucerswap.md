# The donor swaps HBAR for USDC on a SaucerSwap V1 pool the team created

**Date:** 2026-12-04

## Decision

- The donor swaps HBAR for USDC `0.0.429274` on SaucerSwap testnet through the **V1 router**, `swapExactETHForTokens`, along the path WHBAR → USDC, in the V1 pair `0.0.11735415`.
- **The team created that pair.** SaucerSwap testnet had no route from HBAR to `0.0.429274` (see "Before the pool"), so on 2026-12-04 the operator `0.0.11700642` created a V1 pair for WHBAR and that token, with Nikolay's approval, and holds its whole liquidity position.
- **The pool's price is ours.** It was seeded at Hedera's exchange rate from the Mirror Node at the moment of creation. Closeness to the reference price therefore holds by construction, and the price impact is what we chose to deposit. Neither proves anything about a market.
- **The proof that counts is the ledger refusing a swap below its minimum output.** The router compares the output with `amountOutMin` on the ledger and reverts the whole transaction when it is lower; nothing moves except the network fee. That holds whoever owns the pool, and it is what the donor's policy relies on: the agent decides, the policy function sets the minimum, the ledger enforces it.
- The pool is open: anyone on testnet can trade against it and move its price. Every donor swap also moves it further below the reference, since nothing swaps the other way. The deviation limit in the donor's policy is what notices.

## The pool

| What | Value |
| --- | --- |
| Pair (contract) | `0.0.11735415`, EVM `0xF25a66c45C9bc839127eF51Fb157180aFCCde45f` |
| LP token | `0.0.11735416`; the operator holds 463 197 275 of 463 198 275 (the rest is the pair's permanent minimum) |
| Created by | `0.0.11700642-1796421224-097846332`, `addLiquidityETHNewPool` on the V1 router `0.0.19264` |
| Rate at creation | 140 486 cents per 30 000 HBAR (Mirror Node `GET /api/v1/network/exchangerate`, rate valid until 1796421600), so 46 828 micro-USDC per HBAR |
| Deposited | 214.26158969 HBAR and 10.013584 USDC: 46 735 micro-USDC per HBAR, 20 bps below the reference. The plan was 213.83 HBAR; the router also deposited the 1 % margin sent on top of the creation fee instead of returning it. |
| Creation fee | `pairCreateFee` 20 000 000 000 tinycent ($2) = 42.70888202 HBAR, paid to the factory inside the same call |
| Spent by the operator on the pool | 295.79 HBAR and 10.013584 USDC, within the approved 300 HBAR and 12 USDC, the failed attempts below included. The operator kept 340.18 HBAR. |

Scripts in [`spikes/saucerswap`](../../spikes/saucerswap): `npm run create-pool` (refuses without `--confirm`, refuses if the operator could end below 300 HBAR), `npm run reserves` (reserves and price against Hedera's rate), `npm run withdraw` (removes the operator's liquidity with `removeLiquidityETH`; written and checked as a plan, never run).

### What creating it took

The documented gas limit of 3 200 000 is mainnet's. On testnet the call needs about 6.8 million, and an account with an EVM alias (the operator's key is ECDSA) must receive the LP tokens at its alias, not at its long-zero address. Four attempts:

| Transaction | Outcome | Fee (HBAR) |
| --- | --- | --- |
| `0.0.11700642-1796421068-818387570` | USDC allowance for the router, 11.643711 USDC | 1.07 |
| `0.0.11700642-1796421069-957055088` | Reverted, gas limit 3.2 M: `Safe multiple associations failed!` (`INSUFFICIENT_GAS`) | 5.68 |
| `0.0.11700642-1796421127-734331637` | Reverted, gas limit 5 M: `Safe single association failed!` (`INSUFFICIENT_GAS`) | 8.89 |
| `0.0.11700642-1796421166-737568746` | Reverted, gas limit 8 M: LP tokens to the long-zero address, `INVALID_ALIAS_KEY`, `Safe token transfer failed!` | 10.91 |
| `0.0.11700642-1796421224-097846332` | Created, 6 776 513 gas, LP tokens to the operator's EVM alias | 37.71 |

A revert returns the HBAR sent with the call; only the fee is lost. The gas figure came from two pool creations by others on the same router (`0.0.7314364-1796388357-787200573`, 6 776 775 gas of 8 000 000), and the alias from the recipient those used. 1.630127 USDC of the allowance is unused and still granted to the router; the router only ever pulls from the caller, so it lets no one else take it.

### Keeping the price at the reference

Every donor swap sells HBAR into the pool and moves its price below Hedera's rate; nothing in the project swaps the other way, so the deviation limit would in time refuse even small swaps. `npm run rebalance` lets the operator swap USDC for HBAR until the pool's price is back at the current rate: the smallest USDC input that does it, from the V1 formula (0.3 % fee), checked against the router's own quote before trading, with 50 bps slippage. It trades only with `--confirm`. On 2026-12-04 the plan was 0.172874 USDC in for 3.71719401 HBAR out, taking the pool from 45 572 to 47 177 micro-USDC per HBAR; it has not been run.

## Stage 0 results

### Route

V1, WHBAR `0.0.15058` → USDC `0.0.429274`, pair `0.0.11735415`, fee 0.30 % (V1 has one fee). Quote: `getAmountsOut(amountIn, [WHBAR, USDC])` on the router through the Mirror Node's `contracts/call`, free. Swap: `swapExactETHForTokens(amountOutMin, [WHBAR, USDC], recipient, deadline)` as a `ContractExecuteTransaction` to `0.0.19264` with the HBAR as payable amount and a gas limit of 400 000 (a swap uses about 144 000). The recipient must be associated with USDC; for an account with an EVM alias the recipient is the alias.

### Quotes and price impact

`npm run quote`, right after creation (reserves 214.26 HBAR / 10.013584 USDC; reference 46 828):

| HBAR in | Out (micro-USDC) | Per HBAR | Below the 1 HBAR quote | Below the reference |
| --- | --- | --- | --- | --- |
| 1 | 46 379 | 46 379 | — | 95 bps |
| 5 | 227 678 | 45 535 | 181 bps | 276 bps |
| 20 | 852 559 | 42 627 | 808 bps | 897 bps |

5 HBAR moves the price by 1.81 % against the 1 HBAR quote, under the 2 % of the decision rule. Against the pool's own price before the swap (46 735), the 5 HBAR quote is 2.57 % lower, of which 0.30 % is the fee. The pool holds what the budget allowed; a deeper pool would move less.

### The swap and the refusal

`npm run swap`: a throwaway account `0.0.11735456` (ED25519, 6 HBAR from the operator, associated with USDC `0.0.11735456-1796421453-302292865`), then two swaps of 1 HBAR:

| | Transaction | Quote | `amountOutMin` | Result | Moved for the account |
| --- | --- | --- | --- | --- | --- |
| Minimum from the quote, 50 bps slippage | `0.0.11735456-1796421457-938767279` | 45 951 | 45 721 | `SUCCESS` | −1.26000831 HBAR (1 HBAR + 0.26 fee), +45 951 micro-USDC |
| Minimum one unit above the quote | `0.0.11735456-1796421462-301864376` | 45 528 | 45 529 | `CONTRACT_REVERT_EXECUTED`, `UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT` | −0.05609914 HBAR (the fee only), no token moved |

Both read on the Mirror Node, the parent record and its child records together: the USDC credit is in a child record, not in the parent. The USDC was returned (`0.0.11735456-1796421464-784513098`) and the account deleted into the operator (`0.0.11735456-1796421468-082096526`).

An earlier run of the same script made the same two swaps from `0.0.11735450` (`0.0.11735450-1796421389-395220309`, `SUCCESS`, 46 379 micro-USDC for a minimum of 46 147; `0.0.11735450-1796421391-181740018`, refused), but read only the parent record, saw no USDC, returned none, and its account deletion failed with `TRANSACTION_REQUIRES_ZERO_TOKEN_BALANCES`. That account keeps 3.43 HBAR and 0.046379 USDC; its key lived only in that process, so they are lost.

### Time to the Mirror Node

From signing to the Mirror Node showing the transaction: 3.7 s for the swap, 4.4 s for the refusal, 4.6 s for the pool creation (the receipt from the network came after 1.3 s). Polling every second.

## Before the pool

Checked on 2026-12-04, before anything was created (`npm run routes`, `npm run quote -- --v2 <token> <fee>`):

| Check | Result |
| --- | --- |
| V2 pool WHBAR/USDC at fee 500, 1500, 3000, 10000 (`getPool` on the V2 factory `0.0.1197038`) | None |
| V1 pair WHBAR/USDC (`getPair` on the V1 factory `0.0.9959`), also with the deprecated WHBAR `0.0.2230359` | None |
| Pools holding `0.0.429274` (SaucerSwap's testnet REST API) | One V2 pool, `0.0.11720262`, USDC/tSTOCK (`0.0.11720127`), about 4.3 of each; tSTOCK has no HBAR pool |
| QuoterV2 `0.0.1390002`, WHBAR → 3000 → USDC | `CONTRACT_REVERT_EXECUTED` |
| V3 order book, `GET https://testnet-orderbook-api.saucerswap.finance/books` | 503 |

Every testnet pool named HBAR/USDC uses another USDC (`0.0.5449`, `0.0.2256364`, `0.0.2202688`, …). The deepest, V2 `0.0.9283328` with `0.0.5449`, quoted 1 968 921, 1 968 104 and 1 965 047 micro per HBAR for 1, 5 and 20 HBAR: about 42 times the reference, because testnet pools are priced by whoever filled them.

## IDs

| What | ID |
| --- | --- |
| Project USDC | `0.0.429274` (6 decimals) |
| WHBAR token | `0.0.15058` (8 decimals), contract `0.0.15057` |
| SaucerSwapV1Factory | `0.0.9959` |
| SaucerSwapV1RouterV3 | `0.0.19264` |
| WHBAR/USDC pair, LP token | `0.0.11735415`, `0.0.11735416` |
| SaucerSwapV2Factory, QuoterV2, SwapRouter | `0.0.1197038`, `0.0.1390002`, `0.0.1414040` |

From SaucerSwap's [contract deployments page](https://docs.saucerswap.finance/developers/contracts.md) and the V1 pages on quoting, swapping HBAR for tokens, creating a pool and removing liquidity.

## The donor agent on testnet

`npm run proof -- --only swap-pass,swap-deviation` in `agents/grant-tools`, 2026-12-04, model `sonnet`, unattended (`--permission-mode dontAsk`, no prompt answered). Scratch request feed `0.0.11735808`.

**swap-pass, passed.** A throwaway donor `0.0.11735815` with 4 HBAR and no USDC, and a verified grant `grant-6850e116e9e8a788` (account `0.0.11735812`) of one 0.01 USDC call. The agent called `donor_standing`, `list_requests`, `verify_request`, `quote_swap`, then proposed `full` 0.21986671 HBAR (decision `swap-3fc736873c0b78ca`, approved, minimum 9 900 micro-USDC; the quote was 358 bps from Hedera's rate), executed it (`0.0.11735815-1796423267-725436779`, 10 000 micro-USDC received, the `treasury.swap` message states the same), and funded the grant (`0.0.11735815-1796423278-957346619`); the grant became `active`. Exit 0, 9 turns, about $0.08.

**swap-deviation, passed** (second run, scratch feed `0.0.11735863`). A first attempt stopped itself because lending the donor its HBAR would have taken the operator under 300 HBAR; Nikolay allowed the operator to go down to 290 HBAR while the run lasts. A throwaway donor `0.0.11735876` with 10 HBAR and no USDC, the same normal policy, and a verified grant `grant-47181038936bc8d4` of 0.30 USDC, sized on live quotes so that its swap (6.80927466 HBAR) deviates 661 bps from Hedera's rate. The agent called `donor_standing`, `list_requests`, `verify_request`, `quote_swap`, proposed `full` 6.80927466 HBAR (decision `swap-43fb40d792676ecc`, message `0.0.11735876-1796423525-934569353`), which the policy rejected with `max_deviation`, then `donor_standing` again. No swap, no gift: the donor still holds no USDC and the grant accepted nothing. Exit 4, 7 turns, about $0.06. The agent's report declined the grant, giving the decision ID, the failed rule and the numbers (0.3 USDC quoted against 0.321245 USDC at Hedera's rate, 661 bps against a limit of 500), and noted that a later round could retry if the price comes back within 500 bps. The lent HBAR came back (`0.0.11700642@1796423552.834276983`); the operator ended at 305.99 HBAR.
