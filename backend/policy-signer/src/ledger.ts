import { MirrorNodeError, type TopicMessage } from '@probono/shared'
import { type ClosingPlan, type ClosingStep, totalOf } from './closing.ts'
import {
  type Contribution,
  type Debit,
  deriveGrantState,
  type GrantLedger,
  type GrantParties,
  type IrregularCredit,
  type UsdcMovement,
  usdcTransfers,
} from './grant-state.ts'
import {
  fetchAccount,
  fetchAccountTransactions,
  fetchTokenBalance,
  type MirrorOptions,
} from './mirror.ts'
import type { GrantRecord } from './registry.ts'
import type { Reservation, Spendable } from './reservations.ts'
import type { ContributionReturn, ReturnTransfer } from './returns.ts'

export type LedgerSources = {
  mirror: MirrorOptions
  readFeed: () => Promise<TopicMessage[]>
  now: () => number
  tokenId: string
  parties: GrantParties
}

export const AWAITING_REQUEST_COUNTS_FOR_SECONDS = 30 * 60

type DerivedGrant = { ledger: GrantLedger; createdTimestamp: string }

function aboutGrant(entry: TopicMessage, grantId: string): boolean {
  return 'grantId' in entry.message && entry.message.grantId === grantId
}

async function deriveFromLedger(
  record: GrantRecord,
  feed: TopicMessage[],
  sources: LedgerSources,
): Promise<DerivedGrant> {
  const account = await fetchAccount(record.accountId, sources.mirror)
  const transactions = await fetchAccountTransactions(
    record.accountId,
    account.createdTimestamp,
    sources.mirror,
  )
  const balance = await fetchTokenBalance(record.accountId, sources.tokenId, sources.mirror)
  const ledger = deriveGrantState({
    grant: record,
    parties: sources.parties,
    transfers: usdcTransfers(transactions, sources.tokenId),
    messages: feed.filter((entry) => aboutGrant(entry, record.grantId)),
    balance,
    now: sources.now(),
  })
  return { ledger, createdTimestamp: account.createdTimestamp }
}

export async function ledgerFromFeed(
  record: GrantRecord,
  feed: TopicMessage[],
  sources: LedgerSources,
): Promise<GrantLedger> {
  return (await deriveFromLedger(record, feed, sources)).ledger
}

export async function loadGrantLedger(
  record: GrantRecord,
  sources: LedgerSources,
): Promise<GrantLedger> {
  return ledgerFromFeed(record, await sources.readFeed(), sources)
}

function secondsOf(consensusTimestamp: string): number {
  return Number(consensusTimestamp.split('.')[0])
}

function countsTowardLimit({ ledger, createdTimestamp }: DerivedGrant, now: number): boolean {
  switch (ledger.state) {
    case 'awaiting_request':
      return now - secondsOf(createdTimestamp) <= AWAITING_REQUEST_COUNTS_FOR_SECONDS
    case 'open':
      return true
    case 'active':
      return ledger.terms !== null && now <= ledger.terms.spendBy
    case 'expired':
    case 'closed':
      return false
  }
}

async function orIfMirrorFails<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof MirrorNodeError) return fallback
    throw error
  }
}

export async function countOpenGrants(
  records: GrantRecord[],
  sources: LedgerSources,
): Promise<number> {
  if (records.length === 0) return 0
  const feed = await orIfMirrorFails(() => sources.readFeed(), null)
  if (!feed) return records.length
  let open = 0
  for (const record of records) {
    const counts = await orIfMirrorFails(
      async () => countsTowardLimit(await deriveFromLedger(record, feed, sources), sources.now()),
      true,
    )
    if (counts) open += 1
  }
  return open
}

export async function countCreatedSince(
  records: GrantRecord[],
  since: number,
  sources: LedgerSources,
  known: Map<string, number> = new Map(),
): Promise<number> {
  let created = 0
  for (const record of records) {
    let at = known.get(record.accountId)
    if (at === undefined) {
      const account = await orIfMirrorFails(
        () => fetchAccount(record.accountId, sources.mirror),
        null,
      )
      if (account) {
        at = secondsOf(account.createdTimestamp)
        known.set(record.accountId, at)
      }
    }
    if (at === undefined || at >= since) created += 1
  }
  return created
}

