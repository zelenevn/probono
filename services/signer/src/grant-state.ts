import type { GrantRequest, TopicMessage } from '@probono/shared'
import type { LedgerTransaction } from './mirror.ts'
import {
  attributeReturns,
  type ContributionReturn,
  type ReturnProblem,
  type ReturnTransfer,
  refundDues,
  returnTransferOf,
} from './returns.ts'

export type GrantStateName = 'awaiting_request' | 'open' | 'active' | 'expired' | 'closed'

export type UsdcMovement = { account: string; amount: bigint }

export type UsdcTransfer = {
  transactionId: string
  consensusTimestamp: string
  memo?: string
  movements: UsdcMovement[]
}

export type GrantIdentity = { grantId: string; accountId: string; labAccountId: string }

export type GrantParties = { operatorAccountId: string; facilitatorFeePayer: string }

export type GrantStateInput = {
  grant: GrantIdentity
  parties: GrantParties
  transfers: UsdcTransfer[]
  messages: TopicMessage[]
  balance: bigint
  now: number
}

export type GrantTerms = {
  budget: bigint
  fundBy: number
  spendBy: number
  request: GrantRequest
  sequenceNumber: number
  consensusTimestamp: string
}

export type Contribution = {
  transactionId: string
  consensusTimestamp: string
  contributor: string
  amount: bigint
  accepted: bigint
  excess: bigint
}

export type IrregularCredit = {
  transactionId: string
  consensusTimestamp: string
  amount: bigint
  debited: string[]
  reason: 'before_terms' | 'not_one_debit'
}

export type Debit = {
  transactionId: string
  consensusTimestamp: string
  amount: bigint
  payer: string
  credited: string[]
}

export const spendingRefusals = [
  'grant_not_active',
  'grant_past_spend_by',
  'grant_result_posted',
  'grant_unexpected_debit',
] as const

export type SpendingRefusal = (typeof spendingRefusals)[number]

export type GrantLedger = {
  state: GrantStateName
  spendingAllowed: boolean
  spendingRefusal: SpendingRefusal | null
  terms: GrantTerms | null
  activatedAt: string | null
  received: bigint
  accepted: bigint
  excess: bigint
  spent: bigint
  refunded: bigint
  unexpected: bigint
  balance: bigint
  checkHolds: boolean
  conserving: boolean
  contributions: Contribution[]
  irregular: IrregularCredit[]
  payments: Debit[]
  refunds: Debit[]
  unexpectedDebits: Debit[]
  resultPosted: boolean
  closedPosted: boolean
  returns: ReturnTransfer[]
  contributionReturns: ContributionReturn[]
  returnProblems: ReturnProblem[]
}

const NANOS_PER_SECOND = 1_000_000_000n

function nanos(consensusTimestamp: string): bigint {
  const [seconds = '0', fraction = ''] = consensusTimestamp.split('.')
  return BigInt(seconds) * NANOS_PER_SECOND + BigInt(fraction.padEnd(9, '0').slice(0, 9))
}

function secondsToNanos(seconds: number): bigint {
  return BigInt(seconds) * NANOS_PER_SECOND
}

function sum(amounts: bigint[]): bigint {
  return amounts.reduce((total, amount) => total + amount, 0n)
}

function minimum(left: bigint, right: bigint): bigint {
  return left < right ? left : right
}

function payerOf(transactionId: string): string {
  return transactionId.split('-')[0] ?? ''
}

export function usdcTransfers(transactions: LedgerTransaction[], tokenId: string): UsdcTransfer[] {
  return transactions
    .filter((transaction) => transaction.result === 'SUCCESS')
    .map((transaction) => {
      const totals = new Map<string, bigint>()
      for (const transfer of transaction.tokenTransfers) {
        if (transfer.tokenId !== tokenId) continue
        totals.set(transfer.account, (totals.get(transfer.account) ?? 0n) + transfer.amount)
      }
      return {
        transactionId: transaction.transactionId,
        consensusTimestamp: transaction.consensusTimestamp,
        memo: transaction.memo,
        movements: [...totals].map(([account, amount]) => ({ account, amount })),
      }
    })
    .filter((transfer) => transfer.movements.length > 0)
}

