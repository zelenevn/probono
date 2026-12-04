import type { TopicMessage } from '@probono/shared'
import {
  type Contribution,
  type Debit,
  deriveGrantState,
  type GrantLedger,
  type GrantParties,
  type GrantStateName,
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

const openStates: ReadonlySet<GrantStateName> = new Set(['awaiting_request', 'open', 'active'])

function aboutGrant(entry: TopicMessage, grantId: string): boolean {
  return 'grantId' in entry.message && entry.message.grantId === grantId
}

async function deriveFromLedger(
  record: GrantRecord,
  feed: TopicMessage[],
  sources: LedgerSources,
): Promise<GrantLedger> {
  const account = await fetchAccount(record.accountId, sources.mirror)
  const transactions = await fetchAccountTransactions(
    record.accountId,
    account.createdTimestamp,
    sources.mirror,
  )
  const balance = await fetchTokenBalance(record.accountId, sources.tokenId, sources.mirror)
  return deriveGrantState({
    grant: record,
    parties: sources.parties,
    transfers: usdcTransfers(transactions, sources.tokenId),
    messages: feed.filter((entry) => aboutGrant(entry, record.grantId)),
    balance,
    now: sources.now(),
  })
}

export async function loadGrantLedger(
  record: GrantRecord,
  sources: LedgerSources,
): Promise<GrantLedger> {
  return deriveFromLedger(record, await sources.readFeed(), sources)
}

export async function countOpenGrants(
  records: GrantRecord[],
  sources: LedgerSources,
): Promise<number> {
  if (records.length === 0) return 0
  const feed = await sources.readFeed()
  let open = 0
  for (const record of records) {
    const ledger = await deriveFromLedger(record, feed, sources)
    if (openStates.has(ledger.state)) open += 1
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
