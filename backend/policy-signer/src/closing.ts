import { type GrantClosed, validateMessage } from '@probono/shared'
import type { GrantLedger, GrantStateName, UsdcMovement } from './grant-state.ts'
import { MIRROR_CATCH_UP_SECONDS, type Reservation, spendable } from './reservations.ts'
import type { ContributionReturn, ReturnKind } from './returns.ts'

export const MAX_TOKEN_ADJUSTMENTS = 10
export const MAX_RETURN_RECIPIENTS = MAX_TOKEN_ADJUSTMENTS - 1

export type ClosingStep =
  | { readonly action: 'none' }
  | { readonly action: 'transfer'; readonly kind: ReturnKind; readonly credits: UsdcMovement[] }
  | { readonly action: 'post_closed'; readonly message: GrantClosed }

export type TransferStep = Extract<ClosingStep, { action: 'transfer' }>

export type ClosingStatus =
  | 'not_started'
  | 'running'
  | 'returning_excess'
  | 'waiting_for_reservations'
  | 'refunding'
  | 'posting_closed'
  | 'closed'
  | 'nothing_to_return'
  | 'waiting_for_ledger'
  | 'stopped'

export type NeedsOperatorReason =
  | 'irregular_credit'
  | 'unexpected_debit'
  | 'unrecognised_return'
  | 'too_many_recipients'
  | 'balance_short'
  | 'closed_message_too_large'
  | 'return_failing'

export type OwedAmount = {
  readonly transactionId: string
  readonly contributor: string
  readonly amount: bigint
}

export type ClosingPlan = {
  readonly step: ClosingStep
  readonly status: ClosingStatus
  readonly needsOperator: readonly NeedsOperatorReason[]
  readonly owed: readonly OwedAmount[]
}

const NO_STEP: ClosingStep = Object.freeze({ action: 'none' })

export function totalOf(credits: readonly UsdcMovement[]): bigint {
  return credits.reduce((sum, credit) => sum + credit.amount, 0n)
}

function isEnding(ledger: GrantLedger, now: number): boolean {
  if (ledger.state !== 'active' || !ledger.terms) return false
  return ledger.resultPosted || now > ledger.terms.spendBy
}

function refundPayable(ledger: GrantLedger, reservations: readonly Reservation[], now: number) {
  if (ledger.state === 'expired' || ledger.state === 'closed') return true
  return isEnding(ledger, now) && spendable(ledger, reservations, now).open.length === 0
}

function expiryUnsettled(ledger: GrantLedger, now: number): boolean {
  if (ledger.state !== 'expired' || !ledger.terms) return false
  return now <= ledger.terms.fundBy + MIRROR_CATCH_UP_SECONDS
}

function refundLeft(entry: ContributionReturn): bigint {
  return entry.refundDue - entry.returnedRefund
}

function owedNow(entry: ContributionReturn, payable: boolean): OwedAmount {
  const excess = entry.excessDue - entry.returnedExcess
  return {
    transactionId: entry.transactionId,
    contributor: entry.contributor,
    amount: excess + (payable ? refundLeft(entry) : 0n),
  }
}

function creditsByAccount(owed: readonly OwedAmount[]): UsdcMovement[] {
  const totals = new Map<string, bigint>()
  for (const { contributor, amount } of owed) {
    if (amount > 0n) totals.set(contributor, (totals.get(contributor) ?? 0n) + amount)
  }
  return [...totals].map(([account, amount]) => ({ account, amount }))
}

function returnKindFor(refunding: boolean, state: GrantStateName): ReturnKind {
  if (!refunding) return 'excess'
  return state === 'expired' ? 'expired' : 'unspent'
}

function closedMessage(ledger: GrantLedger, grantId: string): GrantClosed {
  return {
    v: 1,
    type: 'grant.closed',
    grantId,
    spent: ledger.spent.toString(),
    refunds: ledger.returns.flatMap((entry) =>
      entry.credits.map((credit) => ({
        to: credit.account,
        amount: credit.amount.toString(),
        txId: entry.transactionId,
      })),
    ),
  }
}

