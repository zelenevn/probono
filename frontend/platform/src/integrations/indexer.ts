import { z } from 'zod'
import { env } from './env'

// Draft contract. Confirm field names and statuses with the indexer owner
// (the indexer README still lists `requested` and `funded`).

export const amount = z.object({
  value: z.string().regex(/^\d+$/).transform(BigInt),
  decimals: z.number().int().min(0),
  symbol: z.string(),
})

export const grantStatus = z.enum(['open', 'active', 'closed', 'refunded'])
export const paymentStatus = z.enum(['authorised', 'settled', 'matched', 'unmatched', 'expired'])

// Grant and payment shapes below are a draft built from the design boards.
// The indexer owner must confirm every field name, nullability and status
// before milestone 2. Amounts are integer strings in the asset's smallest unit.

const account = z.string().regex(/^\d+\.\d+\.\d+$/)
/** Mirror Node form 0.0.x-sss-nnnnnnnnn. */
const txId = z.string()
const ensParty = z.object({ ensName: z.string(), account })
/** A message on a Hedera Consensus Service topic. */
const hcsMessage = z.object({ topicId: account, sequence: z.number().int().min(1) })

const reportFile = z.object({
  url: z.url(),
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
  txId,
  /** Provider name, account and ENS block the signer recorded at payment time. */
  provider: ensParty.extend({ ensBlock: z.number().int() }),
  model: z.string(),
  calls: z.number().int().min(0),
  unitPrice: amount,
  amount,
  status: paymentStatus,
  createdAt: z.iso.datetime(),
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
  grantAccount: account,
  budget: amount,
  raised: amount,
  spent: amount,
  refunded: amount,
  donors: z.number().int().min(0),
  matchedPayments: z.number().int().min(0),
  fundingDeadline: z.iso.datetime(),
  spendingDeadline: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  report: reportFile.nullable(),
})

export const grantDetail = grantSummary.extend({
  task: z.string(),
  inputs: z.array(z.object({ name: z.string(), rows: z.number().int().min(0) })),
  openedAt: z.iso.datetime(),
  activatedAt: z.iso.datetime().nullable(),
  fundingClosedAt: z.iso.datetime().nullable(),
  plan: z.object({
    publishedAt: z.iso.datetime(),
    lines: z.array(planLine),
    reserve: amount,
  }),
  reserved: amount,
  remaining: amount,
  /** When the indexer last read this grant. */
  indexedAt: z.iso.datetime(),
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
  contributions: z.array(z.object({ donor: account, amount, refund: amount.nullable() })),
  refund: z
    .object({
      state: z.enum(['pending', 'sent']),
      amount,
      txId: txId.nullable(),
      sentAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  report: reportFile
    .extend({
      title: z.string(),
      abstract: z.string(),
      publishedAt: z.iso.datetime(),
      hcs: hcsMessage.nullable(),
    })
    .nullable(),
})

export type GrantSummary = z.infer<typeof grantSummary>
export type GrantDetail = z.infer<typeof grantDetail>
export type Payment = z.infer<typeof payment>

export class IndexerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export async function get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${env.indexerUrl}${path}`, { signal })
  if (!res.ok) throw new IndexerError(`Indexer responded ${res.status} for ${path}`, res.status)
  return schema.parse(await res.json())
}

export const indexer = {
  grants: (signal?: AbortSignal) => get('/grants', z.array(grantSummary), signal),
  grant: (id: string, signal?: AbortSignal) =>
    get(`/grants/${encodeURIComponent(id)}`, grantDetail, signal),
}
