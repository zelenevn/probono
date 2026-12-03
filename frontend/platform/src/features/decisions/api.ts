import { z } from 'zod'
import {
  amount,
  ensName,
  get,
  hederaAccountId,
  hederaTxId,
  isoDate,
} from '../../integrations/indexer'

// Draft contract for one HCS `treasury.decision` record and its `treasury.swap` result.
// The indexer owner must confirm field names, the action and verdict values, and the
// rule names before M3. The sample response lives in ./fixtures.ts.

/** Plain decimal string, such as a quote price "0.18420". */
const decimal = z.string().regex(/^\d+(\.\d+)?$/)

export const decisionAction = z.enum(['swap_full', 'swap_part', 'wait', 'skip'])
export const decisionVerdict = z.enum(['approved', 'rejected'])

/** One policy rule the agent evaluated, such as `maxSlippageBps`. */
const ruleResult = z.object({
  rule: z.string(),
  result: z.enum(['pass', 'fail']),
  detail: z.string(),
  reason: z.string().nullable(),
})

const decisionRecord = z.object({
  decisionId: z.string(),
  donor: ensName,
  proposedAt: isoDate,
  policyHash: z.string(),
  inputsHash: z.string(),
  /** The grant request this swap would pay for, if any. */
  grantId: z.string().nullable(),
  quote: z.object({
    usdcPerHbar: decimal,
    expectedOut: amount,
    venue: z.string(),
    quotedAt: isoDate,
  }),
  slippageLimitBps: z.number().int().min(0).max(10_000),
  action: decisionAction,
  amount,
  reason: z.string(),
  verdict: decisionVerdict,
  failedRule: z.string().nullable(),
  rules: z.array(ruleResult),
  /** Where the decision record sits on HCS. */
  record: z.object({ topicId: hederaAccountId, sequence: z.number().int().min(1) }),
  /** The `treasury.swap` result, present only once the swap executed. */
  swap: z
    .object({
      hbarIn: amount,
      usdcOut: amount,
      minOut: amount,
      txId: hederaTxId,
      executedAt: isoDate,
    })
    .nullable(),
})

/**
 * A decision record whose verdict, failed rule and swap agree. Contradictory records are
 * rejected at ingestion so a screen never shows both a rejection and an executed swap.
 */
export const decision = decisionRecord.superRefine((d, ctx) => {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message })

  if (d.verdict === 'approved' && d.failedRule !== null) {
    issue(['failedRule'], 'An approved decision cannot name a failed rule.')
  }
  if (d.verdict === 'rejected') {
    if (d.failedRule === null) {
      issue(['failedRule'], 'A rejected decision must name the rule that failed.')
    } else if (!d.rules.some((r) => r.rule === d.failedRule && r.result === 'fail')) {
      issue(['failedRule'], 'The failed rule must be listed among the rules as failed.')
    }
  }
  if (d.swap === null) return
  if (d.verdict !== 'approved') issue(['swap'], 'Only an approved decision can execute a swap.')
  const { usdcOut, minOut } = d.swap
  if (usdcOut.symbol !== minOut.symbol || usdcOut.decimals !== minOut.decimals) {
    issue(['swap', 'minOut'], 'The minimum out must be in the same asset as the output.')
  } else if (usdcOut.value < minOut.value) {
    issue(['swap', 'usdcOut'], 'The swap returned less than its minimum out.')
  }
})

export type Decision = z.infer<typeof decision>
export type DecisionAction = z.infer<typeof decisionAction>

export const fetchDecision = (decisionId: string, signal?: AbortSignal) =>
  get(`/decisions/${encodeURIComponent(decisionId)}`, decision, signal)
