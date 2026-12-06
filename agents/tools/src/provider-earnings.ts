import { config } from '@probono/shared'
import { ToolsError } from './errors.ts'
import { integerAmount, type MirrorOptions, mirrorGet, mirrorUrl } from './mirror.ts'
import { isRecord } from './patterns.ts'
import { readServing } from './provider-store.ts'
import { usdcUnits } from './usdc.ts'

const HOUR_MS = 3_600_000
const MAX_WINDOW_HOURS = 720
const PAGE_LIMIT = 100
const MAX_PAGES = 100

export type EarningsDeps = {
  account: string
  dir: string
  now: () => number
  mirror: MirrorOptions
}

export type ProviderEarnings = {
  account: string
  sinceHours: number
  from: string
  until: string
  revenue: { units: bigint; credits: number; source: string }
  fees: { tinybar: bigint; transactions: number; source: string }
  serving: { model: string; decisionId: string; appliedAt: string } | null
  served: { hours: string }
  cost: { units: bigint; costPerHourUsdc: string | null; source: string }
  profit: { units: bigint }
  expected: { profitUnits: bigint; calls: string; decisionId: string } | null
}

type Tally = { credited: bigint; credits: number; fees: bigint; feeTransactions: number }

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

async function readLedger(account: string, fromMs: number, options: MirrorOptions) {
  const tally: Tally = { credited: 0n, credits: 0, fees: 0n, feeTransactions: 0 }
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
      if (isRecord(transaction)) count(transaction, account, tally)
    }
    const next = isRecord(body.links) ? body.links.next : null
    url = typeof next === 'string' && next.startsWith('/') ? mirrorUrl(next, options) : null
  }
  return tally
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
  const tally = await readLedger(deps.account, fromMs, deps.mirror)
  const serving = await readServing(deps.dir)
  const servedMs = serving
    ? Math.max(0, untilMs - Math.max(Date.parse(serving.appliedAt), fromMs))
    : 0
  const perHour = serving ? (usdcUnits(serving.costPerHourUsdc) ?? 0n) : 0n
  const cost = (perHour * BigInt(servedMs)) / BigInt(HOUR_MS)
  const mirrorNode = deps.mirror.mirrorNodeUrl ?? config.mirrorNodeUrl
  const mirrorSource = `the Mirror Node's transactions of ${deps.account} (${mirrorNode}), a ledger fact`
  return {
    account: deps.account,
    sinceHours,
    from: new Date(fromMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    revenue: { units: tally.credited, credits: tally.credits, source: mirrorSource },
    fees: { tinybar: tally.fees, transactions: tally.feeTransactions, source: mirrorSource },
    serving: serving
      ? { model: serving.model, decisionId: serving.decisionId, appliedAt: serving.appliedAt }
      : null,
    served: { hours: (servedMs / HOUR_MS).toFixed(3) },
    cost: {
      units: cost,
      costPerHourUsdc: serving?.costPerHourUsdc ?? null,
      source:
        'the owner’s declared costPerHourUsdc, as serving.json recorded it when the decision was applied',
    },
    profit: { units: tally.credited - cost },
    expected: serving
      ? {
          profitUnits:
            (BigInt(serving.expected.profitPerHour) * BigInt(servedMs)) / BigInt(HOUR_MS),
          calls: ((Number(serving.expected.callsPerHour) * servedMs) / HOUR_MS).toFixed(3),
          decisionId: serving.decisionId,
        }
      : null,
  }
}
