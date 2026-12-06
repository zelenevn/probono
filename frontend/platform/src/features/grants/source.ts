import type { QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { type AccountRecords, readHederaAccounts } from '../../integrations/ens'
import { env } from '../../integrations/env'
import { IndexerError } from '../../integrations/indexer'
import { probono } from '../../integrations/probono'
import { type Amount, formatAmount } from '../../shared/amount'
import {
  isAccountId,
  type Payment as LedgerPayment,
  matchReceipts,
  mirrorTopicMessages,
  mirrorTransactions,
  type Receipt,
} from '../payments/model'
import { directory } from '../payments/source'
import {
  fetchGrant as fetchSampleGrant,
  fetchGrants as fetchSampleGrants,
  type GrantDetail,
  type GrantSummary,
} from './api'
import {
  type DerivedGrant,
  deriveGrant,
  ledgerMoves,
  namesToResolve,
  type Opening,
  openGrants,
  type UnverifiedReason,
  type Warning,
} from './derive'
import { decodeTopic, type FeedMessage, isType } from './messages'

/**
 * The only module the grant list and grant page read data through.
 *
 * Until T15's indexer is public, grants are derived live in the browser from public records:
 * the request feed and receipt log on HCS and the grant accounts' USDC transfers, all read from
 * the Hedera Mirror Node, plus lab and provider names read from ENS. derive.ts holds the rules.
 * When the indexer ships, replace the bodies of fetchGrantList and fetchGrantDetail with indexer
 * reads that return the same shapes; the pages do not change.
 *
 * With VITE_MOCKS=1 the sample grants (fixtures, served by MSW) are listed after the live ones
 * and badged "Sample", so landing, lab and donor sample links keep working.
 */

export class GrantNotFoundError extends Error {}

export const isNotFound = (error: unknown) =>
  error instanceof GrantNotFoundError || (error instanceof IndexerError && error.status === 404)

export type UnverifiedRequest = {
  grantId: string
  title: string
  lab: string
  /** The account that posted the request. */
  postedBy: string | null
  /** hedera.account in the lab's name, when it has one. */
  labAccount: string | null
  reason: UnverifiedReason
  sequence: number
  topicId: string
  postedAt: string
}

export type GrantList = {
  /** Live grants first, then samples (VITE_MOCKS=1 only). */
  grants: GrantSummary[]
  unverified: UnverifiedRequest[]
  /** Messages on the request feed that are not a valid grant message. */
  ignored: number
  /** Valid requests that reuse a claimed grantId or grant account. */
  duplicates: number
  /** Set when live data could not be read but samples are shown anyway. */
  liveError: string | null
  topicId: string
}

const USDC = probono.usdc
const MAX_PAGES = 50
const links = z.object({ next: z.string().nullable() }).nullish()
const topicPage = mirrorTopicMessages.extend({ links })
const txPage = mirrorTransactions.extend({ links })
const accountInfo = z.object({ account: z.string(), created_timestamp: z.string().nullish() })
const tokenBalances = z.object({
  tokens: z.array(
    z.object({ token_id: z.string(), balance: z.union([z.number().int(), z.string()]) }),
  ),
})

export async function mirrorGet<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal) {
  const res = await fetch(`${probono.mirrorNodeUrl}${path}`, {
    signal,
    headers: { accept: 'application/json' },
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`The Mirror Node answered ${res.status} for ${path.split('?')[0]}.`)
  return schema.parse(await res.json())
}

/** Follow links.next to the end. */
async function allPages<P extends { links?: { next: string | null } | null }>(
  first: string,
  schema: z.ZodType<P>,
  signal?: AbortSignal,
): Promise<{ pages: P[]; complete: boolean }> {
  const pages: P[] = []
  let path: string | null = first
  while (path && pages.length < MAX_PAGES) {
    const page: P | null = await mirrorGet(path, schema, signal)
    if (!page) break
    pages.push(page)
    path = page.links?.next ?? null
  }
  return { pages, complete: path === null }
}

/** Every message on a topic, oldest first. */
export async function readTopic(topicId: string, signal?: AbortSignal) {
  const { pages } = await allPages(
    `/api/v1/topics/${topicId}/messages?order=asc&limit=100`,
    topicPage,
    signal,
  )
  return pages.flatMap((p) => p.messages)
}

/** Lab, donor and plan provider names → hedera.account, read at one block, cached a minute. */
export async function ensAccounts(
  client: QueryClient,
  names: string[],
): Promise<AccountRecords | null> {
  if (names.length === 0) return null
  const query = {
    queryKey: ['ens-accounts', names],
    queryFn: () => readHederaAccounts(names),
    staleTime: 60_000,
  }
  try {
    return await client.fetchQuery(query)
  } catch (err) {
    const cached = client.getQueryData<AccountRecords>(query.queryKey)
    if (cached) return cached
    throw err
  }
}

type Feed = {
  messages: FeedMessage[]
  ignored: number
  verified: Opening[]
  unverified: Opening[]
  duplicates: number
  accounts: Map<string, string | null>
}

async function readFeed(client: QueryClient, signal?: AbortSignal): Promise<Feed> {
  const topic = probono.topics.requests.id
  const { messages, ignored } = decodeTopic(topic, await readTopic(topic, signal), [
    'grant.request',
    'grant.funding',
    'grant.result',
    'grant.closed',
  ])
  const ens = await ensAccounts(client, namesToResolve(messages))
  const accounts = ens?.accounts ?? new Map<string, string | null>()
  return { messages, ignored, accounts, ...openGrants(messages, accounts) }
}

/** A grant account's USDC transfers from its creation, and its USDC balance now. */
async function readLedger(account: string, signal?: AbortSignal) {
  const info = await mirrorGet(`/api/v1/accounts/${account}`, accountInfo, signal)
  if (!info) return { transactions: [], balance: null, complete: true, exists: false }
  const from = info.created_timestamp ? `&timestamp=gte:${info.created_timestamp}` : ''
  const read = async () => {
    const { pages, complete } = await allPages(
      `/api/v1/transactions?account.id=${account}&order=asc&limit=100${from}`,
      txPage,
      signal,
    )
    const tokens = await mirrorGet(
      `/api/v1/accounts/${account}/tokens?token.id=${USDC.tokenId}`,
      tokenBalances,
      signal,
    )
    const row = tokens?.tokens.find((t) => t.token_id === USDC.tokenId)
    return {
      transactions: pages.flatMap((p) => p.transactions),
      balance: row ? BigInt(row.balance) : 0n,
      complete,
      exists: true,
    }
  }
  // Transactions and balance are two reads; a transfer landing between them would look like a
  // broken invariant. Read once more if they disagree, then report what the ledger says.
  const first = await read()
  const { credits, debits } = ledgerMoves(first.transactions, account, USDC.tokenId)
  const net = credits.reduce((s, c) => s + c.amount, 0n) - debits.reduce((s, d) => s + d.amount, 0n)
  return net === first.balance ? first : read()
}

type Providers = {
  accounts: Set<string>
  byName: Map<string, { account: string | null; status: 'active' | 'delisted' | 'unknown' }>
  namesByAccount: Map<string, string>
}

async function readProviders(client: QueryClient): Promise<Providers> {
  const { providers } = await directory(client)
  const result: Providers = { accounts: new Set(), byName: new Map(), namesByAccount: new Map() }
  for (const p of providers) {
    if (!p.resolved) continue
    const account = p.hederaAccount && isAccountId(p.hederaAccount) ? p.hederaAccount : null
    result.byName.set(p.name.toLowerCase(), { account, status: p.status })
    if (!account) continue
    result.accounts.add(account)
    if (!result.namesByAccount.has(account) || p.status === 'active')
      result.namesByAccount.set(account, p.name)
  }
  return result
}

async function readReceipts(signal?: AbortSignal): Promise<Receipt[]> {
  const topic = probono.topics.receipts.id
  const { messages } = decodeTopic(topic, await readTopic(topic, signal), [
    'usage.receipt',
    'policy.decision',
  ])
  return messages.filter(isType('usage.receipt')).map((m) => ({
    sequence: m.sequence,
    consensusAt: m.consensusAt,
    postedBy: m.payer,
    body: m.body,
  }))
}

// ---------------------------------------------------------------------------------------------
// Live grant → page shapes

const usdc = (value: bigint): Amount => ({ value, decimals: USDC.decimals, symbol: 'USDC' })
const iso = (ms: number) => new Date(ms).toISOString()

const REASONS: Record<UnverifiedReason, string> = {
  'not-under-labs': 'Lab name is not under labs.probono.eth',
  unresolved: 'Lab name does not resolve to a Hedera account',
  'account-mismatch': "Posted from an account other than the one in the lab's name",
}
export const unverifiedReason = (r: UnverifiedReason) => REASONS[r]

const money = (v: bigint) => formatAmount(usdc(v))

function warningText(w: Warning): string {
  switch (w.kind) {
    case 'invariant':
      return `The ledger does not add up: received ${money(w.received)} ≠ spent ${money(w.spent)} + refunded ${money(w.refunded)} + balance ${money(w.balance)}.`
    case 'other-debit':
      return `Transaction ${w.txId} moved ${money(w.amount)} out of the grant account to ${w.to ?? 'an unknown account'}, which is neither a provider nor a donor.`
    case 'spend-outside-window':
      return `Provider payment ${w.txId} was made while the grant was not active.`
  }
}

type Context = {
  providers: Providers
  receipts: Receipt[]
  /** hedera.account for plan provider names outside the directory. */
  planAccounts: ReadonlyMap<string, string | null>
  now: number
}

function planSummary(g: DerivedGrant): string {
  const r = g.request.body
  const lines = r.plan.map((l) => `${l.calls} ${l.calls === 1 ? 'call' : 'calls'} to ${l.model}`)
  return `${lines.join(', ')} on ${r.plan.length === 1 ? 'one provider' : `${r.plan.length} providers`}, budget fixed in the lab's request.`
}

function payments(g: DerivedGrant, ctx: Context) {
  const r = g.request.body
  const spending: LedgerPayment[] = g.debits
    .filter((d) => d.kind === 'spending' && d.to)
    .map((d) => ({
      txId: d.txId,
      consensusTimestamp: d.consensusTimestamp,
      consensusAt: d.at,
      payer: r.account,
      payee: d.to as string,
      amount: d.amount,
    }))
  const providerAccounts = new Map(
    [...ctx.providers.byName].flatMap(([name, p]) =>
      p.account ? [[name, p.account] as const] : [],
    ),
  )
  const matched = matchReceipts({
    payments: spending,
    receipts: ctx.receipts,
    providerAccounts,
    now: ctx.now,
  })
  const receiptBySeq = new Map(ctx.receipts.map((x) => [x.sequence, x]))
  return matched.payments
    .sort((a, b) => b.consensusAt - a.consensusAt)
    .map((p) => {
      const name = ctx.providers.namesByAccount.get(p.payee) ?? p.payee
      const receipt = p.receipt !== null ? receiptBySeq.get(p.receipt) : undefined
      const line = r.plan.find(
        (l) => l.provider === name && (!receipt || l.model === receipt.body.model),
      )
      const unit = line ? BigInt(line.unitPrice) : null
      return {
        txId: p.txId,
        provider: { ensName: name, account: p.payee, ensBlock: null },
        model: receipt?.body.model ?? line?.model ?? null,
        calls: unit && unit > 0n && p.amount % unit === 0n ? Number(p.amount / unit) : null,
        unitPrice: unit !== null ? usdc(unit) : null,
        amount: usdc(p.amount),
        status:
          p.state === 'matched'
            ? ('matched' as const)
            : p.state === 'awaiting'
              ? ('settled' as const)
              : ('unmatched' as const),
        createdAt: iso(p.consensusAt),
        receipt:
          p.state === 'matched' && receipt
            ? {
                state: 'recorded' as const,
                sha256: receipt.body.resHash,
                hcs: { topicId: probono.topics.receipts.id, sequence: receipt.sequence },
              }
            : p.state === 'awaiting'
              ? { state: 'pending' as const, sha256: null, hcs: null }
              : { state: 'missing' as const, sha256: null, hcs: null },
      }
    })
}

function toDetail(g: DerivedGrant, ctx: Context, warnings: string[]): GrantDetail {
  const r = g.request.body
  const pays = payments(g, ctx)
  const count = (s: string) => pays.filter((p) => p.status === s).length

  const donors = new Map<
    string,
    { amount: bigint; excess: bigint; refund: bigint; name: string | null; txIds: string[] }
  >()
  for (const c of g.contributions) {
    const key = c.from ?? 'unknown'
    const row = donors.get(key) ?? { amount: 0n, excess: 0n, refund: 0n, name: null, txIds: [] }
    row.amount += c.amount
    row.excess += c.excess
    row.name ??= c.donorName
    row.txIds.push(c.txId)
    donors.set(key, row)
  }
  const refunds = g.debits.filter((d) => d.kind === 'refund' && d.to)
  for (const d of refunds) {
    const row = donors.get(d.to as string)
    if (row) row.refund += d.amount
  }
  const lastRefund = refunds.at(-1)

  const plan = r.plan.map((l) => {
    const known = ctx.providers.byName.get(l.provider)
    const account = known?.account ?? ctx.planAccounts.get(l.provider) ?? null
    return {
      provider: {
        ensName: l.provider,
        account,
        status: known
          ? known.account
            ? known.status
            : ('unresolved' as const)
          : account
            ? ('unknown' as const)
            : ('unresolved' as const),
      },
      model: l.model,
      unitPrice: usdc(BigInt(l.unitPrice)),
      calls: l.calls,
      subtotal: usdc(BigInt(l.calls) * BigInt(l.unitPrice)),
    }
  })
  const planned = plan.reduce((s, l) => s + l.subtotal.value, 0n)
  const label = {
    'grant.request': 'Request',
    'grant.funding': 'Funding',
    'grant.result': 'Result',
    'grant.closed': 'Closing summary',
  } as Record<string, string>

  return {
    id: r.grantId,
    title: r.title,
    summary: planSummary(g),
    field: null,
    sample: false,
    lab: { ensName: r.lab, account: g.request.payer ?? '0.0.0' },
    status: g.status,
    grantAccount: r.account,
    budget: usdc(g.budget),
    raised: usdc(g.accepted),
    spent: usdc(g.spent),
    refunded: usdc(g.refunded),
    donors: [...donors.keys()].filter((k) => k !== 'unknown').length,
    matchedPayments: count('matched'),
    fundingDeadline: iso(g.fundBy),
    spendingDeadline: iso(g.spendBy),
    closedAt: g.closedAt !== null ? iso(g.closedAt) : null,
    warnings,
    task: null,
    spec: { uri: r.specUri, sha256: r.specHash },
    verification: g.author.verified
      ? { verified: true, reason: null }
      : { verified: false, reason: REASONS[g.author.reason] },
    inputs: [],
    openedAt: iso(g.openedAt),
    activatedAt: g.fundedAt !== null ? iso(g.fundedAt) : null,
    fundingClosedAt:
      g.fundedAt !== null ? iso(g.fundedAt) : g.status === 'expired' ? iso(g.fundBy) : null,
    plan: { publishedAt: iso(g.openedAt), lines: plan, reserve: usdc(g.budget - planned) },
    reserved: usdc(0n),
    remaining: usdc(g.balance ?? g.received - g.spent - g.refunded - g.other),
    indexedAt: iso(ctx.now),
    paymentCounts: {
      total: pays.length,
      authorised: 0,
      settled: count('settled'),
      matched: count('matched'),
      unmatched: count('unmatched'),
      expired: 0,
    },
    payments: pays,
    contributions: [...donors].map(([donor, row]) => ({
      donor,
      amount: usdc(row.amount),
      refund: row.refund > 0n ? usdc(row.refund) : null,
      excess: row.excess > 0n ? usdc(row.excess) : null,
      donorName: row.name,
      txIds: row.txIds,
    })),
    excess: usdc(g.excess),
    refund:
      g.refundDue > 0n || g.refunded > 0n
        ? {
            state: g.refundDue > 0n ? ('pending' as const) : ('sent' as const),
            amount: usdc(g.refundDue + g.refunded),
            txId: lastRefund?.txId ?? null,
            sentAt: lastRefund ? iso(lastRefund.at) : null,
          }
        : null,
    refunds: refunds.map((d) => ({
      txId: d.txId,
      to: d.to as string,
      amount: usdc(d.amount),
      at: iso(d.at),
      memo: d.memo ?? null,
    })),
    records: g.records.map((m) => ({
      label: label[m.body.type] ?? m.body.type,
      topicId: m.topicId,
      sequence: m.sequence,
      at: iso(m.consensusAt),
      consensusTimestamp: m.consensusTimestamp,
    })),
    report: g.result
      ? {
          url: g.result.body.resultUri,
          sha256: g.result.body.resultHash,
          mediaType: null,
          sizeBytes: null,
          title: null,
          abstract: null,
          publishedAt: iso(g.result.consensusAt),
          hcs: { topicId: g.result.topicId, sequence: g.result.sequence },
        }
      : null,
  }
}

async function liveGrant(
  client: QueryClient,
  feed: Feed,
  opening: Opening,
  receipts: Receipt[],
  providers: Providers,
  signal?: AbortSignal,
): Promise<GrantDetail> {
  const r = opening.request.body
  const ledger = await readLedger(r.account, signal)
  const { credits, debits } = ledgerMoves(ledger.transactions, r.account, USDC.tokenId)
  const now = Date.now()
  const g = deriveGrant({
    opening,
    feed: feed.messages,
    credits,
    debits,
    balance: ledger.balance,
    providerAccounts: providers.accounts,
    accounts: feed.accounts,
    now,
  })
  const outside = r.plan.map((l) => l.provider).filter((n) => !providers.byName.has(n))
  const planAccounts =
    (await ensAccounts(client, [...new Set(outside)].sort()))?.accounts ?? new Map()
  const warnings = g.warnings.map(warningText)
  if (!ledger.exists)
    warnings.unshift(`The grant account ${r.account} does not exist on the ledger.`)
  if (!ledger.complete)
    warnings.push('Only part of the grant account history was read; totals may be incomplete.')
  return toDetail(g, { providers, receipts, planAccounts, now }, warnings)
}

const toUnverified = (o: Opening): UnverifiedRequest => ({
  grantId: o.request.body.grantId,
  title: o.request.body.title,
  lab: o.request.body.lab,
  postedBy: o.request.payer,
  labAccount: o.author.labAccount,
  reason: o.author.verified ? 'unresolved' : o.author.reason,
  sequence: o.request.sequence,
  topicId: o.request.topicId,
  postedAt: iso(o.request.consensusAt),
})

const asSample = <T extends GrantSummary>(g: T): T => ({ ...g, sample: true })

export async function fetchGrantList(
  client: QueryClient,
  signal?: AbortSignal,
): Promise<GrantList> {
  const live = (async () => {
    const feed = await readFeed(client, signal)
    const [receipts, providers] = await Promise.all([readReceipts(signal), readProviders(client)])
    const grants = await Promise.all(
      feed.verified.map((o) => liveGrant(client, feed, o, receipts, providers, signal)),
    )
    grants.sort((a, b) => b.openedAt.localeCompare(a.openedAt))
    return { feed, grants }
  })()
  const samples = env.mocks ? fetchSampleGrants(signal) : Promise.resolve([])
  const [liveResult, sampleResult] = await Promise.allSettled([live, samples])

  if (liveResult.status === 'rejected' && !env.mocks) throw liveResult.reason
  if (sampleResult.status === 'rejected') throw sampleResult.reason
  const sampleGrants = sampleResult.value.map(asSample)
  if (liveResult.status === 'rejected') {
    const reason = liveResult.reason
    return {
      grants: sampleGrants,
      unverified: [],
      ignored: 0,
      duplicates: 0,
      liveError: reason instanceof Error ? reason.message : String(reason),
      topicId: probono.topics.requests.id,
    }
  }
  const { feed, grants } = liveResult.value
  const liveIds = new Set(grants.map((g) => g.id))
  return {
    grants: [...grants, ...sampleGrants.filter((g) => !liveIds.has(g.id))],
    unverified: feed.unverified.map(toUnverified),
    ignored: feed.ignored,
    duplicates: feed.duplicates,
    liveError: null,
    topicId: probono.topics.requests.id,
  }
}

/** A live grant (verified first, then an unverified request), else a sample with VITE_MOCKS=1. */
export async function fetchGrantDetail(
  client: QueryClient,
  grantId: string,
  signal?: AbortSignal,
): Promise<GrantDetail> {
  let liveError: unknown = null
  try {
    const feed = await readFeed(client, signal)
    const opening =
      feed.verified.find((o) => o.request.body.grantId === grantId) ??
      feed.unverified.find((o) => o.request.body.grantId === grantId)
    if (opening) {
      const [receipts, providers] = await Promise.all([readReceipts(signal), readProviders(client)])
      return await liveGrant(client, feed, opening, receipts, providers, signal)
    }
  } catch (err) {
    if (!env.mocks) throw err
    liveError = err
  }
  if (env.mocks) {
    try {
      return asSample(await fetchSampleGrant(grantId, signal))
    } catch (err) {
      if (liveError && isNotFound(err)) throw liveError
      if (isNotFound(err)) throw new GrantNotFoundError(`No grant ${grantId}.`)
      throw err
    }
  }
  throw new GrantNotFoundError(`No grant ${grantId}.`)
}
