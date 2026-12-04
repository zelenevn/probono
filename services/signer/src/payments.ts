import { canonicalize } from '@probono/shared'
import { type Decision, decidePayment } from './decide-payment.ts'
import { decisionMessage, type PublishDecision } from './decision-log.ts'
import type { GrantLedger } from './grant-state.ts'
import {
  isStale,
  MAX_CLOCK_SKEW_SECONDS,
  type PaymentRequest,
  PaymentRequestError,
  parsePaymentRequest,
  verifyLabSignature,
} from './payment-request.ts'
import type { PreparedTransfer, PrepareTransfer } from './payment-transfer.ts'
import type { ResolveProvider } from './provider-resolver.ts'
import { slidingWindowLimit } from './rate-limit.ts'
import type { GrantRecord } from './registry.ts'
import { type ReservationStore, spendable } from './reservations.ts'
import { oneAtATimePerKey } from './serialized.ts'

export type PaymentAnswer =
  | { approved: true; transactionId: string; transaction: string; lapsesAt: number }
  | { approved: false; reason: string }

export type PaymentDeps = {
  findGrant: (grantId: string) => GrantRecord | undefined
  loadLedger: (record: GrantRecord) => Promise<GrantLedger>
  reservations: ReservationStore
  resolve: ResolveProvider
  prepareTransfer: PrepareTransfer
  publish: PublishDecision
  now: () => number
  usdcTokenId: string
  facilitatorFeePayer: string
  perCallCap: bigint | null
  log: (line: string) => void
}

export const MAX_DECISIONS_PER_GRANT = 120
export const DECISION_WINDOW_SECONDS = 60

export type PaymentDesk = (body: unknown, signature: string | undefined) => Promise<PaymentAnswer>

export class DecisionNotPublishedError extends Error {
  override name = 'DecisionNotPublishedError'
}

type Remembered = { body: string; answer: Promise<PaymentAnswer>; keepUntil: number }

type Approval = Extract<Decision, { approved: true }>
type Refusal = Extract<Decision, { approved: false }>

type Reached =
  | { decision: Approval; prepared: PreparedTransfer }
  | { decision: Refusal; prepared: null }

function authenticate(deps: PaymentDeps, request: PaymentRequest, signature: string | undefined) {
  const record = deps.findGrant(request.grantId)
  if (!record || !verifyLabSignature(request, signature, record.labGrantKey)) {
    throw new PaymentRequestError(
      'unauthorized',
      'the request must be signed with the lab grant key of a grant opened here',
    )
  }
  return record
}

async function reachDecision(
  deps: PaymentDeps,
  record: GrantRecord,
  request: PaymentRequest,
): Promise<Reached> {
  const ledger = await deps.loadLedger(record)
  const now = deps.now()
  const { open } = spendable(ledger, deps.reservations.forGrant(record.grantId), now)
  deps.reservations.keepOpen(record.grantId, open)
  const decision = await decidePayment(request, {
    ledger,
    reservations: open,
    now,
    usdcTokenId: deps.usdcTokenId,
    facilitatorFeePayer: deps.facilitatorFeePayer,
    resolve: deps.resolve,
    perCallCap: deps.perCallCap,
    log: deps.log,
  })
  if (!decision.approved) return { decision, prepared: null }
  const prepared = deps.prepareTransfer({
    grantAccountId: record.accountId,
    payTo: request.payTo,
    amount: decision.amount,
    tokenId: deps.usdcTokenId,
    feePayer: request.feePayer,
  })
  deps.reservations.add({
    grantId: record.grantId,
    transactionId: prepared.transactionId,
    amount: decision.amount,
    lapsesAt: prepared.lapsesAt,
  })
  return { decision, prepared }
}

async function signOrRelease(deps: PaymentDeps, grantId: string, prepared: PreparedTransfer) {
  try {
    return await prepared.signedBase64()
  } catch (error) {
    deps.reservations.release(grantId, prepared.transactionId)
    throw error
  }
}

async function publishOrRelease(deps: PaymentDeps, request: PaymentRequest, reached: Reached) {
  const { decision, prepared } = reached
  try {
    await deps.publish(decisionMessage(request, decision, prepared?.transactionId))
  } catch (error) {
    if (prepared) deps.reservations.release(request.grantId, prepared.transactionId)
    throw new DecisionNotPublishedError('the decision could not be published to the receipt log', {
      cause: error,
    })
  }
}

export function paymentDesk(deps: PaymentDeps): PaymentDesk {
  const inTurnPerGrant = oneAtATimePerKey()
  const admitDecision = slidingWindowLimit(MAX_DECISIONS_PER_GRANT, DECISION_WINDOW_SECONDS)
  const remembered = new Map<string, Remembered>()

  const forget = (now: number) => {
    for (const [key, entry] of remembered) if (now > entry.keepUntil) remembered.delete(key)
  }

  const decide = async (record: GrantRecord, request: PaymentRequest): Promise<PaymentAnswer> => {
    const reached = await inTurnPerGrant(record.grantId, () => reachDecision(deps, record, request))
    if (!reached.prepared) {
      await publishOrRelease(deps, request, reached)
      return { approved: false, reason: reached.decision.reason }
    }
    const { prepared } = reached
    const transaction = await signOrRelease(deps, record.grantId, prepared)
    await publishOrRelease(deps, request, reached)
    return {
      approved: true,
      transactionId: prepared.transactionId,
      transaction,
      lapsesAt: prepared.lapsesAt,
    }
  }

  return async (body, signature) => {
    const request = parsePaymentRequest(body)
    const record = authenticate(deps, request, signature)
    const now = deps.now()
    forget(now)
    const key = `${request.grantId}\u0000${request.requestId}`
    const canonical = canonicalize(request)
    const earlier = remembered.get(key)
    if (earlier) {
      if (earlier.body !== canonical) {
        throw new PaymentRequestError(
          'request_id_reused',
          'this requestId was used for another body',
        )
      }
      return earlier.answer
    }
    if (isStale(request.requestedAt, now)) {
      throw new PaymentRequestError(
        'stale_request',
        `requestedAt must be within ${MAX_CLOCK_SKEW_SECONDS} seconds of the signer's clock`,
      )
    }
    if (!admitDecision(request.grantId, now)) {
      throw new PaymentRequestError(
        'too_many_requests',
        `at most ${MAX_DECISIONS_PER_GRANT} decisions per grant every ${DECISION_WINDOW_SECONDS} seconds`,
      )
    }
    const answer = decide(record, request)
    const entry: Remembered = {
      body: canonical,
      answer,
      keepUntil: request.requestedAt + MAX_CLOCK_SKEW_SECONDS,
    }
    remembered.set(key, entry)
    answer.then(
      (settled) => {
        if (settled.approved) entry.keepUntil = Math.max(entry.keepUntil, settled.lapsesAt)
      },
      () => {
        if (remembered.get(key) === entry) remembered.delete(key)
      },
    )
    return answer
  }
}
