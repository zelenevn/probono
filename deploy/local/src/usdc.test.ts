import { describe, expect, it } from 'vitest'
import { formatHbar, formatUsdc, parseUsdcText } from './usdc.ts'

describe('formatUsdc', () => {
  it.each([
    [0n, '0'],
    [1000n, '0.001'],
    [1_500_000n, '1.5'],
    [-2_000n, '-0.002'],
  ])('writes %s units as %s USDC', (units, text) => {
    expect(formatUsdc(units)).toBe(text)
  })
})

describe('parseUsdcText', () => {
  it('reads the CLI amounts back into units', () => {
    expect(parseUsdcText('0.002')).toBe(2000n)
    expect(parseUsdcText('1')).toBe(1_000_000n)
  })

  it('refuses more than six decimals', () => {
    expect(() => parseUsdcText('0.0000001')).toThrow(/USDC/)
  })
})

describe('formatHbar', () => {
  it('writes tinybars as HBAR with up to eight decimals', () => {
    expect(formatHbar(150_000_000n)).toBe('1.5')
    expect(formatHbar(-1n)).toBe('-0.00000001')
  })
})
