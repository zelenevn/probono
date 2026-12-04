import { type GrantClosed, validateMessage } from '@probono/shared'
import type { GrantLedger } from './grant-state.ts'
import { MIRROR_CATCH_UP_SECONDS, type Reservation, spendable } from './reservations.ts'
import type { ContributionReturn, ReturnKind } from './returns.ts'

export const MAX_TOKEN_ADJUSTMENTS = 10
export const MAX_RETURN_RECIPIENTS = MAX_TOKEN_ADJUSTMENTS - 1

export type ReturnCredit = { account: string; amount: bigint }

export type ClosingStep =
  | { action: 'none' }
  | { action: 'transfer'; kind: ReturnKind; credits: ReturnCredit[]; total: bigint }
  | { action: 'post_closed'; message: GrantClosed }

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

export type ClosingPlan = {
  step: ClosingStep
  status: ClosingStatus
  needsOperator: NeedsOperatorReason[]
  owed: bigint[]
}

const NOTHING: ClosingStep = { action: 'none' }

function isEnding(ledger: GrantLedger, now: number): boolean {
  if (ledger.state !== 'active' || !ledger.terms) return false
  return ledger.resultPosted || now > ledger.terms.spendBy
}

function refundPayable(ledger: GrantLedger, reservations: readonly Reservation[], now: number) {
  if (ledger.state === 'expired' || ledger.state === 'closed') return true
  return isEnding(ledger, now) && spendable(ledger, reservations, now).open.length === 0
}

function refundLeft(entry: ContributionReturn): bigint {
  return entry.refundDue - entry.returnedRefund
}

function owedNow(entry: ContributionReturn, payable: boolean): bigint {
  return entry.excessDue - entry.returnedExcess + (payable ? refundLeft(entry) : 0n)
}

function creditsByAccount(entries: readonly ContributionReturn[], owed: readonly bigint[]) {
  const totals = new Map<string, bigint>()
  entries.forEach((entry, index) => {
    const amount = owed[index] ?? 0n
    if (amount > 0n) totals.set(entry.contributor, (totals.get(entry.contributor) ?? 0n) + amount)
  })
  return [...totals].map(([account, amount]) => ({ account, amount }))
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

function expiryUnsettled(ledger: GrantLedger, now: number): boolean {
  if (ledger.state !== 'expired' || !ledger.terms) return false
  return now <= ledger.terms.fundBy + MIRROR_CATCH_UP_SECONDS
}

export function withOperatorReasons(
  plan: ClosingPlan,
  reasons: readonly NeedsOperatorReason[],
): ClosingPlan {
  if (reasons.length === 0) return plan
  return {
    step: NOTHING,
    status: 'stopped',
    needsOperator: [...plan.needsOperator, ...reasons],
    owed: plan.owed,
  }
}

function blockers(ledger: GrantLedger): NeedsOperatorReason[] {
  const reasons: NeedsOperatorReason[] = []
  if (ledger.unexpectedDebits.length > 0) reasons.push('unexpected_debit')
  if (ledger.returnProblems.length > 0) reasons.push('unrecognised_return')
  return reasons
}

export function planClosing(
  ledger: GrantLedger,
  reservations: readonly Reservation[],
  now: number,
): ClosingPlan {
  const needsOperator: NeedsOperatorReason[] =
    ledger.irregular.length > 0 ? ['irregular_credit'] : []
  const payable = refundPayable(ledger, reservations, now)
  const entries = ledger.contributionReturns
  const owed = entries.map((entry) => owedNow(entry, payable))
  const plan = (step: ClosingStep, status: ClosingStatus): ClosingPlan => ({
    step,
    status,
    needsOperator,
    owed,
  })
  const stop = (...reasons: NeedsOperatorReason[]): ClosingPlan => {
    needsOperator.push(...reasons)
    return plan(NOTHING, 'stopped')
  }

  if (!ledger.terms) return plan(NOTHING, 'not_started')
  const blocking = blockers(ledger)
  if (blocking.length > 0) return stop(...blocking)
  if (!ledger.checkHolds || expiryUnsettled(ledger, now)) return plan(NOTHING, 'waiting_for_ledger')

  const credits = creditsByAccount(entries, owed)
  if (credits.length > 0) {
    if (credits.length > MAX_RETURN_RECIPIENTS) return stop('too_many_recipients')
    const total = credits.reduce((sum, credit) => sum + credit.amount, 0n)
    if (total > ledger.balance) return stop('balance_short')
    const refunding = payable && entries.some((entry) => refundLeft(entry) > 0n)
    const kind: ReturnKind = !refunding
      ? 'excess'
      : ledger.state === 'expired'
        ? 'expired'
        : 'unspent'
    return plan(
      { action: 'transfer', kind, credits, total },
      kind === 'excess' ? 'returning_excess' : 'refunding',
    )
  }

  if (ledger.closedPosted || !payable || ledger.contributions.length === 0) {
    return plan(NOTHING, idleStatus(ledger, now))
  }
  const message = closedMessage(ledger, ledger.terms.request.grantId)
  const check = validateMessage(message)
  if (!check.ok && check.reason === 'too_large') return stop('closed_message_too_large')
  if (!check.ok) throw new Error(`grant.closed does not validate: ${check.detail}`)
  return plan({ action: 'post_closed', message }, 'posting_closed')
}
