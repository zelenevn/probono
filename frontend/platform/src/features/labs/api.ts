import { z } from 'zod'
import { ensName, hederaAccountId, isoDate } from '../../integrations/indexer'

// ---------------------------------------------------------------------------
// Lab application (Worker /api/applications). STRETCH: the Worker answers 501
// until the team approves lab sign-in, so /lab drives this from fixtures.
// Statuses follow docs/decisions/2026-12-03-frontend-stack.md.
// ---------------------------------------------------------------------------

export const applicationStatus = z.enum(['submitted', 'approved', 'name_issued', 'rejected'])

export const labApplication = z.object({
  id: z.string(),
  role: z.literal('lab'),
  status: applicationStatus,
  labName: z.string(),
  website: z.url(),
  label: z.string(),
  ensName,
  agentAccount: hederaAccountId,
  ownerAccount: hederaAccountId,
  description: z.string(),
  submittedAt: isoDate,
  approvedAt: isoDate.nullable(),
  nameIssuedAt: isoDate.nullable(),
  rejectedAt: isoDate.nullable(),
  rejectionReason: z.string().nullable(),
})

export type LabApplication = z.infer<typeof labApplication>

/** Non-secret network settings the plugin needs. Topic IDs come from the agent owners. */
export const pluginNetwork = z.object({
  hederaNetwork: z.literal('testnet'),
  requestFeedTopicId: hederaAccountId,
  receiptLogTopicId: hederaAccountId,
  ensParentName: ensName,
})

export type PluginNetwork = z.infer<typeof pluginNetwork>
