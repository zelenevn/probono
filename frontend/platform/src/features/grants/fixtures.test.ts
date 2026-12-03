import { describe, expect, it } from 'vitest'
import { grantDetail, grantSummary } from '../../integrations/indexer'
import { sampleGrants } from './fixtures'
import { money, percent } from './format'

describe('grant sample data', () => {
  it.each(sampleGrants.map((g) => [g.id, g] as const))(
    'grant %s matches the draft contract',
    (_, g) => {
      expect(() => grantDetail.parse(g)).not.toThrow()
      expect(() => grantSummary.parse(g)).not.toThrow()
    },
  )

  it('adds up for grant 0142', () => {
    const g = grantDetail.parse(sampleGrants.find((x) => x.id === '0142'))
    const planned = g.plan.lines.reduce((a, l) => a + l.subtotal.value, g.plan.reserve.value)
    expect(planned).toBe(g.budget.value)
    expect(g.spent.value + g.refunded.value).toBe(g.raised.value)
    expect(g.contributions.reduce((a, c) => a + c.amount.value, 0n)).toBe(g.raised.value)
    expect(g.contributions.reduce((a, c) => a + (c.refund?.value ?? 0n), 0n)).toBe(g.refunded.value)
  })
})

describe('money', () => {
  it('keeps two decimals and groups thousands', () => {
    expect(money({ value: 4_200_000n, decimals: 6, symbol: 'USDC' })).toBe('4.20')
    expect(money({ value: 1_234_500_000n, decimals: 6, symbol: 'USDC' })).toBe('1,234.50')
    expect(money({ value: 35_000n, decimals: 6, symbol: 'USDC' })).toBe('0.035')
  })
  it('computes clamped percentages', () => {
    expect(percent(425n, 500n)).toBe(85)
    expect(percent(1n, 0n)).toBe(0)
  })
})