function byConsensusTime(left: UsdcTransfer, right: UsdcTransfer): number {
  const difference = nanos(left.consensusTimestamp) - nanos(right.consensusTimestamp)
  if (difference !== 0n) return difference < 0n ? -1 : 1
  return left.transactionId.localeCompare(right.transactionId)
}

function uniqueInConsensusOrder(transfers: UsdcTransfer[]): UsdcTransfer[] {
  const seen = new Set<string>()
  return [...transfers].sort(byConsensusTime).filter((transfer) => {
    if (seen.has(transfer.transactionId)) return false
    seen.add(transfer.transactionId)
    return true
  })
}

function inSequenceOrder(messages: TopicMessage[]): TopicMessage[] {
  return [...messages].sort((left, right) => left.sequenceNumber - right.sequenceNumber)
}

export function selectTerms(messages: TopicMessage[], grant: GrantIdentity): GrantTerms | null {
  for (const entry of inSequenceOrder(messages)) {
    const { message } = entry
    if (message.type !== 'grant.request') continue
    if (message.grantId !== grant.grantId || message.account !== grant.accountId) continue
    if (entry.payer !== grant.labAccountId) continue
    return {
      budget: BigInt(message.budget),
      fundBy: message.fundBy,
      spendBy: message.spendBy,
      request: message,
      sequenceNumber: entry.sequenceNumber,
      consensusTimestamp: entry.consensusTimestamp,
    }
  }
  return null
}

function namesGrant(entry: TopicMessage, type: 'grant.closed' | 'grant.result', grantId: string) {
  return entry.message.type === type && entry.message.grantId === grantId
}

function postedBy(
  messages: TopicMessage[],
  type: 'grant.closed' | 'grant.result',
  grantId: string,
  payer: string,
) {
  return messages.some((entry) => entry.payer === payer && namesGrant(entry, type, grantId))
}

type Funding = {
  contributions: Contribution[]
  irregular: IrregularCredit[]
  received: bigint
  activatedAt: string | null
}

function netMovement(transfer: UsdcTransfer, accountId: string): bigint {
  return sum(transfer.movements.filter((m) => m.account === accountId).map((m) => m.amount))
}

function otherAccounts(transfer: UsdcTransfer, accountId: string, sign: 1 | -1): string[] {
  return transfer.movements
    .filter((m) => m.account !== accountId && (sign > 0 ? m.amount > 0n : m.amount < 0n))
    .map((m) => m.account)
    .sort()
}

function countFunding(
  credits: UsdcTransfer[],
  accountId: string,
  terms: GrantTerms | null,
): Funding {
  const funding: Funding = { contributions: [], irregular: [], received: 0n, activatedAt: null }
  let accepted = 0n
  for (const transfer of credits) {
    const amount = netMovement(transfer, accountId)
    const debited = otherAccounts(transfer, accountId, -1)
    const at = {
      transactionId: transfer.transactionId,
      consensusTimestamp: transfer.consensusTimestamp,
    }
    funding.received += amount
    if (!terms || nanos(transfer.consensusTimestamp) < nanos(terms.consensusTimestamp)) {
      funding.irregular.push({ ...at, amount, debited, reason: 'before_terms' })
      continue
    }
    const [contributor] = debited
    if (debited.length !== 1 || !contributor) {
      funding.irregular.push({ ...at, amount, debited, reason: 'not_one_debit' })
      continue
    }
    const late = nanos(transfer.consensusTimestamp) > secondsToNanos(terms.fundBy)
    const taken = funding.activatedAt || late ? 0n : minimum(amount, terms.budget - accepted)
    accepted += taken
    funding.contributions.push({
      ...at,
      contributor,
      amount,
      accepted: taken,
      excess: amount - taken,
    })
    if (!funding.activatedAt && !late && accepted === terms.budget) {
      funding.activatedAt = transfer.consensusTimestamp
    }
  }
  return funding
}

