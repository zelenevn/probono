import { z } from 'zod'
import { ServiceError, serviceJson } from '../../integrations/platform'

/**
 * The policy signer's GET /grants/{id} (backend/policy-signer README, "GrantView"): the grant's
 * state and money as the signer derives them from the ledger. Only the fields the lab page reads
 * are validated; amounts are decimal strings in USDC's smallest unit.
 */

const units = z.string().regex(/^\d+$/)
const account = z.string().regex(/^0\.0\.\d+$/)

export const signerState = z.enum(['awaiting_request', 'open', 'active', 'closed', 'expired'])
export type SignerState = z.infer<typeof signerState>

const debit = z.object({
  transactionId: z.string(),
  consensusTimestamp: z.string(),
  amount: units,
  payer: z.string(),
  credited: z.array(z.string()),
})

export const signerGrant = z.object({
  grantId: z.string(),
  account,
  state: signerState,
  terms: z
    .object({
      budget: units,
      fundBy: z.number(),
      spendBy: z.number(),
      lab: z.string(),
      title: z.string(),
      plan: z.array(
        z.object({
          provider: z.string(),
          model: z.string(),
          calls: z.number().int(),
          unitPrice: units,
        }),
      ),
    })
    .nullable(),
  received: units,
  accepted: units,
  spent: units,
  refunded: units,
  balance: units,
  contributions: z.array(z.object({ transactionId: z.string(), amount: units })),
  payments: z.array(debit),
  refunds: z.array(debit),
})
export type SignerGrant = z.infer<typeof signerGrant>

/** The signer's view of one grant; null when the signer did not open it (404 unknown_grant). */
export async function fetchSignerGrant(
  signerUrl: string,
  grantId: string,
  signal?: AbortSignal,
): Promise<SignerGrant | null> {
  try {
    return await serviceJson(
      `${signerUrl.replace(/\/$/, '')}/grants/${encodeURIComponent(grantId)}`,
      signerGrant,
      { signal },
    )
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return null
    throw err
  }
}
