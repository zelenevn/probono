import { errorMessage } from './errors.ts'
import type { GrantLedger } from './grant-state.ts'
import type { PaymentRequest } from './payment-request.ts'
import {
  ProviderResolverError,
  type ResolvedProvider,
  type ResolveProvider,
} from './provider-resolver.ts'
import { type Reservation, spendable } from './reservations.ts'

export const paymentRefusals = [
  'grant_not_active',
  'grant_past_spend_by',
  'grant_result_posted',
  'grant_unexpected_debit',
  'wrong_asset',
  'wrong_fee_payer',
  'not_in_plan',
  'provider_not_found',
  'payee_mismatch',
  'provider_delisted',
  'provider_status_unknown',
  'resolver_failed',
  'amount_not_positive',
  'amount_above_unit_price',
  'amount_above_call_cap',
  'over_budget',
] as const

export type PaymentRefusal = (typeof paymentRefusals)[number]

export type DecisionContext = {
  ledger: GrantLedger
  reservations: readonly Reservation[]
  now: number
  usdcTokenId: string
  facilitatorFeePayer: string
  resolve: ResolveProvider
  perCallCap: bigint | null
  log: (line: string) => void
}

export type Decision =
  | { approved: true; amount: bigint; resolved: ResolvedProvider }
  | { approved: false; reason: PaymentRefusal; resolved: ResolvedProvider | null }

const ACTIVE = 'active'
const DELISTED = 'delisted'

function refuse(reason: PaymentRefusal, resolved: ResolvedProvider | null = null): Decision {
  return { approved: false, reason, resolved }
}

function unitPriceFor(ledger: GrantLedger, request: PaymentRequest): bigint | null {
  const line = ledger.terms?.request.plan.find(
    (entry) => entry.provider === request.provider && entry.model === request.model,
  )
  return line ? BigInt(line.unitPrice) : null
}

type Resolution = { resolved: ResolvedProvider | null } | { failed: true }

async function resolveProvider(
  request: PaymentRequest,
  context: DecisionContext,
): Promise<Resolution> {
  try {
    return { resolved: await context.resolve(request.provider) }
  } catch (error) {
    if (!(error instanceof ProviderResolverError)) throw error
    context.log(
      `resolver failed for grant ${request.grantId}, provider ${request.provider}: ${errorMessage(error)}`,
    )
    return { failed: true }
  }
}

function statusRefusal(status: string): PaymentRefusal | null {
  if (status === ACTIVE) return null
  return status === DELISTED ? 'provider_delisted' : 'provider_status_unknown'
}

export async function decidePayment(
  request: PaymentRequest,
  context: DecisionContext,
): Promise<Decision> {
  const { ledger } = context
  if (ledger.spendingRefusal) return refuse(ledger.spendingRefusal)
  if (request.asset !== context.usdcTokenId) return refuse('wrong_asset')
  if (request.feePayer !== context.facilitatorFeePayer) return refuse('wrong_fee_payer')
  const unitPrice = unitPriceFor(ledger, request)
  if (unitPrice === null) return refuse('not_in_plan')

  const resolution = await resolveProvider(request, context)
  if ('failed' in resolution) return refuse('resolver_failed')
  const { resolved } = resolution
  if (!resolved) return refuse('provider_not_found')
  if (resolved.account !== request.payTo) return refuse('payee_mismatch', resolved)
  const badStatus = statusRefusal(resolved.status)
  if (badStatus) return refuse(badStatus, resolved)

  const amount = BigInt(request.amount)
  if (amount <= 0n) return refuse('amount_not_positive', resolved)
  if (amount > unitPrice) return refuse('amount_above_unit_price', resolved)
  if (context.perCallCap !== null && amount > context.perCallCap) {
    return refuse('amount_above_call_cap', resolved)
  }
  if (amount > spendable(ledger, context.reservations, context.now).spendable) {
    return refuse('over_budget', resolved)
  }
  return { approved: true, amount, resolved }
}
