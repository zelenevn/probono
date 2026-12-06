import { config } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { integerAmount, type MirrorOptions, mirrorGet, mirrorUrl } from './mirror.ts'
import { isRecord } from './patterns.ts'
import { readServing } from './provider-store.ts'
import { type ReferenceRate, referenceOut } from './treasury-policy.ts'
import { formatUsdc, usdcUnits } from './usdc.ts'

const HOUR_MS = 3_600_000
const MAX_WINDOW_HOURS = 720
const PAGE_LIMIT = 100
const MAX_PAGES = 100
const NS_PER_MS = 1_000_000n

export type EarningsDeps = {
  account: string
  dir: string
  now: () => number
  mirror: MirrorOptions
  exchangeRate: () => Promise<ReferenceRate>
  feePerCall: bigint
}

type Tally = { credited: bigint; credits: number; fees: bigint; feeTransactions: number }

export type SinceDecision = {
  from: string
  hours: string
  revenue: { units: bigint; credits: number; source: string }
  fees: { tinybar: bigint; transactions: number; usdcUnits: bigint; source: string }
  feePerCreditUnits: bigint | null
  cost: { units: bigint; costPerHourUsdc: string; source: string }
  profit: { units: bigint }
  expected: { profitUnits: bigint; calls: string; decisionId: string }
}

export type BeforeDecision = {
  from: string
  until: string
  revenue: { units: bigint; credits: number }
  fees: { tinybar: bigint; transactions: number; usdcUnits: bigint }
  feePerCreditUnits: bigint | null
  note: string
}

export type EarningsRate = ReferenceRate & { readAt: string; source: string }

export type ProviderEarnings = {
  account: string
  sinceHours: number
  from: string
  until: string
  serving: { model: string; decisionId: string; appliedAt: string } | null
  sinceDecision: SinceDecision | null
  sinceDecisionNote: string | null
  beforeDecision: BeforeDecision
  exchangeRate: EarningsRate
  warnings: string[]
}

const BEFORE_NOTE =
  'Received inside the hours asked for but before the current decision was applied; not part of the profit.'

const NOTHING_APPLIED =
  'No decision has been applied, so there is no profit to report: everything in the window is listed as before the decision.'

function feePerCredit(tally: Tally, rate: ReferenceRate): bigint | null {
  if (tally.credits === 0) return null
  const num = tally.fees * BigInt(rate.centEquivalent)
  const den = BigInt(rate.hbarEquivalent) * 10_000n * BigInt(tally.credits)
  return (num + den - 1n) / den
}

const WARN_ABOVE_BPS = 12_000n

function feeWarnings(observed: bigint | null, policyFee: bigint, where: string): string[] {
  if (observed === null || observed * 10_000n <= policyFee * WARN_ABOVE_BPS) return []
  return [
    `The fees came to ${formatUsdc(observed)} USDC per credit ${where}, more than 20% above the policy’s feePerCallUsdc of ${formatUsdc(policyFee)} USDC; the decision function counts the policy’s figure, so set feePerCallUsdc from the observed one.`,
  ]
}

function emptyTally(): Tally {
  return { credited: 0n, credits: 0, fees: 0n, feeTransactions: 0 }
}

function creditedTo(transfers: unknown[], account: string): bigint {
  let total = 0n
  for (const transfer of transfers) {
    if (
      isRecord(transfer) &&
      transfer.token_id === config.usdc.tokenId &&
      transfer.account === account
    ) {
      total += integerAmount(transfer.amount) ?? 0n
    }
  }
  return total
}

function count(transaction: Record<string, unknown>, account: string, tally: Tally): void {
  const id = typeof transaction.transaction_id === 'string' ? transaction.transaction_id : ''
  if (id.startsWith(`${account}-`)) {
    tally.fees += integerAmount(transaction.charged_tx_fee) ?? 0n
    tally.feeTransactions += 1
  }
  if (transaction.result !== 'SUCCESS' || !Array.isArray(transaction.token_transfers)) return
  const credited = creditedTo(transaction.token_transfers, account)
  if (credited > 0n) {
    tally.credited += credited
    tally.credits += 1
  }
}

const consensusPattern = /^([0-9]+)\.([0-9]{1,9})$/

function consensusNs(transaction: Record<string, unknown>): bigint {
  const text = transaction.consensus_timestamp
  const match = typeof text === 'string' ? consensusPattern.exec(text) : null
  if (!match) {
    throw new ToolsError('mirror_error', 'the Mirror Node lists a transaction without its time')
  }
  return BigInt(match[1] as string) * 1_000_000_000n + BigInt((match[2] as string).padEnd(9, '0'))
}

