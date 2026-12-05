export const TINYBAR_PER_HBAR = 100_000_000n
const BPS = 10_000n
const FEE_KEPT = 997n
const FEE_BASE = 1000n

export type Reserves = { tinybar: bigint; usdc: bigint }

export type Rate = { centEquivalent: number; hbarEquivalent: number }

export type Trade =
  | { direction: 'none'; amountIn: 0n; amountOut: 0n }
  | { direction: 'usdc_in'; amountIn: bigint; amountOut: bigint }
  | { direction: 'hbar_in'; amountIn: bigint; amountOut: bigint }

export function microUsdcPerHbar(pool: Reserves): bigint {
  if (pool.tinybar <= 0n) throw new RangeError('the pool holds no HBAR')
  return (pool.usdc * TINYBAR_PER_HBAR) / pool.tinybar
}

export function rateMicroUsdcPerHbar(rate: Rate): bigint {
  return (BigInt(rate.centEquivalent) * 10_000n) / BigInt(rate.hbarEquivalent)
}

export function deviationBps(price: bigint, reference: bigint): bigint {
  if (reference <= 0n) throw new RangeError('the reference price must be above 0')
  const difference = price > reference ? price - reference : reference - price
  return (difference * BPS) / reference
}

export function poolDeviationBps(pool: Reserves, rate: Rate): bigint {
  return deviationBps(microUsdcPerHbar(pool), rateMicroUsdcPerHbar(rate))
}

export function amountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n) return 0n
  const withFee = amountIn * FEE_KEPT
  return (withFee * reserveOut) / (reserveIn * FEE_BASE + withFee)
}

function atOrAboveRate(pool: Reserves, rate: Rate): boolean {
  return (
    pool.usdc * BigInt(rate.hbarEquivalent) * 10_000n >= BigInt(rate.centEquivalent) * pool.tinybar
  )
}

function atOrBelowRate(pool: Reserves, rate: Rate): boolean {
  return (
    pool.usdc * BigInt(rate.hbarEquivalent) * 10_000n <= BigInt(rate.centEquivalent) * pool.tinybar
  )
}

export function afterTrade(pool: Reserves, trade: Trade): Reserves {
  if (trade.direction === 'usdc_in')
    return { usdc: pool.usdc + trade.amountIn, tinybar: pool.tinybar - trade.amountOut }
  if (trade.direction === 'hbar_in')
    return { usdc: pool.usdc - trade.amountOut, tinybar: pool.tinybar + trade.amountIn }
  return pool
}

function smallestInput(reached: (amountIn: bigint) => boolean, start: bigint): bigint {
  let low = 0n
  let high = start > 0n ? start : 1n
  while (!reached(high)) {
    low = high
    high *= 2n
  }
  while (high - low > 1n) {
    const middle = (low + high) / 2n
    if (reached(middle)) high = middle
    else low = middle
  }
  return high
}

export function tradeToRate(pool: Reserves, rate: Rate): Trade {
  if (pool.tinybar <= 0n || pool.usdc <= 0n) throw new RangeError('the pool is empty')
  const below = !atOrAboveRate(pool, rate)
  const above = !atOrBelowRate(pool, rate)
  if (below) {
    const reached = (usdcIn: bigint) => {
      const out = amountOut(usdcIn, pool.usdc, pool.tinybar)
      return atOrAboveRate({ usdc: pool.usdc + usdcIn, tinybar: pool.tinybar - out }, rate)
    }
    const amountIn = smallestInput(reached, pool.usdc)
    return {
      direction: 'usdc_in',
      amountIn,
      amountOut: amountOut(amountIn, pool.usdc, pool.tinybar),
    }
  }
  if (above) {
    const reached = (hbarIn: bigint) => {
      const out = amountOut(hbarIn, pool.tinybar, pool.usdc)
      return atOrBelowRate({ usdc: pool.usdc - out, tinybar: pool.tinybar + hbarIn }, rate)
    }
    const amountIn = smallestInput(reached, pool.tinybar)
    return {
      direction: 'hbar_in',
      amountIn,
      amountOut: amountOut(amountIn, pool.tinybar, pool.usdc),
    }
  }
  return { direction: 'none', amountIn: 0n, amountOut: 0n }
}

export function withdrawnShare(pool: Reserves, liquidity: bigint, supply: bigint): Reserves {
  if (supply <= 0n || liquidity > supply)
    throw new RangeError('the liquidity is not part of the supply')
  return { tinybar: (pool.tinybar * liquidity) / supply, usdc: (pool.usdc * liquidity) / supply }
}

export function hbarToMatch(pool: Reserves, usdc: bigint): bigint {
  if (pool.usdc <= 0n) throw new RangeError('the pool holds no USDC')
  return (usdc * pool.tinybar) / pool.usdc
}

export function hbarAtRate(usdc: bigint, rate: Rate): bigint {
  const cents = BigInt(rate.centEquivalent)
  return (
    (usdc * BigInt(rate.hbarEquivalent) * TINYBAR_PER_HBAR + cents * 10_000n - 1n) /
    (cents * 10_000n)
  )
}

export function lessSlippage(amount: bigint, bps: number): bigint {
  return (amount * (BPS - BigInt(bps))) / BPS
}
