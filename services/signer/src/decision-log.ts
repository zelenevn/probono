import type { Client } from '@hiero-ledger/sdk'
import type { PolicyDecision, TopicMessage } from '@probono/shared'
import { postMessage } from '@probono/shared/hedera'
import type { Approval, Refusal } from './decide-payment.ts'
import type { PaymentRequest } from './payment-request.ts'
import {
  lapseOf,
  MIRROR_CATCH_UP_SECONDS,
  type Reservation,
  SETTLEMENT_WINDOW_SECONDS,
} from './reservations.ts'

export const RESTORE_WAIT_MS = 10_000
export const RESTORE_LOOKBACK_SECONDS = SETTLEMENT_WINDOW_SECONDS + MIRROR_CATCH_UP_SECONDS

export type PublishDecision = (message: PolicyDecision) => Promise<void>

export type LoggedDecision = Refusal | (Approval & { transactionId: string })

export function decisionMessage(request: PaymentRequest, decision: LoggedDecision): PolicyDecision {
  const resolved = decision.resolved
    ? { resolvedAccount: decision.resolved.account, ensBlock: decision.resolved.block }
    : {}
  const outcome = decision.approved
    ? { approved: true, txId: decision.transactionId }
    : { approved: false, reason: decision.reason }
  return {
    v: 1,
    type: 'policy.decision',
    grantId: request.grantId,
    provider: request.provider,
    ...resolved,
    amount: request.amount,
    ...outcome,
  }
}

export function topicPublisher(client: Client, topicId: string): PublishDecision {
  return async (message) => {
    await postMessage(client, topicId, message)
  }
}

type LogOwner = {
  operatorAccountId: string
  isOurGrant: (grantId: string) => boolean
}

export function reservationsFromLog(
  entries: readonly TopicMessage[],
  { operatorAccountId, isOurGrant, now }: LogOwner & { now: number },
): Reservation[] {
  const restored = new Map<string, Reservation>()
  for (const { payer, message } of entries) {
    if (payer !== operatorAccountId || message.type !== 'policy.decision') continue
    if (!message.approved || !message.txId || !isOurGrant(message.grantId)) continue
    const lapsesAt = lapseOf(message.txId)
    if (now > lapsesAt || restored.has(message.txId)) continue
    restored.set(message.txId, {
      grantId: message.grantId,
      transactionId: message.txId,
      amount: BigInt(message.amount),
      lapsesAt,
    })
  }
  return [...restored.values()]
}

export type RestoreSources = LogOwner & {
  wait: (ms: number) => Promise<void>
  now: () => number
  readSince: (fromTimestamp: string) => Promise<TopicMessage[]>
}

export async function restoreReservations(sources: RestoreSources): Promise<Reservation[]> {
  await sources.wait(RESTORE_WAIT_MS)
  const from = sources.now() - RESTORE_LOOKBACK_SECONDS
  const entries = await sources.readSince(`${from}.000000000`)
  return reservationsFromLog(entries, { ...sources, now: sources.now() })
}
