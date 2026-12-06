import { z } from 'zod'
import { isHederaTxId, toMirrorTxId } from '../shared/txid'
import { env } from './env'

// Transport for the indexer and the wire schemas shared by more than one feature.
// Feature-specific response shapes live in features/<name>/api.ts.

/** Amount as the indexer sends it: an integer string in the asset's smallest unit. */
export const amount = z.object({
  value: z.string().regex(/^\d+$/).transform(BigInt),
  decimals: z.number().int().min(0),
  symbol: z.string(),
})

/** Hedera entity ID (account or topic), such as 0.0.4823117. */
export const hederaAccountId = z.string().regex(/^\d+\.\d+\.\d+$/)

/**
 * Hedera transaction ID in either SDK (0.0.x@sss.nnn) or Mirror Node (0.0.x-sss-nnn) form,
 * normalised to the Mirror Node form.
 */
export const hederaTxId = z
  .string()
  .refine(isHederaTxId, 'Invalid Hedera transaction ID')
  .transform(toMirrorTxId)

/** ENS name: lowercase labels separated by dots, ending in .eth. */
export const ensName = z.string().regex(/^(?:[a-z0-9-]+\.)+eth$/)

/** ISO 8601 date-time. */
export const isoDate = z.iso.datetime()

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
  if (!res.ok) throw new IndexerError(`The service answered ${res.status}.`, res.status)
  const parsed = schema.safeParse(await res.json())
  if (parsed.success) return parsed.data
  // The schema's own message is a JSON dump: keep it for the console, not the page.
  console.warn(`Unexpected answer from ${path}`, parsed.error)
  throw new IndexerError('The service sent an answer this page cannot read.')
}
