import { describe, expect, it } from 'vitest'
import { decision } from './api'
import { approvedDecision, rejectedDecision, sampleDecisions } from './fixtures'
import { formatBps, percentOf, shortfallPercent } from './format'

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

  const rejects = (record: unknown, path: string) => {
    const result = decision.safeParse(record)
    expect(result.success).toBe(false)
    expect(result.error?.issues.map((i) => i.path.join('.'))).toContain(path)
  }

  it('rejects an approved decision that names a failed rule', () => {
    rejects({ ...approvedDecision, failedRule: 'maxSlippageBps' }, 'failedRule')
  })

  it('rejects a rejected decision without a failed rule', () => {
    rejects({ ...rejectedDecision, failedRule: null }, 'failedRule')
  })

  it('rejects a failed rule that no failing rule result backs', () => {
    rejects({ ...rejectedDecision, failedRule: 'maxSwapHbar' }, 'failedRule')
  })

  it('rejects a rejected decision with an executed swap', () => {
    rejects({ ...rejectedDecision, swap: approvedDecision.swap }, 'swap')
  })

  it('rejects a swap that returned less than its minimum out', () => {
    const swap = approvedDecision.swap
    if (!swap) throw new Error('the approved sample has a swap')
    rejects(
      { ...approvedDecision, swap: { ...swap, usdcOut: { ...swap.minOut, value: '91178999' } } },
      'swap.usdcOut',
    )
  })

  it('rejects a minimum out in a different asset than the output', () => {
    const swap = approvedDecision.swap
    if (!swap) throw new Error('the approved sample has a swap')
    rejects(
      { ...approvedDecision, swap: { ...swap, minOut: { ...swap.minOut, decimals: 8 } } },
      'swap.minOut',
    )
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

  it('computes percentages on bigints, truncated, and 0 for an empty whole', () => {
    expect(percentOf(270_000_000n, 1_000_000_000n)).toBe(27)
    expect(percentOf(1n, 3n)).toBe(33.3)
    expect(percentOf(1n, 0n)).toBe(0)
  })
})
