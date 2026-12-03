import { describe, expect, it } from 'vitest'
import { decision } from './api'
import { sampleDecisions } from './fixtures'
import { formatBps, shortfallPercent } from './format'

describe('decision schema', () => {
  it('accepts the sample records', () => {
    for (const d of sampleDecisions) expect(() => decision.parse(d)).not.toThrow()
  })

  it('names the failed rule of a rejected proposal', () => {
    const parsed = decision.parse(sampleDecisions[1])
    expect(parsed.verdict).toBe('rejected')
    expect(parsed.failedRule).toBe('maxSlippageBps')
    expect(parsed.swap).toBeNull()
  })
})

describe('decision formatting', () => {
  it('formats basis points', () => {
    expect(formatBps(100)).toBe('1.0%')
    expect(formatBps(250)).toBe('2.5%')
    expect(formatBps(15)).toBe('0.15%')
  })

  it('computes the shortfall against the quote without floats', () => {
    expect(shortfallPercent(92_100_000n, 91_962_400n)).toBe('0.15%')
  })
})
