import { MOCK_ACCOUNT } from '../../shared/wallet/mockDriver'
import type { LabApplication, PluginNetwork } from './api'

// Sample data for the walkable /lab flow in previews (VITE_MOCKS=1). Live mode never shows
// it. Hedera IDs are testnet-shaped but not real accounts. Usage samples live in
// ./usageFixtures.ts so the grant samples stay out of the /lab bundle.

/** The sample wallet's account (VITE_MOCKS=1). */
export const SAMPLE_OWNER_ACCOUNT = MOCK_ACCOUNT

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
  submittedAt: '2025-11-20T09:12:00Z',
  approvedAt: '2025-11-20T16:40:00Z',
  nameIssuedAt: '2025-11-21T10:05:00Z',
  rejectedAt: null,
  rejectionReason: null,
}

// TODO(agents): confirm topic IDs and the .env format with the agent owners.
export const samplePluginNetwork: PluginNetwork = {
  hederaNetwork: 'testnet',
  requestFeedTopicId: '0.0.4822950',
  receiptLogTopicId: '0.0.4822951',
  ensParentName: 'probono.eth',
}
