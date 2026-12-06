import { z } from 'zod'
import { mirrorGet } from '../grants/source'

const record = z.object({
  transactions: z.array(
    z.object({ result: z.string(), entity_id: z.string().nullish(), name: z.string().nullish() }),
  ),
})

/**
 * The account an AccountCreate made, from its Mirror Node record (`entity_id`). Null while the
 * record is not there yet; throws when the transaction failed.
 */
export async function createdAccount(
  transactionId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const body = await mirrorGet(`/api/v1/transactions/${transactionId}`, record, signal)
  const tx = body?.transactions[0]
  if (!tx) return null
  if (tx.result !== 'SUCCESS')
    throw new Error(`The account creation failed on Hedera: ${tx.result}.`)
  return tx.entity_id ?? null
}