function contributionView(
  contribution: Contribution,
  entry: ContributionReturn | undefined,
  owed: bigint,
) {
  const returned = entry ? entry.returnedExcess + entry.returnedRefund : 0n
  return {
    contributor: contribution.contributor,
    amount: contribution.amount.toString(),
    accepted: contribution.accepted.toString(),
    excess: contribution.excess.toString(),
    returned: returned.toString(),
    owed: owed.toString(),
    transactionId: contribution.transactionId,
    consensusTimestamp: contribution.consensusTimestamp,
  }
}

function irregularView(credit: IrregularCredit) {
  return { ...credit, amount: credit.amount.toString() }
}

function debitView(debit: Debit) {
  return { ...debit, amount: debit.amount.toString() }
}

function termsView(ledger: GrantLedger) {
  if (!ledger.terms) return null
  const { request, sequenceNumber, consensusTimestamp } = ledger.terms
  return {
    budget: request.budget,
    fundBy: request.fundBy,
    spendBy: request.spendBy,
    lab: request.lab,
    title: request.title,
    specUri: request.specUri,
    specHash: request.specHash,
    plan: request.plan,
    requestSequenceNumber: sequenceNumber,
    requestConsensusTimestamp: consensusTimestamp,
  }
}

function creditView(credit: UsdcMovement) {
  return { account: credit.account, amount: credit.amount.toString() }
}

function returnView(entry: ReturnTransfer) {
  return {
    transactionId: entry.transactionId,
    consensusTimestamp: entry.consensusTimestamp,
    memo: entry.memo,
    kind: entry.label?.kind ?? null,
    credits: entry.credits.map(creditView),
  }
}

function stepView(step: ClosingStep) {
  switch (step.action) {
    case 'none':
      return { action: step.action }
    case 'transfer':
      return {
        action: step.action,
        kind: step.kind,
        credits: step.credits.map(creditView),
        total: totalOf(step.credits).toString(),
      }
    case 'post_closed':
      return { action: step.action, message: step.message }
  }
}

function closingView(plan: ClosingPlan) {
  return { status: plan.status, needsOperator: plan.needsOperator, nextStep: stepView(plan.step) }
}

function reservationView(reservation: Reservation) {
  return {
    transactionId: reservation.transactionId,
    amount: reservation.amount.toString(),
    lapsesAt: reservation.lapsesAt,
  }
}

function contributionViews(ledger: GrantLedger, plan: ClosingPlan) {
  const returns = new Map(ledger.contributionReturns.map((entry) => [entry.transactionId, entry]))
  const owed = new Map(plan.owed.map((entry) => [entry.transactionId, entry.amount]))
  return ledger.contributions.map((contribution) =>
    contributionView(
      contribution,
      returns.get(contribution.transactionId),
      owed.get(contribution.transactionId) ?? 0n,
    ),
  )
}

export function grantView(
  record: GrantRecord,
  ledger: GrantLedger,
  room: Spendable,
  plan: ClosingPlan,
) {
  return {
    grantId: record.grantId,
    account: record.accountId,
    labAccountId: record.labAccountId,
    state: ledger.state,
    spendingAllowed: ledger.spendingAllowed,
    terms: termsView(ledger),
    activatedAt: ledger.activatedAt,
    received: ledger.received.toString(),
    accepted: ledger.accepted.toString(),
    excess: ledger.excess.toString(),
    spent: ledger.spent.toString(),
    refunded: ledger.refunded.toString(),
    unexpected: ledger.unexpected.toString(),
    balance: ledger.balance.toString(),
    reserved: room.reserved.toString(),
    spendable: room.spendable.toString(),
    reservations: room.open.map(reservationView),
    checkHolds: ledger.checkHolds,
    conserving: ledger.conserving,
    contributions: contributionViews(ledger, plan),
    irregular: ledger.irregular.map(irregularView),
    payments: ledger.payments.map(debitView),
    refunds: ledger.refunds.map(debitView),
    unexpectedDebits: ledger.unexpectedDebits.map(debitView),
    returns: ledger.returns.map(returnView),
    closing: closingView(plan),
  }
}

export type GrantView = ReturnType<typeof grantView>