type Spending = { payments: Debit[]; refunds: Debit[]; unexpectedDebits: Debit[] }

function classifyDebits(
  debits: UsdcTransfer[],
  accountId: string,
  parties: GrantParties,
): Spending {
  const spending: Spending = { payments: [], refunds: [], unexpectedDebits: [] }
  for (const transfer of debits) {
    const payer = payerOf(transfer.transactionId)
    const debit: Debit = {
      transactionId: transfer.transactionId,
      consensusTimestamp: transfer.consensusTimestamp,
      amount: -netMovement(transfer, accountId),
      payer,
      credited: otherAccounts(transfer, accountId, 1),
    }
    if (payer === parties.facilitatorFeePayer) spending.payments.push(debit)
    else if (payer === parties.operatorAccountId) spending.refunds.push(debit)
    else spending.unexpectedDebits.push(debit)
  }
  return spending
}

function stateOf(
  terms: GrantTerms | null,
  activatedAt: string | null,
  closed: boolean,
  now: number,
): GrantStateName {
  if (!terms) return 'awaiting_request'
  if (activatedAt) return closed ? 'closed' : 'active'
  return now > terms.fundBy ? 'expired' : 'open'
}

function spendingRefusal(
  state: GrantStateName,
  terms: GrantTerms | null,
  resultPosted: boolean,
  unexpected: bigint,
  now: number,
): SpendingRefusal | null {
  if (state !== 'active' || terms === null) return 'grant_not_active'
  if (now > terms.spendBy) return 'grant_past_spend_by'
  if (resultPosted) return 'grant_result_posted'
  if (unexpected !== 0n) return 'grant_unexpected_debit'
  return null
}

export function deriveGrantState(input: GrantStateInput): GrantLedger {
  const { grant, parties, balance, now } = input
  const messages = inSequenceOrder(input.messages)
  const terms = selectTerms(messages, grant)
  const transfers = uniqueInConsensusOrder(input.transfers)
  const credits = transfers.filter((t) => netMovement(t, grant.accountId) > 0n)
  const debits = transfers.filter((t) => netMovement(t, grant.accountId) < 0n)

  const funding = countFunding(credits, grant.accountId, terms)
  const spending = classifyDebits(debits, grant.accountId, parties)
  const closed = postedBy(messages, 'grant.closed', grant.grantId, parties.operatorAccountId)
  const resultPosted = postedBy(messages, 'grant.result', grant.grantId, grant.labAccountId)
  const state = stateOf(terms, funding.activatedAt, closed, now)

  const accepted = sum(funding.contributions.map((c) => c.accepted))
  const excess =
    sum(funding.contributions.map((c) => c.excess)) + sum(funding.irregular.map((c) => c.amount))
  const spent = sum(spending.payments.map((d) => d.amount))
  const refunded = sum(spending.refunds.map((d) => d.amount))
  const unexpected = sum(spending.unexpectedDebits.map((d) => d.amount))
  const checkHolds = funding.received === spent + refunded + unexpected + balance
  const refusal = spendingRefusal(state, terms, resultPosted, unexpected, now)
  const returns = debits
    .filter((transfer) => payerOf(transfer.transactionId) === parties.operatorAccountId)
    .map((transfer) => returnTransferOf(transfer, grant.accountId))
  const attributed = attributeReturns(
    funding.contributions,
    refundDues(funding.contributions, state, spent),
    returns,
    grant.grantId,
  )

  return {
    state,
    spendingAllowed: refusal === null,
    spendingRefusal: refusal,
    terms,
    activatedAt: funding.activatedAt,
    received: funding.received,
    accepted,
    excess,
    spent,
    refunded,
    unexpected,
    balance,
    checkHolds,
    conserving: checkHolds && unexpected === 0n,
    contributions: funding.contributions,
    irregular: funding.irregular,
    ...spending,
    resultPosted,
    closedPosted: closed,
    returns,
    ...attributed,
  }
}
