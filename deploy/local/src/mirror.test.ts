import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { type MirrorTransaction, sameTransaction, usdcCredit } from './mirror.ts'

describe('sameTransaction', () => {
  it('matches the Mirror Node form with the SDK form of one transaction', () => {
    expect(
      sameTransaction('0.0.7162784-1796402565-037310203', '0.0.7162784@1796402565.37310203'),
    ).toBe(true)
  })

  it('tells two transactions apart', () => {
    expect(sameTransaction('0.0.1-1-1', '0.0.1-1-2')).toBe(false)
  })
})

describe('usdcCredit', () => {
  const transaction = {
    token_transfers: [
      { account: '0.0.13', amount: 1000, token_id: config.usdc.tokenId },
      { account: '0.0.11', amount: -1000, token_id: config.usdc.tokenId },
      { account: '0.0.13', amount: 5, token_id: '0.0.999' },
    ],
  } as MirrorTransaction

  it('sums what one account received in USDC, ignoring other tokens', () => {
    expect(usdcCredit(transaction, '0.0.13')).toBe(1000n)
    expect(usdcCredit(transaction, '0.0.11')).toBe(-1000n)
    expect(usdcCredit(transaction, '0.0.99')).toBe(0n)
  })
})
