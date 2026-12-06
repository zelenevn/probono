import type { z } from 'zod'
import { formatMoney } from '../../shared/amount'
import { sampleAt } from '../../shared/sampleTime'
import { SAMPLE_DONOR } from '../decisions/fixtures'
import { sampleGrants } from '../grants/fixtures'
import type { donor } from './api'

// Sample donor as the indexer would send it (wire format: amounts are integer strings
// in the smallest unit, HBAR has 8 decimals, USDC 6).

type DonorWire = z.input<typeof donor>
type RequestWire = DonorWire['requests'][number]
type CheckWire = RequestWire['checks'][number]

export { SAMPLE_DONOR }

const hbar = (value: string) => ({ value, decimals: 8, symbol: 'HBAR' })
const usdc = (value: string) => ({ value, decimals: 6, symbol: 'USDC' })

/** Title, lab and grant account come from the canonical sample grant list. */
function grant(id: string) {
  const g = sampleGrants.find((x) => x.id === id)
  if (!g) throw new Error(`Sample grant ${id} is missing from grants/fixtures.ts`)
  return { grantId: g.id, title: g.title, lab: g.lab, grantAccount: g.grantAccount }
}

const checksFor = (
  g: ReturnType<typeof grant>,
  providers: number,
  budget: string,
  mandate: Omit<CheckWire, 'id'>,
): CheckWire[] => [
  {
    id: 'lab',
    result: 'pass',
    detail: `${g.lab.ensName} resolves to ${g.lab.account}, the account that posted the request.`,
    reason: null,
  },
  {
    id: 'grantKey',
    result: 'pass',
    detail: `Grant account ${g.grantAccount} has the expected 2-of-3 key, including the published policy key.`,
    reason: null,
  },
  {
    id: 'providers',
    result: 'pass',
    detail: `${providers} of ${providers} providers in the plan are listed under providers.probono.eth.`,
    reason: null,
  },
  {
    id: 'budget',
    result: 'pass',
    detail: `The ${budget} USDC request equals the plan lines, and every unit price matches the live quote.`,
    reason: null,
  },
  { id: 'mandate', ...mandate },
]

const request = (
  id: string,
  r: Omit<RequestWire, 'grantId' | 'title' | 'lab' | 'checks'> & {
    providers: number
    mandate: Omit<CheckWire, 'id'>
  },
): RequestWire => {
  const g = grant(id)
  const { providers, mandate, ...rest } = r
  const display = formatMoney({ value: BigInt(rest.amount.value), decimals: rest.amount.decimals })
  return {
    grantId: g.grantId,
    title: g.title,
    lab: g.lab,
    ...rest,
    checks: checksFor(g, providers, display, mandate),
  }
}

export const sampleDonor: DonorWire = {
  ensName: SAMPLE_DONOR,
  agentAccount: '0.0.4790321',
  mandate: {
    researchFields: ['climate', 'genomics', 'public-health'],
    capPerGrant: usdc('150000000'),
    totalBudget: usdc('1000000000'),
    policy: {
      maxSwapHbar: hbar('100000000000'),
      maxDailyHbar: hbar('200000000000'),
      maxSlippageBps: 100,
      maxDeviationBps: 200,
      maxQuoteAgeSec: 60,
      minReserveHbar: hbar('5000000000'),
      onlyForVerifiedGrants: true,
    },
  },
  balances: {
    hbar: hbar('124050000000'),
    usdc: usdc('30120000'),
    checkedAt: sampleAt('2025-12-03T18:20:00Z'),
  },
  given: usdc('270000000'),
  refunded: usdc('11220000'),
  requests: [
    request('0156', {
      checkedAt: sampleAt('2025-12-03T16:19:50Z'),
      amount: usdc('140000000'),
      outcome: 'waiting',
      providers: 2,
      mandate: {
        result: 'pass',
        detail: 'Public health is in your fields. 140.00 USDC is within your 150.00 USDC cap.',
        reason: null,
      },
      decisionId: 'dec-0032',
      fundingTxId: null,
    }),
    request('0151', {
      checkedAt: sampleAt('2025-12-03T14:01:10Z'),
      amount: usdc('100000000'),
      outcome: 'funded',
      providers: 3,
      mandate: {
        result: 'pass',
        detail: 'Climate is in your fields. 100.00 USDC is within your 150.00 USDC cap per grant.',
        reason: null,
      },
      decisionId: 'dec-0031',
      fundingTxId: '0.0.4790321-1764770710-118204551',
    }),
    request('0153', {
      checkedAt: sampleAt('2025-12-02T19:40:00Z'),
      amount: usdc('140000000'),
      outcome: 'declined',
      providers: 2,
      mandate: {
        result: 'fail',
        detail: 'Neuroscience is not in your fields.',
        reason:
          'Your fields are Climate, Genomics and Public health. Your agent did not fund this request.',
      },
      decisionId: null,
      fundingTxId: null,
    }),
    request('0142', {
      checkedAt: sampleAt('2025-12-01T10:15:00Z'),
      amount: usdc('150000000'),
      outcome: 'funded',
      providers: 2,
      mandate: {
        result: 'pass',
        detail: 'Genomics is in your fields. 150.00 USDC equals your cap per grant.',
        reason: null,
      },
      decisionId: null,
      fundingTxId: '0.0.4790321-1764584200-551093776',
    }),
  ],
  decisions: [
    { decisionId: 'dec-0032', amount: hbar('80000000000'), verdict: 'rejected', executed: false },
    { decisionId: 'dec-0031', amount: hbar('50000000000'), verdict: 'approved', executed: true },
  ],
  updatedAt: sampleAt('2025-12-03T18:20:00Z'),
}
