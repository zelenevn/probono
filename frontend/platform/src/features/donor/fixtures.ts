import type { z } from 'zod'
import { SAMPLE_DONOR } from '../decisions/fixtures'
import type { donor } from './api'

// Sample donor as the indexer would send it (wire format: amounts are integer strings
// in the smallest unit, HBAR has 8 decimals, USDC 6).

type DonorWire = z.input<typeof donor>

export { SAMPLE_DONOR }

const hbar = (value: string) => ({ value, decimals: 8, symbol: 'HBAR' })
const usdc = (value: string) => ({ value, decimals: 6, symbol: 'USDC' })

const allPass = (lab: string, labAccount: string, grantAccount: string, providers: number) =>
  [
    {
      id: 'lab',
      result: 'pass',
      detail: `${lab} resolves to ${labAccount}, the account that posted the request.`,
      reason: null,
    },
    {
      id: 'grantKey',
      result: 'pass',
      detail: `Grant account ${grantAccount} has the expected 2-of-3 key, including the published policy key.`,
      reason: null,
    },
    {
      id: 'providers',
      result: 'pass',
      detail: `${providers} of ${providers} providers in the plan are listed under providers.probono.eth.`,
      reason: null,
    },
  ] as const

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
    checkedAt: '2026-12-03T18:20:00Z',
  },
  given: usdc('270000000'),
  refunded: usdc('11220000'),
  requests: [
    {
      grantId: '0148',
      title: 'Protein structure screening for antibiotic targets',
      lab: { ensName: 'structure-lab.labs.probono.eth', account: '0.0.4846120' },
      checkedAt: '2026-12-03T16:19:50Z',
      amount: usdc('140000000'),
      outcome: 'waiting',
      checks: [
        ...allPass('structure-lab.labs.probono.eth', '0.0.4846120', '0.0.4853390', 2),
        {
          id: 'budget',
          result: 'pass',
          detail:
            'The 140.00 USDC budget equals the plan lines, and every unit price matches the live quote.',
          reason: null,
        },
        {
          id: 'mandate',
          result: 'pass',
          detail: 'Public health is in your fields. 140.00 USDC is within your 150.00 USDC cap.',
          reason: null,
        },
      ],
      decisionId: 'dec-0032',
      fundingTxId: null,
    },
    {
      grantId: '0151',
      title: 'Downscaled rainfall projections for the Sahel',
      lab: { ensName: 'climate-lab.labs.probono.eth', account: '0.0.4844501' },
      checkedAt: '2026-12-03T14:01:10Z',
      amount: usdc('120000000'),
      outcome: 'funded',
      checks: [
        ...allPass('climate-lab.labs.probono.eth', '0.0.4844501', '0.0.4852210', 3),
        {
          id: 'budget',
          result: 'pass',
          detail:
            'The 120.00 USDC budget equals the plan lines, and every unit price matches the live quote.',
          reason: null,
        },
        {
          id: 'mandate',
          result: 'pass',
          detail:
            'Climate is in your fields. 120.00 USDC is within your 150.00 USDC cap per grant.',
          reason: null,
        },
      ],
      decisionId: 'dec-0031',
      fundingTxId: '0.0.4790321-1796306710-118204551',
    },
    {
      grantId: '0149',
      title: 'Mass spectrometry peak calling for plasma proteins',
      lab: { ensName: 'proteomics-lab.labs.probono.eth', account: '0.0.4847730' },
      checkedAt: '2026-12-02T19:40:00Z',
      amount: usdc('140000000'),
      outcome: 'declined',
      checks: [
        ...allPass('proteomics-lab.labs.probono.eth', '0.0.4847730', '0.0.4853016', 2),
        {
          id: 'budget',
          result: 'pass',
          detail:
            'The 140.00 USDC budget equals the plan lines, and every unit price matches the live quote.',
          reason: null,
        },
        {
          id: 'mandate',
          result: 'fail',
          detail: 'Proteomics is not in your fields.',
          reason:
            'Your fields are Climate, Genomics and Public health. Your agent did not fund this request.',
        },
      ],
      decisionId: null,
      fundingTxId: null,
    },
    {
      grantId: '0142',
      title: 'Variant effect prediction for rare kidney disease',
      lab: { ensName: 'genomics-lab.labs.probono.eth', account: '0.0.4845212' },
      checkedAt: '2026-12-01T10:15:00Z',
      amount: usdc('150000000'),
      outcome: 'funded',
      checks: [
        ...allPass('genomics-lab.labs.probono.eth', '0.0.4845212', '0.0.4851877', 2),
        {
          id: 'budget',
          result: 'pass',
          detail:
            'The 150.00 USDC budget equals the plan lines, and every unit price matches the live quote.',
          reason: null,
        },
        {
          id: 'mandate',
          result: 'pass',
          detail: 'Genomics is in your fields. 150.00 USDC equals your cap per grant.',
          reason: null,
        },
      ],
      decisionId: null,
      fundingTxId: '0.0.4790321-1796120200-551093776',
    },
  ],
  decisions: [
    { decisionId: 'dec-0032', amount: hbar('80000000000'), verdict: 'rejected', executed: false },
    { decisionId: 'dec-0031', amount: hbar('50000000000'), verdict: 'approved', executed: true },
  ],
  updatedAt: '2026-12-03T18:20:00Z',
}
