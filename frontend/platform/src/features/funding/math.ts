import { decodeFunctionResult, encodeFunctionData, parseUnits } from 'viem'

// Pure rules of the donor's browser path: amounts, wallet readiness and the HBAR → USDC swap.
// The swap mirrors agents/tools/src/saucerswap.ts and treasury-policy.ts (reference only).

export const TINYBAR_PER_HBAR = 100_000_000n

/** What the first contribution to a grant costs its sender: it opens the grant account to USDC. */
export const ASSOCIATION_FEE_TINYBAR = 120_000_000n
/** HBAR kept for the network fee of an ordinary token transfer. */
export const TRANSFER_FEE_TINYBAR = 5_000_000n
/** HBAR kept for the swap's own fee (about 0.26 HBAR measured on testnet, see ADR 0004). */
export const SWAP_FEE_TINYBAR = 50_000_000n

export const SWAP_GAS = 400_000
export const SWAP_DEADLINE_SECONDS = 120
/** The donor agent's limits: refuse above 8% from Hedera's rate; accept 1% less than quoted. */
export const MAX_DEVIATION_BPS = 800n
export const SLIPPAGE_BPS = 100n
const BPS = 10_000n

export type ParsedAmount = { ok: true; value: bigint } | { ok: false; error: string }

/** A decimal amount typed by a person, as integer base units. Never through floating point. */
export function parseAmount(text: string, decimals: number, symbol: string): ParsedAmount {
  const t = text.trim()
  if (!t) return { ok: false, error: `Enter an amount in ${symbol}.` }
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t))
    return { ok: false, error: `Enter a number, like 0.25 ${symbol}.` }
  const fraction = t.split('.')[1] ?? ''
  if (fraction.length > decimals)
    return { ok: false, error: `${symbol} has at most ${decimals} decimals.` }
  const value = parseUnits(t.startsWith('.') ? `0${t}` : t, decimals)
  if (value <= 0n) return { ok: false, error: 'Enter an amount above zero.' }
  return { ok: true, value }
}

/** The part of the budget still to raise. */
export const missingOf = (budget: bigint, raised: bigint) =>
  budget > raised ? budget - raised : 0n

/** The contribution amount, checked against what the grant still needs. */
export function contributionAmount(text: string, missing: bigint, decimals: number): ParsedAmount {
  const parsed = parseAmount(text, decimals, 'USDC')
  if (!parsed.ok) return parsed
  if (parsed.value > missing)
    return { ok: false, error: 'That is more than the grant still needs. Lower the amount.' }
  return parsed
}

export type WalletState = {
  tinybar: bigint
  /** USDC balance, or null when the account is not associated with USDC. */
  usdc: bigint | null
}

export type Readiness =
  | { ok: true; feeTinybar: bigint }
  | { ok: false; reason: 'not-associated' | 'short-usdc' | 'short-hbar'; feeTinybar: bigint }

/** Can this wallet send `amount` USDC now? `opensGrant`: the grant account holds no USDC yet. */
export function readiness(wallet: WalletState, amount: bigint, opensGrant: boolean): Readiness {
  const feeTinybar = TRANSFER_FEE_TINYBAR + (opensGrant ? ASSOCIATION_FEE_TINYBAR : 0n)
  if (wallet.usdc === null) return { ok: false, reason: 'not-associated', feeTinybar }
  if (wallet.usdc < amount) return { ok: false, reason: 'short-usdc', feeTinybar }
  if (wallet.tinybar < feeTinybar) return { ok: false, reason: 'short-hbar', feeTinybar }
  return { ok: true, feeTinybar }
}

// ---------------------------------------------------------------------------------------------
// Swap

/** `0.0.15058` → its long-zero EVM address. */
export function evmAddressOf(entityId: string): `0x${string}` {
  const num = entityId.split('.')[2]
  if (!num || !/^\d+$/.test(num)) throw new RangeError(`${entityId} is not an entity ID`)
  return `0x${BigInt(num).toString(16).padStart(40, '0')}`
}

