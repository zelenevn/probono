import { z } from 'zod'
import {
  amount,
  ensName,
  get,
  hederaAccountId,
  hederaTxId,
  isoDate,
} from '../../integrations/indexer'

// Draft contract. Confirm field names and statuses with the indexer owner
// (the indexer README still lists `requested` and `funded`).

export const grantStatus = z.enum(['open', 'active', 'closed', 'refunded'])
export const paymentStatus = z.enum(['authorised', 'settled', 'matched', 'unmatched', 'expired'])

// Grant and payment shapes below are a draft built from the design boards.
// The indexer owner must confirm every field name, nullability and status
// before milestone 2. Amounts are integer strings in the asset's smallest unit.

const ensParty = z.object({ ensName, account: hederaAccountId })
/** A message on a Hedera Consensus Service topic. */
const hcsMessage = z.object({ topicId: hederaAccountId, sequence: z.number().int().min(1) })

/** An http(s) URL, or a path on the platform's own origin (the sample report in previews). */
const fileUrl = z.union([z.url({ protocol: /^https?$/ }), z.string().regex(/^\/(?!\/)/)])

const reportFile = z.object({
  url: fileUrl,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mediaType: z.string(),
  sizeBytes: z.number().int().min(0),
})

const receipt = z.object({
  // pending: payment seen, no receipt yet; recorded: receipt on HCS; missing: deadline passed without one.
  state: z.enum(['pending', 'recorded', 'missing']),
  sha256: z.string().nullable(),
  hcs: hcsMessage.nullable(),
})

const payment = z.object({
  /** Normalised to the Mirror Node form. */
  txId: hederaTxId,
  /** Provider name, account and ENS block the signer recorded at payment time. */
  provider: ensParty.extend({ ensBlock: z.number().int() }),
  model: z.string(),
  calls: z.number().int().min(0),
  unitPrice: amount,
  amount,
  status: paymentStatus,
  createdAt: isoDate,
  receipt,
})

const planLine = z.object({
  provider: ensParty,
  model: z.string(),
  unitPrice: amount,
  calls: z.number().int().min(0),
  subtotal: amount,
})

export const grantSummary = z.object({
  id: z.string(),
  title: z.string(),
  /** One or two sentences for the list card. */
  summary: z.string(),
  field: z.string(),
  lab: ensParty,
  status: grantStatus,
  grantAccount: hederaAccountId,
  budget: amount,
  raised: amount,
  spent: amount,
  refunded: amount,
  donors: z.number().int().min(0),
  matchedPayments: z.number().int().min(0),
  fundingDeadline: isoDate,
  spendingDeadline: isoDate,
  closedAt: isoDate.nullable(),
  report: reportFile.nullable(),
})

export const grantDetail = grantSummary.extend({
  task: z.string(),
  inputs: z.array(z.object({ name: z.string(), rows: z.number().int().min(0) })),
  openedAt: isoDate,
  activatedAt: isoDate.nullable(),
  fundingClosedAt: isoDate.nullable(),
  plan: z.object({
    publishedAt: isoDate,
    lines: z.array(planLine),
    reserve: amount,
  }),
  reserved: amount,
  remaining: amount,
  /** When the indexer last read this grant. */
  indexedAt: isoDate,
  paymentCounts: z.object({
    total: z.number().int().min(0),
    authorised: z.number().int().min(0),
    settled: z.number().int().min(0),
    matched: z.number().int().min(0),
    unmatched: z.number().int().min(0),
    expired: z.number().int().min(0),
  }),
  /** Newest first. May be a page of the full list; see paymentCounts.total. */
  payments: z.array(payment),
  contributions: z.array(z.object({ donor: hederaAccountId, amount, refund: amount.nullable() })),
  refund: z
    .object({
      state: z.enum(['pending', 'sent']),
      amount,
      txId: hederaTxId.nullable(),
      sentAt: isoDate.nullable(),
    })
    .nullable(),
  report: reportFile
    .extend({
      title: z.string(),
      abstract: z.string(),
      publishedAt: isoDate,
      hcs: hcsMessage.nullable(),
    })
    .nullable(),
})

export type GrantSummary = z.infer<typeof grantSummary>
export type GrantDetail = z.infer<typeof grantDetail>
export type Payment = z.infer<typeof payment>
export const fetchGrants = (signal?: AbortSignal) => get('/grants', z.array(grantSummary), signal)
export const fetchGrant = (id: string, signal?: AbortSignal) =>
  get(`/grants/${encodeURIComponent(id)}`, grantDetail, signal)
