import { z } from 'zod'
import { decodeJson, wire } from '../grants/messages'
import { consensusToMs, type MirrorTopicMessage } from '../payments/model'
import { swapIssues, verdictIssues } from './rules'

/**
 * The treasury messages on the request feed, validated as they enter the app. The schemas mirror
 * packages/shared/schemas/messages/treasury.{decision,swap}.json, plus the consistency rules in
 * rules.ts. Anyone can post on the feed, so nothing here throws: a message either validates or is
 * counted as ignored.
 */

const { amount, time, hash, agentName, txId, id } = wire

export const treasuryDecision = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('treasury.decision'),
    decisionId: id,
    donor: agentName,
    policyHash: hash,
    inputsHash: hash,
    quote: z.strictObject({ hbarIn: amount, usdcOut: amount, at: time }),
    /** Basis points: 50 is 0.5%. */
    slippageLimit: z.number().int().min(0).max(10_000),
    action: z.enum(['full', 'partial', 'wait', 'skip']),
    amount,
    reason: z.string().min(1).max(200),
    verdict: z.enum(['approved', 'rejected']),
    failedRule: z.string().min(1).optional(),
  })
  .superRefine((d, ctx) => {
    for (const i of verdictIssues({ ...d, hasSwap: false }))
      ctx.addIssue({ code: 'custom', path: i.path, message: i.message })
  })
export type TreasuryDecision = z.infer<typeof treasuryDecision>
export type Action = TreasuryDecision['action']

export const treasurySwap = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('treasury.swap'),
    decisionId: id,
    hbarIn: amount,
    usdcOut: amount,
    minOut: amount,
    txId,
  })
  .superRefine((s, ctx) => {
    for (const i of swapIssues({ usdcOut: BigInt(s.usdcOut), minOut: BigInt(s.minOut) }))
      ctx.addIssue({ code: 'custom', path: i.path, message: i.message })
  })
export type TreasurySwap = z.infer<typeof treasurySwap>

/** Valid Probono message types the decision pages do not read: counted as other, not junk. */
const OTHER = new Set([
  'grant.request',
  'grant.funding',
  'grant.result',
  'grant.closed',
  'usage.receipt',
  'policy.decision',
  'audit.result',
  'provider.delisted',
])

/** A validated treasury message with its place on the topic. */
export type TreasuryMessage<B extends TreasuryDecision | TreasurySwap> = {
  topicId: string
  sequence: number
  consensusTimestamp: string
  /** Epoch milliseconds. */
  consensusAt: number
  /** The account that paid to post the message: its author for authorship checks. */
  payer: string | null
  body: B
}

export type DecodedTreasury = {
  decisions: TreasuryMessage<TreasuryDecision>[]
  swaps: TreasuryMessage<TreasurySwap>[]
  /** Not valid JSON, not a Probono message type, or a treasury message that fails its schema. */
  invalid: number
  /** Other Probono message types (grants, receipts) that these pages skip. */
  other: number
}

/** Decode a topic's messages, oldest first. Never throws. */
export function decodeTreasury(topicId: string, raw: MirrorTopicMessage[]): DecodedTreasury {
  const out: DecodedTreasury = { decisions: [], swaps: [], invalid: 0, other: 0 }
  for (const m of [...raw].sort((a, b) => a.sequence_number - b.sequence_number)) {
    let value: unknown
    try {
      if (m.chunk_info && m.chunk_info.total > 1) throw new Error('chunked')
      value = decodeJson(m.message)
    } catch {
      out.invalid++
      continue
    }
    const type = (value as { type?: unknown } | null)?.type
    const meta = {
      topicId,
      sequence: m.sequence_number,
      consensusTimestamp: m.consensus_timestamp,
      consensusAt: consensusToMs(m.consensus_timestamp),
      payer: m.payer_account_id ?? null,
    }
    if (type === 'treasury.decision') {
      const parsed = treasuryDecision.safeParse(value)
      if (parsed.success) out.decisions.push({ ...meta, body: parsed.data })
      else out.invalid++
    } else if (type === 'treasury.swap') {
      const parsed = treasurySwap.safeParse(value)
      if (parsed.success) out.swaps.push({ ...meta, body: parsed.data })
      else out.invalid++
    } else if (typeof type === 'string' && OTHER.has(type)) {
      out.other++
    } else {
      out.invalid++
    }
  }
  return out
}
