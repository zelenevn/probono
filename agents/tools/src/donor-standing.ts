import type { Donation } from './donations.ts'
import type { Mandate } from './mandate.ts'

export type GrantGiving = { grantId: string; account: string; confirmed: bigint; pending: bigint }

export type DonorStanding = {
  mandate: Mandate
  confirmed: bigint
  pending: bigint
  given: bigint
  totalRoom: bigint
  grants: GrantGiving[]
}

function sumOf(donations: Donation[], status: Donation['status']): bigint {
  return donations
    .filter((donation) => donation.status === status)
    .reduce((total, donation) => total + donation.amount, 0n)
}

function byGrant(donations: Donation[]): GrantGiving[] {
  const grantIds = [...new Set(donations.map((donation) => donation.grantId))]
  return grantIds.map((grantId) => {
    const gifts = donations.filter((donation) => donation.grantId === grantId)
    return {
      grantId,
      account: gifts[0]?.account ?? '',
      confirmed: sumOf(gifts, 'confirmed'),
      pending: sumOf(gifts, 'pending'),
    }
  })
}

export function donorStanding(mandate: Mandate, donations: Donation[]): DonorStanding {
  const confirmed = sumOf(donations, 'confirmed')
  const pending = sumOf(donations, 'pending')
  const given = confirmed + pending
  return {
    mandate,
    confirmed,
    pending,
    given,
    totalRoom: mandate.totalBudget > given ? mandate.totalBudget - given : 0n,
    grants: byGrant(donations),
  }
}
