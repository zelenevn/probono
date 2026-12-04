import type { ExchangeRate } from './saucerswap.ts'

export type Reserves = { tinybar: bigint; usdc: bigint }

export type RebalancePlan = {
  usdcIn: bigint
  hbarOut: bigint
  minHbarOut: bigint
  priceBefore: bigint
  priceAfter: bigint
  targetMicroUsdcPerHbar: bigint
}

const TINYBAR_PER_HBAR = 100_000_000n
const FEE_KEPT = 997n
const FEE_BASE = 1000n

export function amountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n) return 0n
  const withFee = amountIn * FEE_KEPT
  return (withFee * reserveOut) / (reserveIn * FEE_BASE + withFee)
}

export function priceReached(usdc: bigint, tinybar: bigint, rate: ExchangeRate): boolean {
  return usdc * BigInt(rate.hbar_equivalent) * 10_000n >= BigInt(rate.cent_equivalent) * tinybar
}

function reachedAfter(usdcIn: bigint, pool: Reserves, rate: ExchangeRate): boolean {
  const hbarOut = amountOut(usdcIn, pool.usdc, pool.tinybar)
  return priceReached(pool.usdc + usdcIn, pool.tinybar - hbarOut, rate)
}

export function usdcToRestore(pool: Reserves, rate: ExchangeRate): bigint {
  if (priceReached(pool.usdc, pool.tinybar, rate)) return 0n
  let low = 0n
  let high = pool.usdc
  while (!reachedAfter(high, pool, rate)) high *= 2n
  while (high - low > 1n) {
    const middle = (low + high) / 2n
    if (reachedAfter(middle, pool, rate)) high = middle
    else low = middle
  }
  return high
}

function pricePerHbar(pool: Reserves): bigint {
  return (pool.usdc * TINYBAR_PER_HBAR) / pool.tinybar
}

export function rebalancePlan(pool: Reserves, rate: ExchangeRate, slippageBps: number): RebalancePlan {
  const usdcIn = usdcToRestore(pool, rate)
  const hbarOut = amountOut(usdcIn, pool.usdc, pool.tinybar)
  return {
    usdcIn,
    hbarOut,
    minHbarOut: (hbarOut * (10_000n - BigInt(slippageBps))) / 10_000n,
    priceBefore: pricePerHbar(pool),
    priceAfter: pricePerHbar({ usdc: pool.usdc + usdcIn, tinybar: pool.tinybar - hbarOut }),
    targetMicroUsdcPerHbar: (BigInt(rate.cent_equivalent) * 10_000n) / BigInt(rate.hbar_equivalent),
  }
}
