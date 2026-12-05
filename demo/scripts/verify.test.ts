import { describe, expect, it } from 'vitest'
import { type Check, type GiftFacts, giftOk, passedAll } from './verify.ts'

const DONOR = '0.0.22'

const gift = (overrides: Partial<GiftFacts> = {}): GiftFacts => ({
  result: 'SUCCESS',
  payer: DONOR,
  donor: DONOR,
  giftTime: '1796471090.000000002',
  swapTime: '1796471080.000000001',
  amount: 21_000n,
  budget: 21_000n,
  fromDonor: [-21_000n],
  toGrant: [21_000n],
  ...overrides,
})

describe('verifyDonorAgent', () => {
  it('fails the gift-after-swap check when the swap has no consensus time', () => {
    expect(giftOk(gift())).toBe(true)
    expect(giftOk(gift({ swapTime: undefined }))).toBe(false)
    expect(giftOk(gift({ giftTime: undefined }))).toBe(false)
  })

  it('does not pass when any one check fails', () => {
    const check = (ok: boolean): Check => ({ name: 'a check', ok, detail: '' })
    expect(passedAll([check(true), check(true)])).toBe(true)
    expect(passedAll([check(true), check(false), check(true)])).toBe(false)
  })
})
