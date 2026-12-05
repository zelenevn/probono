import { describe, expect, it } from 'vitest'
import { spentBetween } from './costs.ts'

describe('spentBetween', () => {
  it('reports what left the operator, in HBAR and USDC, as positive amounts', () => {
    const spent = spentBetween(
      { hbar: 1_000_00000000n, usdc: 30_000_000n },
      { hbar: 985_00000000n, usdc: 29_992_000n },
    )
    expect(spent).toEqual({ hbar: 15_00000000n, usdc: 8_000n })
  })

  it('reports what came back as negative amounts', () => {
    expect(spentBetween({ hbar: 1n, usdc: 1n }, { hbar: 3n, usdc: 2n })).toEqual({
      hbar: -2n,
      usdc: -1n,
    })
  })
})