function idleStatus(ledger: GrantLedger, now: number): ClosingStatus {
  if (ledger.closedPosted) return 'closed'
  if (isEnding(ledger, now)) return 'waiting_for_reservations'
  if (ledger.state === 'active') return 'running'
  if (ledger.state === 'expired' && ledger.contributions.length === 0) return 'nothing_to_return'
  return 'not_started'
}

function blockers(ledger: GrantLedger): NeedsOperatorReason[] {
  const reasons: NeedsOperatorReason[] = []
  if (ledger.unexpectedDebits.length > 0) reasons.push('unexpected_debit')
  if (ledger.returnProblems.length > 0) reasons.push('unrecognised_return')
  return reasons
}

export function withOperatorReasons(
  plan: ClosingPlan,
  reasons: readonly NeedsOperatorReason[],
): ClosingPlan {
  if (reasons.length === 0) return plan
  return {
    ...plan,
    step: NO_STEP,
    status: 'stopped',
    needsOperator: [...plan.needsOperator, ...reasons],
  }
}

type Planning = {
  ledger: GrantLedger
  now: number
  payable: boolean
  plan: (step: ClosingStep, status: ClosingStatus) => ClosingPlan
  stop: (...reasons: NeedsOperatorReason[]) => ClosingPlan
}

function transferPlan(planning: Planning, credits: UsdcMovement[]): ClosingPlan {
  const { ledger, payable, plan, stop } = planning
  if (credits.length > MAX_RETURN_RECIPIENTS) return stop('too_many_recipients')
  if (totalOf(credits) > ledger.balance) return stop('balance_short')
  const refunding = payable && ledger.contributionReturns.some((entry) => refundLeft(entry) > 0n)
  const kind = returnKindFor(refunding, ledger.state)
  return plan(
    { action: 'transfer', kind, credits },
    kind === 'excess' ? 'returning_excess' : 'refunding',
  )
}

function closePlan(planning: Planning, grantId: string): ClosingPlan {
  const { ledger, now, payable, plan, stop } = planning
  if (ledger.closedPosted || !payable || ledger.contributions.length === 0) {
    return plan(NO_STEP, idleStatus(ledger, now))
  }
  const message = closedMessage(ledger, grantId)
  const check = validateMessage(message)
  if (!check.ok && check.reason === 'too_large') return stop('closed_message_too_large')
  if (!check.ok) throw new Error(`grant.closed does not validate: ${check.detail}`)
  return plan({ action: 'post_closed', message }, 'posting_closed')
}

export function planClosing(
  ledger: GrantLedger,
  reservations: readonly Reservation[],
  now: number,
): ClosingPlan {
  const reported: readonly NeedsOperatorReason[] =
    ledger.irregular.length > 0 ? ['irregular_credit'] : []
  const payable = refundPayable(ledger, reservations, now)
  const owed = ledger.contributionReturns.map((entry) => owedNow(entry, payable))
  const plan = (step: ClosingStep, status: ClosingStatus): ClosingPlan => ({
    step,
    status,
    needsOperator: reported,
    owed,
  })
  const stop = (...reasons: NeedsOperatorReason[]): ClosingPlan => ({
    ...plan(NO_STEP, 'stopped'),
    needsOperator: [...reported, ...reasons],
  })

  if (!ledger.terms) return plan(NO_STEP, 'not_started')
  const blocking = blockers(ledger)
  if (blocking.length > 0) return stop(...blocking)
  if (!ledger.checkHolds || expiryUnsettled(ledger, now)) return plan(NO_STEP, 'waiting_for_ledger')

  const planning: Planning = { ledger, now, payable, plan, stop }
  const credits = creditsByAccount(owed)
  if (credits.length > 0) return transferPlan(planning, credits)
  return closePlan(planning, ledger.terms.request.grantId)
}
