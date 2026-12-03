import { z } from 'zod'
import { amount, ensName, get, hederaAccountId, isoDate } from '../../integrations/indexer'
import { grantStatus } from '../grants/api'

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

// ---------------------------------------------------------------------------
// Lab usage: GET {indexerUrl}/labs/:ensName/usage
// DRAFT. The indexer owner must confirm the path and field names (the README
// lists it as `/labs/:ensName/usage` or a filter on `/grants`). Totals come
// from the indexer; the platform does not add up payments itself.
// ---------------------------------------------------------------------------

const labUsageGrant = z.object({
  id: z.string(),
  title: z.string(),
  status: grantStatus,
  budget: amount,
  raised: amount,
  reserved: amount,
  spent: amount,
  refunded: amount,
  fundingDeadline: isoDate,
  spendingDeadline: isoDate,
  reportPublishedAt: isoDate.nullable(),
})

const labUsageCalls = z.object({
  provider: z.object({ ensName, account: hederaAccountId }),
  model: z.string(),
  calls: z.number().int().min(0),
  spent: amount,
})

export const labUsage = z.object({
  lab: z.object({
    ensName,
    name: z.string(),
    account: hederaAccountId,
    website: z.url().nullable(),
    description: z.string().nullable(),
    nameIssuedAt: isoDate.nullable(),
  }),
  totals: z.object({ reserved: amount, spent: amount, refunded: amount }),
  grants: z.array(labUsageGrant),
  calls: z.array(labUsageCalls),
})

export type LabUsage = z.infer<typeof labUsage>
export type LabUsageGrant = z.infer<typeof labUsageGrant>
export type LabUsageCalls = z.infer<typeof labUsageCalls>

export const fetchLabUsage = (ensName: string, signal?: AbortSignal) =>
  get(`/labs/${encodeURIComponent(ensName)}/usage`, labUsage, signal)
