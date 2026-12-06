import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import { type EarningsDeps, providerEarnings } from './provider-earnings.ts'
import { writeServing } from './provider-store.ts'

const ACCOUNT = '0.0.100'
const FACILITATOR = '0.0.7162784'
const NOW_MS = 1_796_421_000_000
const HOUR_MS = 3_600_000
const APPLIED_MS = NOW_MS - 2 * HOUR_MS
const USDC = config.usdc.tokenId

function at(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1_000_000).padStart(9, '0')}`
}

function tx(
  id: string,
  ms: number,
  extra: { result?: string; fee?: number; usdc?: [string, number][] } = {},
): Record<string, unknown> {
  return {
    transaction_id: id,
    consensus_timestamp: at(ms),
    result: extra.result ?? 'SUCCESS',
    charged_tx_fee: extra.fee ?? 100_000,
    token_transfers: (extra.usdc ?? []).map(([account, amount]) => ({
      token_id: USDC,
      account,
      amount,
    })),
  }
}

const firstPage = {
  transactions: [
    tx(`${FACILITATOR}-1796403000-000000001`, NOW_MS - 5 * HOUR_MS, {
      usdc: [
        ['0.0.9001', -1_000],
        [ACCOUNT, 1_000],
      ],
    }),
    tx(`${ACCOUNT}-1796406600-000000002`, NOW_MS - 4 * HOUR_MS, { fee: 500_000 }),
    tx(`${FACILITATOR}-1796410000-000000003`, NOW_MS - 3 * HOUR_MS, {
      result: 'INSUFFICIENT_TOKEN_BALANCE',
      usdc: [[ACCOUNT, 5_000]],
    }),
  ],
  links: { next: '/api/v1/transactions?account.id=0.0.100&page=2' },
}

const secondPage = {
  transactions: [
    tx(`${FACILITATOR}-1796413800-000000004`, APPLIED_MS, { usdc: [[ACCOUNT, 1_900]] }),
    tx(`${ACCOUNT}-1796417400-000000005`, NOW_MS - HOUR_MS, {
      fee: 1_000_000,
      usdc: [[ACCOUNT, -200]],
    }),
    tx(`${FACILITATOR}-1796419200-000000006`, NOW_MS - HOUR_MS / 2, { usdc: [[ACCOUNT, 600]] }),
  ],
  links: { next: null },
}

let asked: URL[]
let dir: string

const RATE = { centEquivalent: 126_000, hbarEquivalent: 30_000 }

function deps(
  pages: [unknown, unknown] = [firstPage, secondPage],
  exchangeRate: EarningsDeps['exchangeRate'] = async () => RATE,
  feePerCall = 200n,
): EarningsDeps {
  const fetch = (async (input: string | URL) => {
    const url = new URL(input)
    asked.push(url)
    const body = url.searchParams.get('page') === '2' ? pages[1] : pages[0]
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof globalThis.fetch
  return {
    account: ACCOUNT,
    dir,
    now: () => NOW_MS,
    mirror: { fetch, mirrorNodeUrl: 'http://mirror.test' },
    exchangeRate,
    feePerCall,
  }
}

async function served(appliedMs: number): Promise<void> {
  await writeServing(dir, {
    model: 'llama3.2:3b',
    prices: [{ max_output_tokens: 512, amount: '1900' }],
    maxInFlight: 1,
    decisionId: 'serve-0123456789abcdef',
    expected: { callsPerHour: '1.000', profitPerHour: '900' },
    costPerHourUsdc: '0.001',
    appliedAt: new Date(appliedMs).toISOString(),
  })
}

beforeEach(async () => {
  asked = []
  dir = await mkdtemp(join(tmpdir(), 'provider-earnings-'))
})

describe('providerEarnings', () => {
  it('reads the whole window asked for from the Mirror Node, page by page', async () => {
    await providerEarnings(24, deps())
    const first = asked[0] as URL
    expect(first.pathname).toBe('/api/v1/transactions')
    expect(first.searchParams.get('account.id')).toBe(ACCOUNT)
    const since = (NOW_MS - 24 * HOUR_MS) / 1000
    expect(first.searchParams.get('timestamp')).toBe(`gte:${since}.000000000`)
    expect(asked).toHaveLength(2)
  })

  it('counts revenue, fees and cost from the decision on, and keeps what came before apart', async () => {
    await served(APPLIED_MS)
    const earnings = await providerEarnings(24, deps())
    expect(earnings).toMatchObject({
      from: new Date(NOW_MS - 24 * HOUR_MS).toISOString(),
      until: new Date(NOW_MS).toISOString(),
      serving: { model: 'llama3.2:3b', decisionId: 'serve-0123456789abcdef' },
      sinceDecision: {
        from: new Date(APPLIED_MS).toISOString(),
        hours: '2.000',
        revenue: { units: 2_500n, credits: 2 },
        fees: { tinybar: 1_000_000n, transactions: 1, usdcUnits: 420n },
        feePerCreditUnits: 210n,
        cost: { units: 2_000n, costPerHourUsdc: '0.001' },
        profit: { units: 80n },
        expected: { profitUnits: 1_800n, calls: '2.000', decisionId: 'serve-0123456789abcdef' },
      },
      sinceDecisionNote: null,
      beforeDecision: {
        from: new Date(NOW_MS - 24 * HOUR_MS).toISOString(),
        until: new Date(APPLIED_MS).toISOString(),
        revenue: { units: 1_000n, credits: 1 },
        fees: { tinybar: 500_000n, transactions: 1, usdcUnits: 210n },
        feePerCreditUnits: 210n,
      },
      exchangeRate: { ...RATE, readAt: new Date(NOW_MS).toISOString() },
    })
    expect(earnings.sinceDecision?.revenue.source).toMatch(/Mirror Node.*ledger/)
    expect(earnings.sinceDecision?.cost.source).toMatch(/owner/)
    expect(earnings.beforeDecision.note).toMatch(/not part of the profit/)
  })

  it('counts a credit made exactly when the decision was applied as earned under it', async () => {
    await served(APPLIED_MS)
    const earnings = await providerEarnings(24, deps())
    expect(earnings.sinceDecision?.revenue.units).toBe(2_500n)
    expect(earnings.beforeDecision.revenue.units).toBe(1_000n)
  })

  it('starts at the window when the decision is older than it', async () => {
    await served(NOW_MS - 100 * HOUR_MS)
    const earnings = await providerEarnings(6, deps())
    expect(earnings).toMatchObject({
      sinceDecision: {
        from: new Date(NOW_MS - 6 * HOUR_MS).toISOString(),
        hours: '6.000',
        revenue: { units: 3_500n, credits: 3 },
        cost: { units: 6_000n },
      },
      beforeDecision: { revenue: { units: 0n, credits: 0 }, fees: { tinybar: 0n } },
    })
  })

  it('has no profit part when nothing has been applied, and says so', async () => {
    const earnings = await providerEarnings(24, deps())
    expect(earnings.serving).toBeNull()
    expect(earnings.sinceDecision).toBeNull()
    expect(earnings.sinceDecisionNote).toMatch(/no decision has been applied/i)
    expect(earnings.beforeDecision).toMatchObject({
      until: new Date(NOW_MS).toISOString(),
      revenue: { units: 3_500n, credits: 3 },
      fees: { tinybar: 1_500_000n, transactions: 2, usdcUnits: 630n },
    })
  })

  it('subtracts fees larger than the revenue, giving a negative profit', async () => {
    await served(APPLIED_MS)
    const page = {
      transactions: [
        tx(`${FACILITATOR}-1796415000-000000007`, NOW_MS - HOUR_MS, { usdc: [[ACCOUNT, 100]] }),
        tx(`${ACCOUNT}-1796415001-000000008`, NOW_MS - HOUR_MS, { fee: 5_000_000 }),
      ],
      links: { next: null },
    }
    const earnings = await providerEarnings(24, deps([page, page]))
    expect(earnings.sinceDecision).toMatchObject({
      revenue: { units: 100n },
      fees: { usdcUnits: 2_100n },
      cost: { units: 2_000n },
      profit: { units: -4_000n },
      feePerCreditUnits: 2_100n,
    })
  })

  it('fails when the exchange rate cannot be read, instead of counting no fee', async () => {
    await served(APPLIED_MS)
    const failing = async () => {
      throw new ToolsError('mirror_error', 'the exchange rate is malformed')
    }
    await expect(providerEarnings(24, deps(undefined, failing))).rejects.toMatchObject({
      reason: 'mirror_error',
    })
  })

  it('warns when the observed fee per credit is more than 20% above the policy’s', async () => {
    await served(APPLIED_MS)
    expect((await providerEarnings(24, deps())).warnings).toEqual([])
    expect((await providerEarnings(24, deps(undefined, undefined, 175n))).warnings).toEqual([])
    const warned = await providerEarnings(24, deps(undefined, undefined, 174n))
    expect(warned.warnings).toHaveLength(1)
    expect(warned.warnings[0]).toMatch(/0\.00021 USDC.*0\.000174 USDC.*feePerCallUsdc/)
  })

  it('judges the fee from the whole window when nothing has been applied', async () => {
    const warned = await providerEarnings(24, deps(undefined, undefined, 0n))
    expect(warned.warnings[0]).toMatch(/0\.00021 USDC/)
  })

  it('refuses a window outside 1 to 720 hours', async () => {
    await expect(providerEarnings(0, deps())).rejects.toMatchObject({ reason: 'request_invalid' })
    await expect(providerEarnings(721, deps())).rejects.toMatchObject({
      reason: 'request_invalid',
    })
  })
})