export const routerAbi = [
  {
    type: 'function',
    name: 'getAmountsOut',
    stateMutability: 'view',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'path', type: 'address[]' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
  {
    type: 'function',
    name: 'swapExactETHForTokens',
    stateMutability: 'payable',
    inputs: [
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'path', type: 'address[]' },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }],
  },
] as const

export type SwapRoute = { whbar: string; usdc: string }
const path = (route: SwapRoute) => [evmAddressOf(route.whbar), evmAddressOf(route.usdc)] as const

export const encodeQuote = (tinybarIn: bigint, route: SwapRoute) =>
  encodeFunctionData({
    abi: routerAbi,
    functionName: 'getAmountsOut',
    args: [tinybarIn, path(route)],
  })

/** The router's answer to getAmountsOut: the USDC out for exactly `tinybarIn`. */
export function decodeQuote(result: `0x${string}`, tinybarIn: bigint): bigint {
  const amounts = decodeFunctionResult({
    abi: routerAbi,
    functionName: 'getAmountsOut',
    data: result,
  })
  const out = amounts[1]
  if (amounts.length !== 2 || amounts[0] !== tinybarIn || out === undefined)
    throw new Error('The router quoted another amount than the one asked for.')
  return out
}

export const encodeSwap = (
  minOut: bigint,
  route: SwapRoute,
  recipient: `0x${string}`,
  deadline: bigint,
) =>
  encodeFunctionData({
    abi: routerAbi,
    functionName: 'swapExactETHForTokens',
    args: [minOut, path(route), recipient, deadline],
  })

/** Hedera's rate (`/network/exchangerate`): `cent` US cents for `hbar` HBAR. */
export type ExchangeRate = { cent: number; hbar: number }

/** Micro-USDC that Hedera's rate gives for `tinybar`, taking 1 USDC as 1 US dollar. */
export const referenceOut = (tinybar: bigint, rate: ExchangeRate) =>
  (tinybar * BigInt(rate.cent)) / (BigInt(rate.hbar) * 10_000n)

/** How far the pool's quote is from Hedera's rate, in basis points. */
export function deviationBps(tinybarIn: bigint, usdcOut: bigint, rate: ExchangeRate): bigint {
  const expected = referenceOut(tinybarIn, rate)
  if (expected === 0n) return BPS
  const distance = usdcOut > expected ? usdcOut - expected : expected - usdcOut
  return (distance * BPS) / expected
}

/** The ledger refuses the swap if it would pay less than this: the quote less 1%. */
export const minOutOf = (quote: bigint) => (quote * (BPS - SLIPPAGE_BPS)) / BPS

/** Micro-USDC per whole HBAR at this quote. */
export const perHbar = (tinybarIn: bigint, usdcOut: bigint) =>
  tinybarIn > 0n ? (usdcOut * TINYBAR_PER_HBAR) / tinybarIn : 0n

export type SwapVerdict =
  | { ok: true; minOut: bigint; deviation: bigint }
  | { ok: false; error: string; deviation: bigint | null }

export function swapVerdict(input: {
  tinybarIn: bigint
  quote: bigint
  rate: ExchangeRate
  wallet: WalletState
}): SwapVerdict {
  const { tinybarIn, quote, rate, wallet } = input
  // The difference from Hedera's rate is shown with every verdict, refused or not.
  const deviation = deviationBps(tinybarIn, quote, rate)
  if (wallet.usdc === null)
    return {
      ok: false,
      deviation,
      error:
        'Associate your account with USDC in your wallet first, or the swapped USDC cannot reach you.',
    }
  if (wallet.tinybar < tinybarIn + SWAP_FEE_TINYBAR)
    return {
      ok: false,
      deviation,
      error: 'Not enough HBAR for this swap and its network fee (about 0.3 HBAR).',
    }
  if (deviation > MAX_DEVIATION_BPS)
    return {
      ok: false,
      deviation,
      error: `The pool's price is ${formatBps(deviation)} from Hedera's rate, more than the 8% the donor agent accepts. Swap a smaller amount or try later.`,
    }
  return { ok: true, minOut: minOutOf(quote), deviation }
}

export const formatBps = (bps: bigint) => `${(Number(bps) / 100).toFixed(2)}%`
