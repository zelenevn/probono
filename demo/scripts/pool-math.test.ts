import { describe, expect, it } from 'vitest'
import {
  afterTrade,
  amountOut,
  deviationBps,
  hbarAtRate,
  hbarToMatch,
  lessSlippage,
  microUsdcPerHbar,
  poolDeviationBps,
  rateMicroUsdcPerHbar,
  tradeToRate,
  withdrawnShare,
} from './pool-math.ts'

const rate = { centEquivalent: 127_439, hbarEquivalent: 30_000 }
const today = { tinybar: 86_698_949_145n, usdc: 2_480_793n }

describe('prices', () => {
  it('reads the pool’s price in micro-USDC per HBAR', () => {
    expect(microUsdcPerHbar(today)).toBe(2_861n)
    expect(microUsdcPerHbar({ tinybar: 100_000_000n, usdc: 42_000n })).toBe(42_000n)
  })

  it('reads Hedera’s rate in micro-USDC per HBAR', () => {
    expect(rateMicroUsdcPerHbar(rate)).toBe(42_479n)
  })

  it('measures the difference in basis points either way', () => {
    expect(deviationBps(10_100n, 10_000n)).toBe(100n)
    expect(deviationBps(9_900n, 10_000n)).toBe(100n)
    expect(deviationBps(10_000n, 10_000n)).toBe(0n)
    expect(poolDeviationBps(today, rate)).toBe(9_326n)
  })
})

describe('amountOut', () => {
  it('applies the V1 formula with its 0.3 % fee', () => {
    expect(amountOut(1_000n, 1_000_000n, 1_000_000n)).toBe(996n)
    expect(amountOut(0n, 1_000_000n, 1_000_000n)).toBe(0n)
  })
})

describe('tradeToRate', () => {
  it('sells USDC into a pool that pays too little for HBAR, and lands on the rate', () => {
    const trade = tradeToRate(today, rate)
    expect(trade.direction).toBe('usdc_in')
    const after = afterTrade(today, trade)
    expect(poolDeviationBps(after, rate)).toBe(0n)
    const fewer = trade.amountIn - 1n
    const short = afterTrade(today, {
      direction: 'usdc_in',
      amountIn: fewer,
      amountOut: amountOut(fewer, today.usdc, today.tinybar),
    })
    expect(short.usdc * 30_000n * 10_000n).toBeLessThan(127_439n * short.tinybar)
  })

  it('sells HBAR into a pool that pays too much for HBAR', () => {
    const pool = { tinybar: 3_000_000_000n, usdc: 1_500_000n }
    const trade = tradeToRate(pool, rate)
    expect(trade.direction).toBe('hbar_in')
    expect(trade.amountOut).toBeGreaterThan(0n)
    expect(poolDeviationBps(afterTrade(pool, trade), rate)).toBeLessThanOrEqual(1n)
  })

  it('does nothing when the pool is at the rate', () => {
    const pool = { tinybar: 30_000n * 100_000_000n, usdc: 1_274_390_000n }
    expect(tradeToRate(pool, rate).direction).toBe('none')
  })

  it('gets close on a pool that holds only its locked remnant', () => {
    const remnant = { tinybar: 187_173n, usdc: 5n }
    const trade = tradeToRate(remnant, rate)
    expect(trade.direction).toBe('usdc_in')
    expect(poolDeviationBps(afterTrade(remnant, trade), rate)).toBeLessThan(1_000n)
  })
})

describe('liquidity', () => {
  it('gives the operator its share of each reserve, rounded down', () => {
    expect(withdrawnShare(today, 463_197_275n, 463_198_275n)).toEqual({
      tinybar: 86_698_761_970n,
      usdc: 2_480_787n,
    })
  })

  it('matches USDC with HBAR at the pool’s ratio, rounded down', () => {
    expect(hbarToMatch({ tinybar: 3_000n, usdc: 1_000n }, 1_000n)).toBe(3_000n)
    expect(hbarToMatch({ tinybar: 3_001n, usdc: 1_000n }, 1n)).toBe(3n)
  })

  it('prices USDC in HBAR at Hedera’s rate, rounded up', () => {
    expect(hbarAtRate(1_500_000n, rate)).toBe(3_531_101_155n)
    expect(hbarAtRate(21_000n, rate)).toBe(49_435_417n)
  })

  it('takes slippage off an amount', () => {
    expect(lessSlippage(10_000n, 100)).toBe(9_900n)
  })
})
