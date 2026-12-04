import type { TopicMessage } from '@probono/shared'
import {
  type Contribution,
  type Debit,
  deriveGrantState,
  type GrantLedger,
  type GrantParties,
  type IrregularCredit,
  usdcTransfers,
} from './grant-state.ts'
import {
  fetchAccount,
  fetchAccountTransactions,
  fetchTokenBalance,
  type MirrorOptions,
} from './mirror.ts'
import type { GrantRecord } from './registry.ts'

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

export async function loadGrantLedger(
  record: GrantRecord,
  sources: LedgerSources,
): Promise<GrantLedger> {
  return (await deriveFromLedger(record, await sources.readFeed(), sources)).ledger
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

async function readFeedOrNull(sources: LedgerSources): Promise<TopicMessage[] | null> {
  try {
    return await sources.readFeed()
  } catch {
    return null
  }
}

async function countsOrOpen(record: GrantRecord, feed: TopicMessage[], sources: LedgerSources) {
  try {
    return countsTowardLimit(await deriveFromLedger(record, feed, sources), sources.now())
  } catch {
    return true
  }
}

export async function countOpenGrants(
  records: GrantRecord[],
  sources: LedgerSources,
): Promise<number> {
  if (records.length === 0) return 0
  const feed = await readFeedOrNull(sources)
  if (!feed) return records.length
  let open = 0
  for (const record of records) {
    if (await countsOrOpen(record, feed, sources)) open += 1
  }
  return open
}

function contributionView(contribution: Contribution) {
  return {
    contributor: contribution.contributor,
    amount: contribution.amount.toString(),
    accepted: contribution.accepted.toString(),
    excess: contribution.excess.toString(),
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

export function grantView(record: GrantRecord, ledger: GrantLedger, reserved: bigint) {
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
    reserved: reserved.toString(),
    checkHolds: ledger.checkHolds,
    conserving: ledger.conserving,
    contributions: ledger.contributions.map(contributionView),
    irregular: ledger.irregular.map(irregularView),
    payments: ledger.payments.map(debitView),
    refunds: ledger.refunds.map(debitView),
    unexpectedDebits: ledger.unexpectedDebits.map(debitView),
  }
}

export type GrantView = ReturnType<typeof grantView>
