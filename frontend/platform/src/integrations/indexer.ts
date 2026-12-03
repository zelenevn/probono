import { z } from 'zod'
import { env } from './env'

// Draft contract. Confirm field names and statuses with the indexer owner
// (the indexer README still lists `requested` and `funded`).

const amount = z.object({
  value: z.string().regex(/^\d+$/).transform(BigInt),
  decimals: z.number().int().min(0),
  symbol: z.string(),
})

export const grantStatus = z.enum(['open', 'active', 'closed', 'refunded'])
export const paymentStatus = z.enum(['authorised', 'settled', 'matched', 'unmatched', 'expired'])

const payment = z.object({
  txId: z.string(),
  provider: z.object({ ensName: z.string(), account: z.string() }),
  model: z.string(),
  amount,
  status: paymentStatus,
  receiptTopicSequence: z.number().int().nullable(),
  createdAt: z.iso.datetime(),
})

export const grantSummary = z.object({
  id: z.string(),
  title: z.string(),
  lab: z.object({ ensName: z.string(), account: z.string() }),
  status: grantStatus,
  budget: amount,
  raised: amount,
  spent: amount,
})

export const grantDetail = grantSummary.extend({
  task: z.string(),
  grantAccount: z.string(),
  refunded: amount,
  fundingDeadline: z.iso.datetime(),
  spendingDeadline: z.iso.datetime(),
  payments: z.array(payment),
  report: z.object({ url: z.url(), sha256: z.string() }).nullable(),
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

async function get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${env.indexerUrl}${path}`, { signal })
  if (!res.ok) throw new IndexerError(`Indexer responded ${res.status} for ${path}`, res.status)
  return schema.parse(await res.json())
}

export const indexer = {
  grants: (signal?: AbortSignal) => get('/grants', z.array(grantSummary), signal),
  grant: (id: string, signal?: AbortSignal) =>
    get(`/grants/${encodeURIComponent(id)}`, grantDetail, signal),
}
