import { z } from 'zod'
import { ServiceError, serviceJson } from './platform'

/**
 * The policy signer's GET /grants/{id} (backend/policy-signer `grantView`): the grant's state and
 * money as the signer derives them from the ledger. Only the fields the pages read are validated;
 * amounts are decimal strings in USDC's smallest unit. One schema for every page, so a change on
 * the signer is made here once.
 */

const units = z.string().regex(/^\d+$/)
const account = z.string().regex(/^0\.0\.\d+$/)

export const GRANT_STATES = ['awaiting_request', 'open', 'active', 'closed', 'expired'] as const
export type SignerState = (typeof GRANT_STATES)[number]

const debit = z.looseObject({
  transactionId: z.string(),
  consensusTimestamp: z.string(),
  amount: units,
  payer: z.string(),
  credited: z.array(z.string()),
})

export const signerGrant = z.looseObject({
  grantId: z.string(),
  account,
  state: z.enum(GRANT_STATES),
  terms: z
    .looseObject({
      budget: units,
      fundBy: z.number(),
      spendBy: z.number(),
      lab: z.string(),
      title: z.string(),
      plan: z.array(
        z.looseObject({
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
  contributions: z.array(
    z.looseObject({
      contributor: z.string(),
      amount: units,
      accepted: units,
      returned: units.optional(),
      transactionId: z.string(),
      consensusTimestamp: z.string(),
    }),
  ),
  payments: z.array(debit),
  refunds: z.array(debit),
  returns: z.array(
    z.looseObject({
      transactionId: z.string(),
      consensusTimestamp: z.string(),
      kind: z.string().nullable(),
      credits: z.array(z.looseObject({ account: z.string(), amount: units })),
    }),
  ),
})
export type SignerGrant = z.infer<typeof signerGrant>

const grantUrl = (signerUrl: string, grantId: string) =>
  `${signerUrl.replace(/\/$/, '')}/grants/${encodeURIComponent(grantId)}`

/** The signer's view of one grant. Throws a ServiceError, 404 unknown_grant included. */
export const fetchSignerGrant = (signerUrl: string, grantId: string, signal?: AbortSignal) =>
  serviceJson(grantUrl(signerUrl, grantId), signerGrant, { signal })

/** Same, but null when the signer did not open the grant (404 unknown_grant). */
export async function findSignerGrant(
  signerUrl: string,
  grantId: string,
  signal?: AbortSignal,
): Promise<SignerGrant | null> {
  try {
    return await fetchSignerGrant(signerUrl, grantId, signal)
  } catch (err) {
    if (err instanceof ServiceError && err.status === 404) return null
    throw err
  }
}
