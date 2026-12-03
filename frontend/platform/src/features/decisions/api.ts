import { z } from 'zod'
import { amount, get } from '../../integrations/indexer'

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

export const decision = z.object({
  decisionId: z.string(),
  donor: z.string(),
  proposedAt: z.iso.datetime(),
  policyHash: z.string(),
  inputsHash: z.string(),
  /** The grant request this swap would pay for, if any. */
  grantId: z.string().nullable(),
  quote: z.object({
    usdcPerHbar: decimal,
    expectedOut: amount,
    venue: z.string(),
    quotedAt: z.iso.datetime(),
  }),
  slippageLimitBps: z.number().int().min(0).max(10_000),
  action: decisionAction,
  amount,
  reason: z.string(),
  verdict: decisionVerdict,
  failedRule: z.string().nullable(),
  rules: z.array(ruleResult),
  /** Where the decision record sits on HCS. */
  record: z.object({ topicId: z.string(), sequence: z.number().int().min(1) }),
  /** The `treasury.swap` result, present only once the swap executed. */
  swap: z
    .object({
      hbarIn: amount,
      usdcOut: amount,
      minOut: amount,
      txId: z.string(),
      executedAt: z.iso.datetime(),
    })
    .nullable(),
})

export type Decision = z.infer<typeof decision>
export type DecisionAction = z.infer<typeof decisionAction>
export type RuleResult = z.infer<typeof ruleResult>

export const fetchDecision = (decisionId: string, signal?: AbortSignal) =>
  get(`/decisions/${encodeURIComponent(decisionId)}`, decision, signal)
