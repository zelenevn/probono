import { z } from 'zod'
import {
  amount,
  ensName,
  get,
  hederaAccountId,
  hederaTxId,
  isoDate,
} from '../../integrations/indexer'
import { decisionVerdict } from '../decisions/api'

// Draft contract for GET /donors/:ensName. The indexer owner and the agent owners must
// confirm the field names, the mandate format and the five check IDs before M3.
// The platform has no donor sign-in, so the page asks for the donor's ENS name.

/** The five checks the donor agent records for every request, in this order. */
export const checkId = z.enum(['lab', 'grantKey', 'providers', 'budget', 'mandate'])

const check = z.object({
  id: checkId,
  result: z.enum(['pass', 'fail']),
  detail: z.string(),
  reason: z.string().nullable(),
})

/** Each of the five check IDs exactly once, so no check is missing or recorded twice. */
const fiveChecks = z.array(check).superRefine((checks, ctx) => {
  for (const id of checkId.options) {
    const count = checks.filter((c) => c.id === id).length
    if (count !== 1) {
      ctx.addIssue({
        code: 'custom',
        message:
          count === 0
            ? `The ${id} check is missing.`
            : `The ${id} check is recorded ${count} times.`,
      })
    }
  }
})

export const requestOutcome = z.enum(['funded', 'declined', 'waiting'])

const checkedRequest = z.object({
  grantId: z.string(),
  title: z.string(),
  lab: z.object({ ensName, account: hederaAccountId }),
  checkedAt: isoDate,
  amount,
  outcome: requestOutcome,
  checks: fiveChecks,
  /** Swap decision that paid for this request, if one was needed. */
  decisionId: z.string().nullable(),
  /** Transaction ID of the transfer to the grant account, normalised to the Mirror Node form. */
  fundingTxId: hederaTxId.nullable(),
})

/** Treasury limits the agent applies to every HBAR-to-USDC swap. */
export const treasuryPolicy = z.object({
  maxSwapHbar: amount,
  maxDailyHbar: amount,
  maxSlippageBps: z.number().int().min(0).max(10_000),
  maxDeviationBps: z.number().int().min(0).max(10_000),
  maxQuoteAgeSec: z.number().int().min(1),
  minReserveHbar: amount,
  onlyForVerifiedGrants: z.boolean(),
})

export const mandate = z.object({
  researchFields: z.array(z.string()),
  capPerGrant: amount,
  totalBudget: amount,
  policy: treasuryPolicy,
})

export const donor = z.object({
  ensName,
  agentAccount: hederaAccountId,
  mandate,
  balances: z.object({ hbar: amount, usdc: amount, checkedAt: isoDate }),
  given: amount,
  refunded: amount,
  requests: z.array(checkedRequest),
  decisions: z.array(
    z
      .object({
        decisionId: z.string(),
        amount,
        verdict: decisionVerdict,
        executed: z.boolean(),
      })
      .refine((d) => !(d.executed && d.verdict === 'rejected'), {
        message: 'A rejected decision cannot have executed a swap.',
        path: ['executed'],
      }),
  ),
  updatedAt: isoDate,
})

export type Donor = z.infer<typeof donor>
export type Mandate = z.infer<typeof mandate>
export type CheckedRequest = z.infer<typeof checkedRequest>
export type CheckId = z.infer<typeof checkId>

export const fetchDonor = (ensName: string, signal?: AbortSignal) =>
  get(`/donors/${encodeURIComponent(ensName)}`, donor, signal)
