import { z } from 'zod'
import { consensusToMs, type MirrorTopicMessage, usageReceipt } from '../payments/model'

/**
 * HCS messages the grant pages read, validated as they enter the app. The schemas mirror
 * packages/shared/schemas/messages/*.json (plus the budget and deadline rules of
 * packages/shared/src/validate.ts). Anyone can post on both topics, so nothing here throws:
 * a message either validates or counts as ignored.
 */

const amount = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const count = time
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const account = z.string().regex(/^0\.0\.[1-9][0-9]*$/)
const agentName = z
  .string()
  .max(80)
  .regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+eth$/)
const txId = z.string().regex(/^0\.0\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$/)
const id = z.string().regex(/^[a-z0-9-]{4,40}$/)
const uri = z.string().min(1).max(200)

/** Field schemas from packages/shared/schemas/defs.json, shared with the treasury messages. */
export const wire = { amount, time, count, hash, account, agentName, txId, id, uri }

export const grantRequest = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('grant.request'),
    grantId: id,
    lab: agentName,
    title: z.string().min(1).max(80),
    specUri: uri,
    specHash: hash,
    plan: z
      .array(
        z.strictObject({
          provider: agentName,
          model: z.string().min(1).max(64),
          calls: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
          unitPrice: amount,
        }),
      )
      .min(1)
      .max(4),
    budget: amount,
    fundBy: time,
    spendBy: time,
    account,
  })
  .refine(
    (r) =>
      r.plan.reduce((sum, line) => sum + BigInt(line.calls) * BigInt(line.unitPrice), 0n) ===
      BigInt(r.budget),
    'budget is not the sum of calls × unitPrice',
  )
  .refine((r) => r.fundBy <= r.spendBy, 'fundBy is after spendBy')
export type GrantRequest = z.infer<typeof grantRequest>

export const grantFunding = z.strictObject({
  v: z.literal(1),
  type: z.literal('grant.funding'),
  grantId: id,
  donor: agentName,
  amount,
  txId,
  checks: z.strictObject({
    labName: z.boolean(),
    accountKey: z.boolean(),
    providers: z.boolean(),
    budget: z.boolean(),
    mandate: z.boolean(),
  }),
})
export type GrantFunding = z.infer<typeof grantFunding>

export const grantResult = z.strictObject({
  v: z.literal(1),
  type: z.literal('grant.result'),
  grantId: id,
  resultUri: uri,
  resultHash: hash,
})
export type GrantResult = z.infer<typeof grantResult>

export const grantClosed = z.strictObject({
  v: z.literal(1),
  type: z.literal('grant.closed'),
  grantId: id,
  spent: amount,
  refunds: z.array(z.strictObject({ to: account, amount, txId })),
})
export type GrantClosed = z.infer<typeof grantClosed>

const policyBase = {
  v: z.literal(1),
  type: z.literal('policy.decision'),
  grantId: id,
  provider: agentName,
  resolvedAccount: account.optional(),
  ensBlock: count.optional(),
  amount,
}
export const policyDecision = z
  .union([
    z.strictObject({ ...policyBase, approved: z.literal(true), txId }),
    z.strictObject({
      ...policyBase,
      approved: z.literal(false),
      reason: z.string().min(1).max(120),
    }),
  ])
  .refine((d) => d.resolvedAccount === undefined || d.ensBlock !== undefined, 'ensBlock missing')
export type PolicyDecision = z.infer<typeof policyDecision>

export type UsageReceiptBody = z.infer<typeof usageReceipt>

const schemas = {
  'grant.request': grantRequest,
  'grant.funding': grantFunding,
  'grant.result': grantResult,
  'grant.closed': grantClosed,
  'usage.receipt': usageReceipt,
  'policy.decision': policyDecision,
} as const

export type HandledType = keyof typeof schemas
export type Body = { [K in HandledType]: z.infer<(typeof schemas)[K]> }[HandledType]

/** Valid message types these pages do not read: skipped, not counted as junk. */
const SKIPPED = new Set(['treasury.decision', 'treasury.swap', 'audit.result', 'provider.delisted'])

/** A validated message with its place on the topic. */
export type FeedMessage<B extends Body = Body> = {
  topicId: string
  sequence: number
  consensusTimestamp: string
  /** Epoch milliseconds. */
  consensusAt: number
  /** The account that paid to post the message: its author for authorship checks. */
  payer: string | null
  body: B
}

export type Decoded = {
  messages: FeedMessage[]
  /** Messages that are not valid JSON, not a known type, or fail their schema. */
  ignored: number
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** A Mirror Node message body (base64) as JSON; throws on bad base64, UTF-8 or JSON. */
export function decodeJson(raw: string): unknown {
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))
  return JSON.parse(utf8.decode(bytes))
}

/**
 * Decode one topic page by page. `accept` lists the types expected on this topic; a valid
 * message of another handled type is junk here (it belongs on the other topic).
 */
export function decodeTopic(
  topicId: string,
  raw: MirrorTopicMessage[],
  accept: readonly HandledType[],
): Decoded {
  const messages: FeedMessage[] = []
  let ignored = 0
  for (const m of raw) {
    let value: unknown
    try {
      if (m.chunk_info && m.chunk_info.total > 1) throw new Error('chunked')
      value = decodeJson(m.message)
    } catch {
      ignored++
      continue
    }
    const type = (value as { type?: unknown } | null)?.type
    if (typeof type === 'string' && SKIPPED.has(type)) continue
    if (typeof type !== 'string' || !(accept as readonly string[]).includes(type)) {
      ignored++
      continue
    }
    const parsed = schemas[type as HandledType].safeParse(value)
    if (!parsed.success) {
      ignored++
      continue
    }
    messages.push({
      topicId,
      sequence: m.sequence_number,
      consensusTimestamp: m.consensus_timestamp,
      consensusAt: consensusToMs(m.consensus_timestamp),
      payer: m.payer_account_id ?? null,
      body: parsed.data as Body,
    })
  }
  messages.sort((a, b) => a.sequence - b.sequence)
  return { messages, ignored }
}

export const isType =
  <T extends HandledType>(type: T) =>
  (m: FeedMessage): m is FeedMessage<Extract<Body, { type: T }>> =>
    m.body.type === type
