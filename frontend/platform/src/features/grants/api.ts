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

export const grantStatus = z.enum(['open', 'active', 'closed', 'expired'])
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
  /** Unknown for a live grant.result, which carries only the link and the hash. */
  mediaType: z.string().nullable(),
  sizeBytes: z.number().int().min(0).nullable(),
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
  provider: ensParty.extend({ ensBlock: z.number().int().nullable() }),
  /** Null until a receipt says which model was called. */
  model: z.string().nullable(),
  calls: z.number().int().min(0).nullable(),
  unitPrice: amount.nullable(),
  amount,
  status: paymentStatus,
  createdAt: isoDate,
  receipt,
  /** The policy signer's approval of this payment on the receipt log. */
  decision: hcsMessage.nullable().optional(),
})

const planLine = z.object({
  /**
   * The provider's current ENS records. `account` is null and `status` is `unresolved` when the
   * name has no hedera.account.
   */
  provider: z.object({
    ensName,
    account: hederaAccountId.nullable(),
    status: z.enum(['active', 'delisted', 'unknown', 'unresolved']).optional(),
  }),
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
  /** Research field; live requests do not carry one. */
  field: z.string().nullable(),
  /** Sample data replayed in previews, listed after live grants and badged. */
  sample: z.boolean().optional(),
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
  /** Problems found while deriving a live grant, such as a broken money invariant. */
  warnings: z.array(z.string()).optional(),
})

export const grantDetail = grantSummary.extend({
  /** Task text; live grants link their spec instead. */
  task: z.string().nullable(),
  spec: z.object({ uri: z.string(), sha256: z.string() }).nullable().optional(),
  /** Live only: the lab's authorship check. An unverified request is shown, but not as a grant. */
  verification: z
    .object({ verified: z.boolean(), reason: z.string().nullable() })
    .nullable()
    .optional(),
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
  contributions: z.array(
    z.object({
      donor: hederaAccountId,
      amount,
      refund: amount.nullable(),
      /** Live: the part above the budget, or sent after funding closed. */
      excess: amount.nullable().optional(),
      donorName: ensName.nullable().optional(),
      /** Live: the USDC credits behind this row. */
      txIds: z.array(hederaTxId).optional(),
    }),
  ),
  /** Live: contributions above the budget or after funding closed; they go back to donors. */
  excess: amount.optional(),
  /** Live: refund transfers back to donors, oldest first. */
  refunds: z
    .array(
      z.object({
        txId: hederaTxId,
        to: hederaAccountId,
        amount,
        at: isoDate,
        /** The transfer's memo; the signer's returns carry `probono:return:<kind>:<grantId>`. */
        memo: z.string().nullable().optional(),
      }),
    )
    .optional(),
  /** Live: HCS messages that make up the grant's public record. */
  records: z
    .array(
      z.object({
        label: z.string(),
        topicId: hederaAccountId,
        sequence: z.number().int(),
        at: isoDate,
        /** The message's consensus timestamp: HashScan opens its transaction by it. */
        consensusTimestamp: z.string().optional(),
      }),
    )
    .optional(),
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
      title: z.string().nullable(),
      abstract: z.string().nullable(),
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
