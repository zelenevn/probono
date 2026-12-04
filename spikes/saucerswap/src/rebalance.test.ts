import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { amountOut, priceReached, rebalancePlan, usdcToRestore } from './rebalance.ts'

const createdPool = { tinybar: 21_426_158_969n, usdc: 10_013_584n }
const driftedPool = { tinybar: 22_399_000_000n, usdc: 9_670_000n }
const rate = { cent_equivalent: 141_533, hbar_equivalent: 30_000, expiration_time: 0 }

describe('amountOut', () => {
  it('matches what the router quoted for 1 HBAR right after the pool was created', () => {
    assert.equal(amountOut(100_000_000n, createdPool.tinybar, createdPool.usdc), 46_379n)
  })

  it('gives nothing for nothing', () => {
    assert.equal(amountOut(0n, createdPool.usdc, createdPool.tinybar), 0n)
  })
})

describe('usdcToRestore', () => {
  it('is zero when the pool already pays at least Hedera rate for HBAR', () => {
    const atRate = { tinybar: 30_000n * 100_000_000n, usdc: 141_533n * 10_000n }
    assert.equal(priceReached(atRate.usdc, atRate.tinybar, rate), true)
    assert.equal(usdcToRestore(atRate, rate), 0n)
    assert.equal(usdcToRestore({ ...atRate, usdc: atRate.usdc * 2n }, rate), 0n)
  })

  it('is the smallest USDC input that lifts the pool to the rate', () => {
    const usdcIn = usdcToRestore(driftedPool, rate)
    assert.ok(usdcIn > 0n)
    const after = (input: bigint) => {
      const hbarOut = amountOut(input, driftedPool.usdc, driftedPool.tinybar)
      return priceReached(driftedPool.usdc + input, driftedPool.tinybar - hbarOut, rate)
    }
    assert.equal(after(usdcIn), true)
    assert.equal(after(usdcIn - 1n), false)
  })

  it('needs roughly half the price gap in USDC, as a constant-product pool should', () => {
    const usdcIn = usdcToRestore(driftedPool, rate)
    const gap =
      (141_533n * 10_000n * driftedPool.tinybar) / (30_000n * 100_000_000n) - driftedPool.usdc
    assert.ok(usdcIn > gap / 3n && usdcIn < gap, `${usdcIn} against a gap of ${gap}`)
  })
})

describe('rebalancePlan', () => {
  it('states the trade, its minimum and the price before and after', () => {
    const plan = rebalancePlan(driftedPool, rate, 50)
    assert.equal(plan.usdcIn, usdcToRestore(driftedPool, rate))
    assert.equal(plan.hbarOut, amountOut(plan.usdcIn, driftedPool.usdc, driftedPool.tinybar))
    assert.equal(plan.minHbarOut, (plan.hbarOut * 9_950n) / 10_000n)
    assert.equal(plan.targetMicroUsdcPerHbar, 47_177n)
    assert.ok(plan.priceBefore < plan.targetMicroUsdcPerHbar)
    assert.ok(plan.priceAfter >= plan.targetMicroUsdcPerHbar)
  })

  it('plans nothing for a pool already at the rate', () => {
    const atRate = { tinybar: 30_000n * 100_000_000n, usdc: 141_533n * 10_000n }
    const plan = rebalancePlan(atRate, rate, 50)
    assert.equal(plan.usdcIn, 0n)
    assert.equal(plan.hbarOut, 0n)
  })
})
