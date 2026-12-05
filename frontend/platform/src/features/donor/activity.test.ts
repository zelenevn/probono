import { describe, expect, it } from 'vitest'
import type { TreasuryDecision, TreasuryMessage } from '../decisions/messages'
import type { FeedMessage, GrantFunding, GrantRequest } from '../grants/messages'
import { deriveDonorActivity, totalGiven } from './activity'
import { SAMPLE_DONOR } from './fixtures'
import { sampleDonorActivity } from './sample'

const DONOR = 'fund.donors.probono.eth'
const AGENT = '0.0.5001'
const OTHER = '0.0.6002'
const ALL_PASS = { labName: true, accountKey: true, providers: true, budget: true, mandate: true }

let seq = 0
const at = (payer: string | null) => {
  seq += 1
  return {
    topicId: '0.0.11726411',
    sequence: seq,
    consensusTimestamp: `${1764770000 + seq}.000000000`,
    consensusAt: (1764770000 + seq) * 1000,
    payer,
  }
}

const funding = (
  payer: string | null,
  over: Partial<GrantFunding> = {},
): FeedMessage<GrantFunding> => ({
  ...at(payer),
  body: {
    v: 1,
    type: 'grant.funding',
    grantId: 'grant-aaaa',
    donor: DONOR,
    amount: '5000000',
    txId: `${AGENT}-1764770000-000000001`,
    checks: ALL_PASS,
    ...over,
  },
})

const request = {
  ...at('0.0.7001'),
  body: { grantId: 'grant-aaaa', title: 'Kidney variants', lab: 'kid.labs.probono.eth' },
} as unknown as FeedMessage<GrantRequest>

const decision = (payer: string, decisionId: string, policyHash: string) =>
  ({
    ...at(payer),
    body: { decisionId, donor: DONOR, policyHash, verdict: 'approved' },
  }) as unknown as TreasuryMessage<TreasuryDecision>

const accounts = new Map([[DONOR, AGENT]])

describe('deriveDonorActivity', () => {
  it("keeps only messages paid by the account in the donor's name", () => {
    const a = deriveDonorActivity({
      donor: DONOR,
      accounts,
      fundings: [
        funding(AGENT),
        funding(OTHER, { txId: `${OTHER}-1764770000-000000002` }),
        funding(null, { txId: `${AGENT}-1764770000-000000003` }),
      ],
      requests: [request],
      decisions: [],
    })
    expect(a.account).toBe(AGENT)
    expect(a.fundings).toHaveLength(1)
    expect(a.foreign).toBe(2)
    expect(a.fundings[0]).toMatchObject({
      grantId: 'grant-aaaa',
      title: 'Kidney variants',
      amount: 5000000n,
      paidByDonor: true,
    })
  })

  it('records all five checks in order, failures included', () => {
    const a = deriveDonorActivity({
      donor: DONOR,
      accounts,
      fundings: [funding(AGENT, { checks: { ...ALL_PASS, mandate: false } })],
      requests: [],
      decisions: [],
    })
    const checks = a.fundings[0]?.checks ?? []
    expect(checks.map((c) => c.id)).toEqual([
      'labName',
      'accountKey',
      'providers',
      'budget',
      'mandate',
    ])
    expect(checks.at(-1)?.result).toBe('fail')
    expect(a.fundings[0]?.title).toBeNull()
  })

  it("ignores other donors' messages and counts one row per transfer", () => {
    const a = deriveDonorActivity({
      donor: DONOR,
      accounts,
      fundings: [
        funding(AGENT),
        funding(AGENT),
        funding(AGENT, { donor: 'else.donors.probono.eth' }),
        funding(AGENT, { txId: `${OTHER}-1764770000-000000009`, amount: '1' }),
      ],
      requests: [],
      decisions: [],
    })
    expect(a.fundings).toHaveLength(2)
    expect(a.foreign).toBe(0)
    expect(totalGiven(a)).toBe(5000001n)
    // Newest first; a transfer paid by another account is flagged, not hidden.
    expect(a.fundings[0]?.paidByDonor).toBe(false)
  })

  it('takes the policy hash from the newest verified decision', () => {
    const a = deriveDonorActivity({
      donor: DONOR,
      accounts,
      fundings: [],
      requests: [],
      decisions: [
        decision(AGENT, 'dec-1', 'a'.repeat(64)),
        decision(AGENT, 'dec-2', 'b'.repeat(64)),
        decision(OTHER, 'dec-3', 'c'.repeat(64)),
      ],
    })
    expect(a.policyHash).toBe('b'.repeat(64))
    expect(a.policyHashes).toBe(2)
    expect(a.decisions.map((d) => d.decisionId)).toEqual(['dec-2', 'dec-1'])
    expect(a.foreign).toBe(1)
  })

  it('counts nothing for a name without a hedera.account or outside donors', () => {
    const unresolved = deriveDonorActivity({
      donor: DONOR,
      accounts: new Map([[DONOR, null]]),
      fundings: [funding(AGENT)],
      requests: [],
      decisions: [],
    })
    expect(unresolved).toMatchObject({ account: null, problem: 'unresolved', fundings: [] })
    const outside = deriveDonorActivity({
      donor: 'fund.labs.probono.eth',
      accounts,
      fundings: [],
      requests: [],
      decisions: [],
    })
    expect(outside.problem).toBe('not-under-donors')
  })
})

describe('sample donor activity', () => {
  it('runs the samples through the payer check', () => {
    const a = sampleDonorActivity()
    expect(a.donor).toBe(SAMPLE_DONOR)
    expect(a.fundings.length).toBeGreaterThan(0)
    expect(a.foreign).toBe(1)
    expect(a.policyHash).toMatch(/^[0-9a-f]{64}$/)
  })
})