async function readLedger(
  account: string,
  fromMs: number,
  splitMs: number,
  options: MirrorOptions,
): Promise<{ before: Tally; since: Tally }> {
  const before = emptyTally()
  const since = emptyTally()
  const splitNs = BigInt(splitMs) * NS_PER_MS
  let url: URL | null = mirrorUrl('/api/v1/transactions', options)
  url.searchParams.set('account.id', account)
  url.searchParams.set('timestamp', `gte:${Math.floor(fromMs / 1_000)}.000000000`)
  url.searchParams.set('order', 'asc')
  url.searchParams.set('limit', String(PAGE_LIMIT))
  for (let page = 0; url !== null && page < MAX_PAGES; page += 1) {
    const { status, ok, body } = await mirrorGet(url, options)
    if (!ok) {
      throw new ToolsError('mirror_error', `the Mirror Node answered HTTP ${status} for ${url}`)
    }
    if (!isRecord(body) || !Array.isArray(body.transactions)) {
      throw new ToolsError('mirror_error', `the Mirror Node's ${url} has no transactions list`)
    }
    for (const transaction of body.transactions) {
      if (!isRecord(transaction)) continue
      count(transaction, account, consensusNs(transaction) >= splitNs ? since : before)
    }
    const next = isRecord(body.links) ? body.links.next : null
    url = typeof next === 'string' && next.startsWith('/') ? mirrorUrl(next, options) : null
  }
  return { before, since }
}

export async function providerEarnings(
  sinceHours: number,
  deps: EarningsDeps,
): Promise<ProviderEarnings> {
  if (!Number.isSafeInteger(sinceHours) || sinceHours < 1 || sinceHours > MAX_WINDOW_HOURS) {
    throw new ToolsError(
      'request_invalid',
      `the window must be a whole number of hours from 1 to ${MAX_WINDOW_HOURS}`,
    )
  }
  const untilMs = deps.now()
  const fromMs = untilMs - sinceHours * HOUR_MS
  const serving = await readServing(deps.dir)
  const rate = await deps.exchangeRate()
  const exchangeRate: EarningsRate = {
    ...rate,
    readAt: new Date(untilMs).toISOString(),
    source: `Hedera's exchange rate from the Mirror Node, as the swap's reference price reads it`,
  }
  const startMs = serving ? Math.max(Date.parse(serving.appliedAt), fromMs) : untilMs + 1
  const { before, since } = await readLedger(deps.account, fromMs, startMs, deps.mirror)
  const mirrorNode = deps.mirror.mirrorNodeUrl ?? config.mirrorNodeUrl
  const mirrorSource = `the Mirror Node's transactions of ${deps.account} (${mirrorNode}), a ledger fact`
  const beforeUntil = Math.min(startMs, untilMs)
  const beforeDecision: BeforeDecision = {
    from: new Date(fromMs).toISOString(),
    until: new Date(beforeUntil).toISOString(),
    revenue: { units: before.credited, credits: before.credits },
    fees: {
      tinybar: before.fees,
      transactions: before.feeTransactions,
      usdcUnits: referenceOut(before.fees, rate),
    },
    feePerCreditUnits: feePerCredit(before, rate),
    note: BEFORE_NOTE,
  }
  const base = {
    account: deps.account,
    sinceHours,
    from: new Date(fromMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    beforeDecision,
    exchangeRate,
  }
  if (!serving) {
    return {
      ...base,
      serving: null,
      sinceDecision: null,
      sinceDecisionNote: NOTHING_APPLIED,
      warnings: feeWarnings(
        beforeDecision.feePerCreditUnits,
        deps.feePerCall,
        'over the hours asked for',
      ),
    }
  }
  const servedMs = Math.max(0, untilMs - startMs)
  const perHour = usdcUnits(serving.costPerHourUsdc) ?? 0n
  const cost = (perHour * BigInt(servedMs)) / BigInt(HOUR_MS)
  const feesUsdc = referenceOut(since.fees, rate)
  const sincePerCredit = feePerCredit(since, rate)
  const observed = sincePerCredit ?? beforeDecision.feePerCreditUnits
  const where = sincePerCredit === null ? 'over the hours asked for' : 'since the decision'
  return {
    ...base,
    serving: { model: serving.model, decisionId: serving.decisionId, appliedAt: serving.appliedAt },
    sinceDecision: {
      from: new Date(startMs).toISOString(),
      hours: (servedMs / HOUR_MS).toFixed(3),
      revenue: { units: since.credited, credits: since.credits, source: mirrorSource },
      fees: {
        tinybar: since.fees,
        transactions: since.feeTransactions,
        usdcUnits: feesUsdc,
        source: mirrorSource,
      },
      feePerCreditUnits: sincePerCredit,
      cost: {
        units: cost,
        costPerHourUsdc: serving.costPerHourUsdc,
        source:
          'the owner’s declared costPerHourUsdc, as serving.json recorded it when the decision was applied',
      },
      profit: { units: since.credited - feesUsdc - cost },
      expected: {
        profitUnits: (BigInt(serving.expected.profitPerHour) * BigInt(servedMs)) / BigInt(HOUR_MS),
        calls: ((Number(serving.expected.callsPerHour) * servedMs) / HOUR_MS).toFixed(3),
        decisionId: serving.decisionId,
      },
    },
    sinceDecisionNote: null,
    warnings: feeWarnings(observed, deps.feePerCall, where),
  }
}
