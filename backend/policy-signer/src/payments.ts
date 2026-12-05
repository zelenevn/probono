import { canonicalize } from '@probono/shared'
import {
  type Approval,
  decidePayment,
  type PaymentRefusal,
  type Refusal,
} from './decide-payment.ts'
import { decisionMessage, type LoggedDecision, type PublishDecision } from './decision-log.ts'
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
import { RequestMemory } from './request-memory.ts'
import { type ReservationStore, spendable } from './reservations.ts'
import type { PerKeyTurn } from './serialized.ts'

export type PaymentAnswer =
  | { approved: true; transactionId: string; transaction: string; lapsesAt: number }
  | { approved: false; reason: PaymentRefusal }

export type PaymentDeps = {
  findGrant: (grantId: string) => GrantRecord | undefined | Promise<GrantRecord | undefined>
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
  inTurn: PerKeyTurn
}

export const MAX_DECISIONS_PER_GRANT = 120
const DECISION_WINDOW_SECONDS = 60

export type PaymentDesk = (body: unknown, signature: string | undefined) => Promise<PaymentAnswer>

export class DecisionNotPublishedError extends Error {
  override name = 'DecisionNotPublishedError'
}

type Outcome = { decision: Refusal } | { decision: Approval; prepared: PreparedTransfer }

async function authenticate(
  deps: PaymentDeps,
  request: PaymentRequest,
  signature: string | undefined,
): Promise<GrantRecord> {
  const record = await deps.findGrant(request.grantId)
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
): Promise<Outcome> {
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
  if (!decision.approved) return { decision }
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

async function publish(deps: PaymentDeps, request: PaymentRequest, decision: LoggedDecision) {
  try {
    await deps.publish(decisionMessage(request, decision))
  } catch (error) {
    throw new DecisionNotPublishedError('the decision could not be published to the receipt log', {
      cause: error,
    })
  }
}

async function settle(
  deps: PaymentDeps,
  request: PaymentRequest,
  outcome: Outcome,
): Promise<PaymentAnswer> {
  if (!('prepared' in outcome)) {
    await publish(deps, request, outcome.decision)
    return { approved: false, reason: outcome.decision.reason }
  }
  const { decision, prepared } = outcome
  try {
    const transaction = await prepared.signedBase64()
    await publish(deps, request, { ...decision, transactionId: prepared.transactionId })
    return {
      approved: true,
      transactionId: prepared.transactionId,
      transaction,
      lapsesAt: prepared.lapsesAt,
    }
  } catch (error) {
    deps.reservations.release(request.grantId, prepared.transactionId)
    throw error
  }
}

function memoryKey(request: PaymentRequest): string {
  return JSON.stringify([request.grantId, request.requestId])
}

function keptUntil(answer: PaymentAnswer): number {
  return answer.approved ? answer.lapsesAt : 0
}

export function paymentDesk(deps: PaymentDeps): PaymentDesk {
  const admitDecision = slidingWindowLimit(MAX_DECISIONS_PER_GRANT, DECISION_WINDOW_SECONDS)
  const memory = new RequestMemory<PaymentAnswer>()

  const admit = (request: PaymentRequest, now: number): void => {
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
  }

  const decide = async (record: GrantRecord, request: PaymentRequest) => {
    const outcome = await deps.inTurn(record.grantId, () => reachDecision(deps, record, request))
    return settle(deps, request, outcome)
  }

  return async (body, signature) => {
    const request = parsePaymentRequest(body)
    const record = await authenticate(deps, request, signature)
    const now = deps.now()
    const key = memoryKey(request)
    const canonical = canonicalize(request)
    const earlier = memory.recall(key, canonical, now)
    if (earlier) return earlier
    admit(request, now)
    const answer = decide(record, request)
    memory.remember(key, canonical, answer, request.requestedAt + MAX_CLOCK_SKEW_SECONDS, keptUntil)
    return answer
  }
}
