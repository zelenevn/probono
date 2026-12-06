import { sampleAt } from '../../shared/sampleTime'
import { sampleDecisions } from '../decisions/fixtures'
import type { TreasuryDecision, TreasuryMessage } from '../decisions/messages'
import { sampleGrants } from '../grants/fixtures'
import type { FeedMessage, GrantFunding, GrantRequest } from '../grants/messages'
import { type DonorActivity, deriveDonorActivity } from './activity'
import { SAMPLE_DONOR, sampleDonor } from './fixtures'

// VITE_MOCKS=1 only: the sample donor's activity as feed messages, run through the same
// derivation as live data. One extra funding message names the donor from another account, so
// the payer check is visible in previews.

const TOPIC = '0.0.11726411'
export const SAMPLE_AGENT_ACCOUNT = sampleDonor.agentAccount

const meta = (sequence: number, at: string, payer: string) => ({
  topicId: TOPIC,
  sequence,
  consensusTimestamp: `${Math.floor(Date.parse(at) / 1000)}.000000000`,
  consensusAt: Date.parse(at),
  payer,
})

export function sampleDonorActivity(): DonorActivity {
  const fundings: FeedMessage<GrantFunding>[] = sampleDonor.requests
    .filter((r) => r.outcome === 'funded' && r.fundingTxId)
    .map((r, i) => ({
      ...meta(100 + i, r.checkedAt, SAMPLE_AGENT_ACCOUNT),
      body: {
        v: 1,
        type: 'grant.funding',
        grantId: r.grantId,
        donor: SAMPLE_DONOR,
        amount: r.amount.value,
        txId: r.fundingTxId as string,
        checks: {
          labName: true,
          accountKey: true,
          providers: true,
          budget: true,
          mandate: r.checks.find((c) => c.id === 'mandate')?.result === 'pass',
        },
      },
    }))
  // Posted from an account that is not the donor's: ignored by the payer check.
  fundings.push({
    ...meta(140, sampleAt('2025-12-03T17:00:00Z'), '0.0.9999999'),
    body: {
      v: 1,
      type: 'grant.funding',
      grantId: '0153',
      donor: SAMPLE_DONOR,
      amount: '140000000',
      txId: '0.0.9999999-1764781200-000000001',
      checks: { labName: true, accountKey: true, providers: true, budget: true, mandate: true },
    },
  })
  const requests = sampleGrants.map(
    (g, i) =>
      ({
        ...meta(10 + i, sampleAt('2025-11-30T10:00:00Z'), g.lab.account),
        body: { grantId: g.id, title: g.title, lab: g.lab.ensName },
      }) as unknown as FeedMessage<GrantRequest>,
  )
  const decisions = sampleDecisions.map(
    (d, i) =>
      ({
        ...meta(120 + i, d.proposedAt, SAMPLE_AGENT_ACCOUNT),
        body: {
          decisionId: d.decisionId,
          donor: d.donor,
          policyHash: d.policyHash.replace(/^0x/, ''),
          verdict: d.verdict,
        },
      }) as unknown as TreasuryMessage<TreasuryDecision>,
  )
  return deriveDonorActivity({
    donor: SAMPLE_DONOR,
    accounts: new Map([[SAMPLE_DONOR, SAMPLE_AGENT_ACCOUNT]]),
    fundings,
    requests,
    decisions,
  })
}
