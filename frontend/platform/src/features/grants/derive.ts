import { consensusToMs, type MirrorTransaction } from '../payments/model'
import { type FeedMessage, type GrantRequest, isType } from './messages'

/**
 * Grants derived from public records, as pure functions. No fetching here: source.ts reads the
 * request feed, the receipt log, ENS and the grant accounts' ledger; this file decides what they
 * mean. The rules (team design for T16, until T15's indexer takes over):
 *
 * - Authorship. A grant.request counts only if its HCS payer is the `hedera.account` of the lab
 *   name it gives, and that name is `<label>.labs.probono.eth`.
 * - Identity. The first verified request with a grantId opens that grant and claims its account;
 *   later requests with the same grantId or account are duplicates.
 * - Money comes only from the ledger: USDC transfers of the grant account. HCS messages annotate.
 * - Contributions are USDC credits to the grant account in consensus order, accepted up to the gap
 *   to the budget while the grant is open and fundBy has not passed. The rest is excess.
 * - States: open → active (accepted reached budget by fundBy) → closed (grant.result or spendBy),
 *   or open → expired (fundBy passed short of budget; the signer returns every contribution).
 * - Invariant: received = spent + refunded + balance.
 */

export const LABS_PARENT = 'labs.probono.eth'
export const DONORS_PARENT = 'donors.probono.eth'

// ---------------------------------------------------------------------------------------------
// Authorship

export type UnverifiedReason = 'not-under-labs' | 'unresolved' | 'account-mismatch'

export type Authorship =
  | { verified: true; labAccount: string }
  | { verified: false; reason: UnverifiedReason; labAccount: string | null }

