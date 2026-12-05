import { describe, expect, it } from 'vitest'
import type { Donation } from './donations.ts'
import { donorStanding } from './donor-standing.ts'

const mandate = { maxPerGrant: 50_000n, maxSharePercent: 50, totalBudget: 100_000n }

function gift(grantId: string, amount: bigint, status: Donation['status']): Donation {
  return {
    grantId,
    account: grantId === 'grant-aaaaaaaaaaaaaaaa' ? '0.0.9001' : '0.0.9002',
    transactionId: `0.0.7001-1796375000-00000000${amount % 10n}`,
    amount,
    lapsesAt: 1_796_375_121,
    status,
    at: '2026-12-04T12:00:00.000Z',
  }
}

describe('donorStanding', () => {
  it('counts confirmed and pending gifts as given, and ignores failed ones', () => {
    const standing = donorStanding(mandate, [
      gift('grant-aaaaaaaaaaaaaaaa', 20_000n, 'confirmed'),
      gift('grant-aaaaaaaaaaaaaaaa', 5_000n, 'pending'),
      gift('grant-bbbbbbbbbbbbbbbb', 30_000n, 'failed'),
      gift('grant-bbbbbbbbbbbbbbbb', 10_000n, 'confirmed'),
    ])
    expect(standing).toMatchObject({
      confirmed: 30_000n,
      pending: 5_000n,
      given: 35_000n,
      totalRoom: 65_000n,
    })
    expect(standing.grants).toEqual([
      {
        grantId: 'grant-aaaaaaaaaaaaaaaa',
        account: '0.0.9001',
        confirmed: 20_000n,
        pending: 5_000n,
      },
      { grantId: 'grant-bbbbbbbbbbbbbbbb', account: '0.0.9002', confirmed: 10_000n, pending: 0n },
    ])
  })

  it('never reports negative room', () => {
    const standing = donorStanding(mandate, [gift('grant-aaaaaaaaaaaaaaaa', 120_000n, 'confirmed')])
    expect(standing.totalRoom).toBe(0n)
  })

  it('reports an empty record as nothing given', () => {
    expect(donorStanding(mandate, [])).toMatchObject({ given: 0n, totalRoom: 100_000n, grants: [] })
  })
})
