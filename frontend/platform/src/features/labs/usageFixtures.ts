import type { z } from 'zod'
import { grantStatus } from '../grants/api'
import { sampleGrants } from '../grants/fixtures'
import type { labUsage } from './api'

// Wire format of GET /labs/:ensName/usage (amounts as strings, before Zod), for previews
// (VITE_MOCKS=1). Grant identities, statuses, amounts and dates come from the grant
// samples, so a lab's grant opens the same grant on /grants/:id.

const LAB = 'genomics-lab.labs.probono.eth'

const usdc = (value: string) => ({ value, decimals: 6, symbol: 'USDC' })

const labGrants = sampleGrants.filter((g) => g.lab.ensName === LAB)

const sum = (pick: (g: (typeof labGrants)[number]) => { value: string }) =>
  usdc(labGrants.reduce((total, g) => total + BigInt(pick(g).value), 0n).toString())

export const sampleLabUsage: z.input<typeof labUsage> = {
  lab: {
    ensName: LAB,
    name: 'Halvorsen Genomics Lab',
    account: '0.0.4823117',
    website: 'https://halvorsen-lab.example.org',
    description:
      'We study inherited kidney disease and use language models to predict the effect of rare variants in PKD1, PKD2 and COL4A5.',
    nameIssuedAt: '2025-11-21T10:05:00Z',
  },
  totals: {
    reserved: sum((g) => g.reserved),
    spent: sum((g) => g.spent),
    refunded: sum((g) => g.refunded),
  },
  grants: labGrants.map((g) => ({
    id: g.id,
    title: g.title,
    status: grantStatus.parse(g.status),
    budget: g.budget,
    raised: g.raised,
    reserved: g.reserved,
    spent: g.spent,
    refunded: g.refunded,
    fundingDeadline: g.fundingDeadline,
    spendingDeadline: g.spendingDeadline,
    reportPublishedAt: g.report?.publishedAt ?? null,
  })),
  // Splits the 425.20 USDC spent on grant 0142 across its planned providers.
  calls: [
    {
      provider: { ensName: 'inference.providers.probono.eth', account: '0.0.4827115' },
      model: 'llama-3.3-70b',
      calls: 5980,
      spent: usdc('209300000'),
    },
    {
      provider: { ensName: 'sequence.providers.probono.eth', account: '0.0.4827342' },
      model: 'deepseek-r1',
      calls: 2460,
      spent: usdc('172200000'),
    },
    {
      provider: { ensName: 'embed.providers.probono.eth', account: '0.0.4827509' },
      model: 'bge-m3',
      calls: 21850,
      spent: usdc('43700000'),
    },
  ],
}
