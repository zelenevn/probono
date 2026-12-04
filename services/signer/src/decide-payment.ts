import type { GrantLedger } from './grant-state.ts'
import type { PaymentRequest } from './payment-request.ts'
import type { ResolvedProvider, ResolveProvider } from './provider-resolver.ts'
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
  'resolver_failed',
  'amount_not_positive',
  'amount_above_unit_price',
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
}

export type Decision =
  | { approved: true; amount: bigint; resolved: ResolvedProvider }
  | { approved: false; reason: PaymentRefusal; resolved: ResolvedProvider | null }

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

async function resolveSafely(resolve: ResolveProvider, name: string): Promise<Resolution> {
  try {
    return { resolved: await resolve(name) }
  } catch {
    return { failed: true }
  }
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

  const resolution = await resolveSafely(context.resolve, request.provider)
  if ('failed' in resolution) return refuse('resolver_failed')
  const { resolved } = resolution
  if (!resolved) return refuse('provider_not_found')
  if (resolved.account !== request.payTo) return refuse('payee_mismatch', resolved)
  if (resolved.status === DELISTED) return refuse('provider_delisted', resolved)

  const amount = BigInt(request.amount)
  if (amount <= 0n) return refuse('amount_not_positive', resolved)
  if (amount > unitPrice) return refuse('amount_above_unit_price', resolved)
  if (amount > spendable(ledger, context.reservations, context.now).spendable) {
    return refuse('over_budget', resolved)
  }
  return { approved: true, amount, resolved }
}
