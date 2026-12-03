import type { z } from 'zod'
import type { LabApplication, labUsage, PluginNetwork } from './api'

// Sample data for previews (VITE_MOCKS=1) and for the "after" state on /lab while
// lab sign-in and applications wait for team approval. Hedera IDs are testnet-shaped
// but not real accounts.

const usdc = (value: string) => ({ value, decimals: 6, symbol: 'USDC' })

export const SAMPLE_OWNER_ACCOUNT = '0.0.4823001'

export const sampleApplication: LabApplication = {
  id: 'app_01JDX4K7Q2',
  role: 'lab',
  status: 'name_issued',
  labName: 'Halvorsen Genomics Lab',
  website: 'https://halvorsen-lab.example.org',
  label: 'genomics-lab',
  ensName: 'genomics-lab.labs.probono.eth',
  agentAccount: '0.0.4823117',
  ownerAccount: SAMPLE_OWNER_ACCOUNT,
  description:
    'We study inherited kidney disease. We use language models to predict the effect of rare variants in PKD1, PKD2 and COL4A5 and pick candidates for functional assays.',
  submittedAt: '2026-11-27T09:12:00Z',
  approvedAt: '2026-11-27T16:40:00Z',
  nameIssuedAt: '2026-11-28T10:05:00Z',
  rejectedAt: null,
  rejectionReason: null,
}

export const sampleRejected: LabApplication = {
  ...sampleApplication,
  status: 'rejected',
  approvedAt: null,
  nameIssuedAt: null,
  rejectedAt: '2026-11-27T15:02:00Z',
  rejectionReason: 'The agent account key does not include the owner key.',
}

// TODO(agents): confirm topic IDs and the .env format with the agent owners.
export const samplePluginNetwork: PluginNetwork = {
  hederaNetwork: 'testnet',
  requestFeedTopicId: '0.0.4822950',
  receiptLogTopicId: '0.0.4822951',
  ensParentName: 'probono.eth',
}

/** Wire format of GET /labs/:ensName/usage (amounts as strings, before Zod). */
export const sampleLabUsage: z.input<typeof labUsage> = {
  lab: {
    ensName: 'genomics-lab.labs.probono.eth',
    name: 'Halvorsen Genomics Lab',
    account: '0.0.4823117',
    website: 'https://halvorsen-lab.example.org',
    description:
      'We study inherited kidney disease and use language models to predict the effect of rare variants in PKD1, PKD2 and COL4A5.',
    nameIssuedAt: '2026-11-28T10:05:00Z',
  },
  totals: {
    reserved: usdc('2800000'),
    spent: usdc('612400000'),
    refunded: usdc('74800000'),
  },
  grants: [
    {
      id: '0163',
      title: 'Literature review of cystic kidney models',
      status: 'open',
      budget: usdc('250000000'),
      raised: usdc('120000000'),
      reserved: usdc('0'),
      spent: usdc('0'),
      refunded: usdc('0'),
      fundingDeadline: '2026-12-08T18:00:00Z',
      spendingDeadline: '2026-12-15T18:00:00Z',
      reportPublishedAt: null,
    },
    {
      id: '0151',
      title: 'Splice-site variant triage',
      status: 'active',
      budget: usdc('300000000'),
      raised: usdc('300000000'),
      reserved: usdc('2800000'),
      spent: usdc('187200000'),
      refunded: usdc('0'),
      fundingDeadline: '2026-12-01T18:00:00Z',
      spendingDeadline: '2026-12-09T18:00:00Z',
      reportPublishedAt: null,
    },
    {
      id: '0142',
      title: 'Variant effect prediction for rare kidney disease',
      status: 'closed',
      budget: usdc('500000000'),
      raised: usdc('500000000'),
      reserved: usdc('0'),
      spent: usdc('425200000'),
      refunded: usdc('74800000'),
      fundingDeadline: '2026-11-29T18:00:00Z',
      spendingDeadline: '2026-12-02T12:00:00Z',
      reportPublishedAt: '2026-12-02T16:30:00Z',
    },
  ],
  calls: [
    {
      provider: { ensName: 'inference.providers.probono.eth', account: '0.0.4822874' },
      model: 'llama-3.3-70b',
      calls: 9640,
      spent: usdc('337400000'),
    },
    {
      provider: { ensName: 'sequence.providers.probono.eth', account: '0.0.4822911' },
      model: 'deepseek-r1',
      calls: 2980,
      spent: usdc('208600000'),
    },
    {
      provider: { ensName: 'embed.providers.probono.eth', account: '0.0.4822936' },
      model: 'bge-m3',
      calls: 33200,
      spent: usdc('66400000'),
    },
  ],
}
