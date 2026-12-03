import { describe, expect, it } from 'vitest'
import { amount } from '../integrations/indexer'
import { formatAmount } from './amount'

describe('amount wire schema', () => {
  const wire = (value: string) => ({ value, decimals: 6, symbol: 'USDC' })
  it('parses integer strings into bigint', () => {
    expect(amount.parse(wire('12345678901234567890')).value).toBe(12345678901234567890n)
  })
  it.each(['', '1.5', '-1', '1e6', ' 1'])('rejects %j', (raw) => {
    expect(amount.safeParse(wire(raw)).success).toBe(false)
  })
})

describe('formatAmount', () => {
  it('groups thousands and pads to two decimals', () => {
    expect(formatAmount({ value: 1_240_500_000n, decimals: 6, symbol: 'USDC' })).toBe(
      '1,240.50 USDC',
    )
  })
  it('formats USDC with 6 decimals', () => {
    expect(formatAmount({ value: 12_345_678n, decimals: 6, symbol: 'USDC' })).toBe('12.345678 USDC')
  })
  it('formats HBAR with 8 decimals', () => {
    expect(formatAmount({ value: 150_000_000n, decimals: 8, symbol: 'HBAR' })).toBe('1.50 HBAR')
  })
  it('keeps precision beyond Number.MAX_SAFE_INTEGER', () => {
    expect(formatAmount({ value: 9_007_199_254_740_993n, decimals: 6, symbol: 'USDC' })).toBe(
      '9,007,199,254.740993 USDC',
    )
  })
})
