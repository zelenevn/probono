import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { type EarningsDeps, providerEarnings } from './provider-earnings.ts'
import { writeServing } from './provider-store.ts'

const ACCOUNT = '0.0.100'
const FACILITATOR = '0.0.7162784'
const NOW_MS = 1_796_421_000_000
const HOUR_MS = 3_600_000
const USDC = config.usdc.tokenId

function tx(
  id: string,
  extra: { result?: string; fee?: number; usdc?: [string, number][] } = {},
): Record<string, unknown> {
  return {
    transaction_id: id,
    consensus_timestamp: '1796420000.000000001',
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
    tx(`${FACILITATOR}-1796420000-000000001`, {
      usdc: [
        ['0.0.9001', -1_000],
        [ACCOUNT, 1_000],
      ],
    }),
    tx(`${ACCOUNT}-1796420001-000000002`, { fee: 50_000 }),
    tx(`${FACILITATOR}-1796420002-000000003`, {
      result: 'INSUFFICIENT_TOKEN_BALANCE',
      usdc: [[ACCOUNT, 5_000]],
    }),
  ],
  links: { next: '/api/v1/transactions?account.id=0.0.100&page=2' },
}

const secondPage = {
  transactions: [
    tx(`${FACILITATOR}-1796420003-000000004`, { usdc: [[ACCOUNT, 1_900]] }),
    tx(`${ACCOUNT}-1796420004-000000005`, { fee: 70_000, usdc: [[ACCOUNT, -200]] }),
    tx(`${ACCOUNT}-1796420005-000000006`, { result: 'INVALID_SIGNATURE', fee: 10_000 }),
  ],
  links: { next: null },
}

let asked: URL[]
let dir: string

function deps(): EarningsDeps {
  const fetch = (async (input: string | URL) => {
    const url = new URL(input)
    asked.push(url)
    const body = url.searchParams.get('page') === '2' ? secondPage : firstPage
    return new Response(JSON.stringify(body), { status: 200 })
  }) as typeof globalThis.fetch
  return {
    account: ACCOUNT,
    dir,
    now: () => NOW_MS,
    mirror: { fetch, mirrorNodeUrl: 'http://mirror.test' },
  }
}

const serving = {
  model: 'llama3.2:3b',
  prices: [{ max_output_tokens: 512, amount: '1900' }],
  maxInFlight: 1,
  decisionId: 'serve-0123456789abcdef',
  expected: { callsPerHour: '1.000', profitPerHour: '900' },
  costPerHourUsdc: '0.001',
}

beforeEach(async () => {
  asked = []
  dir = await mkdtemp(join(tmpdir(), 'provider-earnings-'))
})

describe('providerEarnings', () => {
  it('reads the USDC credited and the HBAR fees paid from the Mirror Node', async () => {
    const earnings = await providerEarnings(24, deps())
    expect(earnings).toMatchObject({
      account: ACCOUNT,
      sinceHours: 24,
      from: new Date(NOW_MS - 24 * HOUR_MS).toISOString(),
      until: new Date(NOW_MS).toISOString(),
      revenue: { units: 2_900n, credits: 2 },
      fees: { tinybar: 130_000n, transactions: 3 },
    })
    expect(earnings.revenue.source).toMatch(/Mirror Node.*ledger/)
    const first = asked[0] as URL
    expect(first.pathname).toBe('/api/v1/transactions')
    expect(first.searchParams.get('account.id')).toBe(ACCOUNT)
    const since = (NOW_MS - 24 * HOUR_MS) / 1000
    expect(first.searchParams.get('timestamp')).toBe(`gte:${since}.000000000`)
    expect(asked).toHaveLength(2)
  })

  it('charges no cost and expects nothing when the node has served nothing', async () => {
    const earnings = await providerEarnings(24, deps())
    expect(earnings).toMatchObject({
      serving: null,
      served: { hours: '0.000' },
      cost: { units: 0n },
      profit: { units: 2_900n },
      expected: null,
    })
  })

  it('adds the owner’s cost for the hours served and what the decision expected', async () => {
    await writeServing(dir, {
      ...serving,
      appliedAt: new Date(NOW_MS - 2 * HOUR_MS).toISOString(),
    })
    const earnings = await providerEarnings(24, deps())
    expect(earnings).toMatchObject({
      serving: { model: 'llama3.2:3b', decisionId: 'serve-0123456789abcdef' },
      served: { hours: '2.000' },
      cost: { units: 2_000n },
      profit: { units: 900n },
      expected: { profitUnits: 1_800n, calls: '2.000', decisionId: 'serve-0123456789abcdef' },
    })
    expect(earnings.cost.source).toMatch(/owner/)
  })

  it('counts only the hours inside the window', async () => {
    await writeServing(dir, {
      ...serving,
      appliedAt: new Date(NOW_MS - 100 * HOUR_MS).toISOString(),
    })
    const earnings = await providerEarnings(6, deps())
    expect(earnings).toMatchObject({ served: { hours: '6.000' }, cost: { units: 6_000n } })
  })

  it('refuses a window outside 1 to 720 hours', async () => {
    await expect(providerEarnings(0, deps())).rejects.toMatchObject({ reason: 'request_invalid' })
    await expect(providerEarnings(721, deps())).rejects.toMatchObject({
      reason: 'request_invalid',
    })
  })
})