const childOf = (parent: string) =>
  new RegExp(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?\\.${parent.replace(/\./g, '\\.')}$`)
const isLabName = (name: string) => childOf(LABS_PARENT).test(name)
const isDonorName = (name: string) => childOf(DONORS_PARENT).test(name)

/** Names whose hedera.account must be read to check these messages' authors. */
export function namesToResolve(feed: FeedMessage[]): string[] {
  const names = new Set<string>()
  for (const m of feed) {
    if (m.body.type === 'grant.request' && isLabName(m.body.lab)) names.add(m.body.lab)
    if (m.body.type === 'grant.funding' && isDonorName(m.body.donor)) names.add(m.body.donor)
  }
  return [...names].sort()
}

/**
 * `accounts` holds the hedera.account of each name read at one block: a string, or null when the
 * name does not resolve or has no such record. A name missing from the map was not read.
 */
export function checkAuthor(
  lab: string,
  payer: string | null,
  accounts: ReadonlyMap<string, string | null>,
): Authorship {
  if (!isLabName(lab)) return { verified: false, reason: 'not-under-labs', labAccount: null }
  const labAccount = accounts.get(lab) ?? null
  if (!labAccount) return { verified: false, reason: 'unresolved', labAccount: null }
  if (labAccount !== payer) return { verified: false, reason: 'account-mismatch', labAccount }
  return { verified: true, labAccount }
}

// ---------------------------------------------------------------------------------------------
// Opening grants

export type Opening = {
  request: FeedMessage<GrantRequest>
  author: Authorship
}

/**
 * Verified requests open grants: the first per grantId and per account wins. Unverified requests
 * are kept for the disclosure (and their own page), first per grantId and account, and never
 * shadow a verified grant.
 */
export function openGrants(
  feed: FeedMessage[],
  accounts: ReadonlyMap<string, string | null>,
): { verified: Opening[]; unverified: Opening[]; duplicates: number } {
  const requests = feed
    .filter(isType('grant.request'))
    .sort((a, b) => a.sequence - b.sequence)
    .map((request) => ({ request, author: checkAuthor(request.body.lab, request.payer, accounts) }))

  const ids = new Set<string>()
  const grantAccounts = new Set<string>()
  const claim = (o: Opening) => {
    const { grantId, account } = o.request.body
    if (ids.has(grantId) || grantAccounts.has(account)) return false
    ids.add(grantId)
    grantAccounts.add(account)
    return true
  }
  const verified = requests.filter((o) => o.author.verified && claim(o))
  const unverified = requests.filter((o) => !o.author.verified && claim(o))
  return {
    verified,
    unverified,
    duplicates: requests.length - verified.length - unverified.length,
  }
}

// ---------------------------------------------------------------------------------------------
// Ledger

export type Credit = {
  txId: string
  at: number
  /** The largest USDC debit in the same transaction: the donor. */
  from: string | null
  amount: bigint
}

export type Debit = {
  txId: string
  consensusTimestamp: string
  at: number
  /** The account credited, or null for a debit with no visible USDC recipient. */
  to: string | null
  amount: bigint
  /** The transaction memo, when the Mirror Node gave one. */
  memo?: string | null
}

/** A Mirror Node `memo_base64` as text; null when absent, empty or not UTF-8. */
export function decodeMemo(base64: string | null | undefined): string | null {
  if (!base64) return null
  try {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes) || null
  } catch {
    return null
  }
}

/** Math.min for bigint amounts. */
const minOf = (a: bigint, b: bigint) => (a < b ? a : b)

const byTime = <T extends { at: number; txId: string }>(a: T, b: T) =>
  a.at - b.at || a.txId.localeCompare(b.txId)

/** USDC credits to and debits from `account`, SUCCESS transactions only, in consensus order. */
export function ledgerMoves(
  transactions: MirrorTransaction[],
  account: string,
  tokenId: string,
): { credits: Credit[]; debits: Debit[] } {
  const credits: Credit[] = []
  const debits: Debit[] = []
  const seen = new Set<string>()
  for (const tx of transactions) {
    if (tx.result !== 'SUCCESS' || seen.has(tx.transaction_id)) continue
    seen.add(tx.transaction_id)
    const moves = (tx.token_transfers ?? [])
      .filter((t) => t.token_id === tokenId)
      .map((t) => ({ account: t.account, amount: BigInt(t.amount) }))
    const own = moves.filter((m) => m.account === account).reduce((s, m) => s + m.amount, 0n)
    const at = consensusToMs(tx.consensus_timestamp)
    const memo = decodeMemo(tx.memo_base64)
    if (own > 0n) {
      const debit = moves
        .filter((m) => m.amount < 0n)
        .sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))[0]
      credits.push({ txId: tx.transaction_id, at, from: debit?.account ?? null, amount: own })
    } else if (own < 0n) {
      // Split the debit over the accounts it credited; anything not visibly credited has no `to`.
      let left = -own
      for (const m of moves.filter((x) => x.amount > 0n && x.account !== account)) {
        const part = minOf(m.amount, left)
        if (part <= 0n) break
        debits.push({
          txId: tx.transaction_id,
          consensusTimestamp: tx.consensus_timestamp,
          at,
          to: m.account,
          amount: part,
          memo,
        })
        left -= part
      }
      if (left > 0n) {
        debits.push({
          txId: tx.transaction_id,
          consensusTimestamp: tx.consensus_timestamp,
          at,
          to: null,
          amount: left,
          memo,
        })
      }
    }
  }
  return { credits: credits.sort(byTime), debits: debits.sort(byTime) }
}

// ---------------------------------------------------------------------------------------------
// One grant

export type GrantStatus = 'open' | 'active' | 'closed' | 'expired'

export type Contribution = Credit & {
  accepted: bigint
  excess: bigint
  /** Why some or all of it is excess. */
  excessReason: 'over-budget' | 'after-funding' | 'late' | null
  /** Donor ENS name from a grant.funding message whose author owns that name. */
  donorName: string | null
  funding: { topicId: string; sequence: number } | null
}

export type DebitKind = 'spending' | 'refund' | 'other'
export type ClassifiedDebit = Debit & { kind: DebitKind }

export type Warning =
  | { kind: 'invariant'; received: bigint; spent: bigint; refunded: bigint; balance: bigint }
  | { kind: 'other-debit'; txId: string; amount: bigint; to: string | null }
  | { kind: 'spend-outside-window'; txId: string }

export type DerivedGrant = {
  request: FeedMessage<GrantRequest>
  author: Authorship
  status: GrantStatus
  openedAt: number
  fundBy: number
  spendBy: number
  /** When accepted contributions reached the budget, if they did by fundBy. */
  fundedAt: number | null
  closedAt: number | null
  closedBy: 'result' | 'spendBy' | 'fundBy' | null
  budget: bigint
  received: bigint
  accepted: bigint
  excess: bigint
  spent: bigint
  refunded: bigint
  other: bigint
  /** Ledger balance of the grant account, or null if it was not read. */
  balance: bigint | null
  /** Still to go back to donors: excess, or everything unspent once the grant has ended. */
  refundDue: bigint
  contributions: Contribution[]
  debits: ClassifiedDebit[]
  result: FeedMessage<Extract<FeedMessage['body'], { type: 'grant.result' }>> | null
  closedRecord: FeedMessage<Extract<FeedMessage['body'], { type: 'grant.closed' }>> | null
  /** HCS messages about this grant that count, in topic order. */
  records: FeedMessage[]
  warnings: Warning[]
}

export type GrantInputs = {
  opening: Opening
  /** Every valid message on the request feed (decoded, any author). */
  feed: FeedMessage[]
  credits: Credit[]
  debits: Debit[]
  balance: bigint | null
  /** Accounts that receive provider payments (hedera.account of the directory's providers). */
  providerAccounts: ReadonlySet<string>
  /** hedera.account per donor name, read with the lab names. */
  accounts: ReadonlyMap<string, string | null>
  now: number
}

export function deriveGrant({
  opening,
  feed,
  credits,
  debits,
  balance,
  providerAccounts,
  accounts,
  now,
}: GrantInputs): DerivedGrant {
  const { request, author } = opening
  const r = request.body
  const budget = BigInt(r.budget)
  const fundBy = r.fundBy * 1000
  const spendBy = r.spendBy * 1000
  const labAccount = request.payer

  const about = feed.filter((m) => m.body.grantId === r.grantId && m.sequence > request.sequence)

  // Contributions: accepted up to the gap while open and not past fundBy.
  let accepted = 0n
  let fundedAt: number | null = null
  const contributions: Contribution[] = credits.map((c) => {
    let take = 0n
    let excessReason: Contribution['excessReason'] = null
    if (fundedAt !== null) excessReason = 'after-funding'
    else if (c.at > fundBy) excessReason = 'late'
    else {
      const gap = budget - accepted
      take = minOf(c.amount, gap)
      accepted += take
      if (take < c.amount) excessReason = 'over-budget'
      if (accepted >= budget) fundedAt = c.at
    }
    return {
      ...c,
      accepted: take,
      excess: c.amount - take,
      excessReason,
      donorName: null,
      funding: null,
    }
  })

  // grant.funding annotates a contribution when its author owns the donor name it gives.
  for (const m of about.filter(isType('grant.funding'))) {
    const c = contributions.find((x) => x.txId === m.body.txId)
    if (!c || c.donorName || c.amount !== BigInt(m.body.amount)) continue
    const owner = accounts.get(m.body.donor)
    if (!isDonorName(m.body.donor) || !owner || owner !== m.payer || owner !== c.from) continue
    c.donorName = m.body.donor
    c.funding = { topicId: m.topicId, sequence: m.sequence }
  }

  // grant.result from the lab, after activation, closes the grant.
  const fromLab = (m: FeedMessage) => labAccount !== null && m.payer === labAccount
  const funded = fundedAt as number | null
  const result =
    about
      .filter(isType('grant.result'))
      .find((m) => fromLab(m) && funded !== null && m.consensusAt >= funded) ?? null
  const closedRecord = about.filter(isType('grant.closed')).find(fromLab) ?? null

  let status: GrantStatus = 'open'
  let closedAt: number | null = null
  let closedBy: DerivedGrant['closedBy'] = null
  if (funded !== null) {
    status = 'active'
    const ends = [
      ...(result ? [{ at: result.consensusAt, by: 'result' as const }] : []),
      ...(now > spendBy ? [{ at: spendBy, by: 'spendBy' as const }] : []),
    ].sort((a, b) => a.at - b.at)
    const end = ends[0]
    if (end) {
      status = 'closed'
      closedAt = end.at
      closedBy = end.by
    }
  } else if (now > fundBy) {
    status = 'expired'
    closedAt = fundBy
    closedBy = 'fundBy'
  }

  // Debits: to a provider is spending, back to a contributor is a refund, anything else is other.
  const contributors = new Set(credits.flatMap((c) => (c.from ? [c.from] : [])))
  const classified: ClassifiedDebit[] = debits.map((d) => ({
    ...d,
    kind:
      d.to && providerAccounts.has(d.to)
        ? 'spending'
        : d.to && contributors.has(d.to)
          ? 'refund'
          : 'other',
  }))
  const total = (kind: DebitKind) =>
    classified.filter((d) => d.kind === kind).reduce((s, d) => s + d.amount, 0n)
  const spent = total('spending')
  const refunded = total('refund')
  const other = total('other')
  const received = credits.reduce((s, c) => s + c.amount, 0n)
  const excess = received - accepted

  const warnings: Warning[] = []
  for (const d of classified) {
    if (d.kind === 'other')
      warnings.push({ kind: 'other-debit', txId: d.txId, amount: d.amount, to: d.to })
    if (d.kind === 'spending') {
      const inWindow = funded !== null && d.at >= funded && d.at <= (closedAt ?? spendBy)
      if (!inWindow) warnings.push({ kind: 'spend-outside-window', txId: d.txId })
    }
  }
  if (balance !== null && received !== spent + refunded + balance) {
    warnings.push({ kind: 'invariant', received, spent, refunded, balance })
  }

  const ended = status === 'closed' || status === 'expired'
  const owed = ended ? received - spent : excess
  const refundDue = owed > refunded ? owed - refunded : 0n

  const records = [
    request,
    ...contributions.flatMap((c) =>
      c.funding ? about.filter((m) => m.sequence === c.funding?.sequence) : [],
    ),
    ...(result ? [result] : []),
    ...(closedRecord ? [closedRecord] : []),
  ].sort((a, b) => a.sequence - b.sequence)

  return {
    request,
    author,
    status,
    openedAt: request.consensusAt,
    fundBy,
    spendBy,
    fundedAt: funded,
    closedAt,
    closedBy,
    budget,
    received,
    accepted,
    excess,
    spent,
    refunded,
    other,
    balance,
    refundDue,
    contributions,
    debits: classified,
    result,
    closedRecord,
    records,
    warnings,
  }
}
