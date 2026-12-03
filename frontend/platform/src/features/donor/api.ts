import { z } from 'zod'
import { amount, get } from '../../integrations/indexer'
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

export const requestOutcome = z.enum(['funded', 'declined', 'waiting'])

const checkedRequest = z.object({
  grantId: z.string(),
  title: z.string(),
  lab: z.object({ ensName: z.string(), account: z.string() }),
  checkedAt: z.iso.datetime(),
  amount,
  outcome: requestOutcome,
  checks: z.array(check),
  /** Swap decision that paid for this request, if one was needed. */
  decisionId: z.string().nullable(),
  /** Mirror Node transaction ID of the transfer to the grant account. */
  fundingTxId: z.string().nullable(),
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
  ensName: z.string(),
  agentAccount: z.string(),
  mandate,
  balances: z.object({ hbar: amount, usdc: amount, checkedAt: z.iso.datetime() }),
  given: amount,
  refunded: amount,
  requests: z.array(checkedRequest),
  decisions: z.array(
    z.object({
      decisionId: z.string(),
      amount,
      verdict: decisionVerdict,
      executed: z.boolean(),
    }),
  ),
  updatedAt: z.iso.datetime(),
})

export type Donor = z.infer<typeof donor>
export type Mandate = z.infer<typeof mandate>
export type CheckedRequest = z.infer<typeof checkedRequest>
export type CheckId = z.infer<typeof checkId>

export const fetchDonor = (ensName: string, signal?: AbortSignal) =>
  get(`/donors/${encodeURIComponent(ensName)}`, donor, signal)
