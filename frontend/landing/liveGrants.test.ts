import { describe, expect, it } from 'vitest'
import {
  cardState,
  formatUsdc,
  type IndexedGrant,
  isLabGrant,
  ledgerFrom,
  pickGrants,
  pickTrail,
  planLine,
  trailSteps,
} from './liveGrants'

const DAY = 86_400
const now = Date.parse('2026-12-06T00:00:00Z')
const nowS = now / 1000

const grant = (over: Partial<IndexedGrant> = {}): IndexedGrant => ({
  grantId: 'grant-1',
  account: '0.0.100',
  lab: 'perparena.labs.probono.eth',
  title: 'test',
  plan: [{ provider: 'gateway.providers.probono.eth', model: 'claude-haiku-5-5', calls: 100 }],
  budget: { value: '5000000', decimals: 6, symbol: 'USDC' },
  fundBy: nowS + DAY,
  spendBy: nowS + 10 * DAY,
  request: { postedAt: '2026-12-05T21:53:11Z' },
  result: null,
  closed: null,
  ...over,
})

describe('cardState', () => {
  it('follows the platform: open, active once funded, closed after spendBy or a result', () => {
    expect(cardState(grant(), 0n, now)).toBe('open')
    expect(cardState(grant(), 5_000_000n, now)).toBe('active')
    expect(cardState(grant({ spendBy: nowS - 1 }), 5_000_000n, now)).toBe('closed')
    expect(
      cardState(grant({ result: { consensusTimestamp: '1796500000.1' } }), 5_000_000n, now),
    ).toBe('closed')
    expect(cardState(grant({ fundBy: nowS - 1 }), 1n, now)).toBe('expired')
    // Closed by the signer short of its budget: the gifts went back.
    const closed = { closed: { consensusTimestamp: '1796500000.1' } }
    expect(cardState(grant(closed), 1n, now)).toBe('expired')
    expect(cardState(grant(closed), 5_000_000n, now)).toBe('closed')
  })
})

describe('isLabGrant', () => {
  it('keeps grants posted under labs.probono.eth only', () => {
    expect(isLabGrant(grant())).toBe(true)
    expect(isLabGrant(grant({ lab: 'lab-signer-test.probono.eth' }))).toBe(false)
  })
})

describe('pickGrants', () => {
  it('puts open grants first, then active, newest first within each', () => {
    const a = {
      grant: grant({ grantId: 'a', request: { postedAt: '2026-12-01T00:00:00Z' } }),
      state: 'active' as const,
    }
    const b = {
      grant: grant({ grantId: 'b', request: { postedAt: '2026-12-02T00:00:00Z' } }),
      state: 'open' as const,
    }
    const c = {
      grant: grant({ grantId: 'c', request: { postedAt: '2026-12-03T00:00:00Z' } }),
      state: 'closed' as const,
    }
    const d = {
      grant: grant({ grantId: 'd', request: { postedAt: '2026-12-04T00:00:00Z' } }),
      state: 'active' as const,
    }
    expect(pickGrants([a, b, c, d]).map((x) => x.grant.grantId)).toEqual(['b', 'd', 'a'])
  })
})

describe('ledgerFrom', () => {
  const t = (account: string, amount: number, token = '0.0.429274') => ({
    token_id: token,
    account,
    amount,
  })
  const tx = (result: string, ...token_transfers: ReturnType<typeof t>[]) => ({
    result,
    token_transfers,
  })
  it('splits USDC into raised, spent and refunded, counting the donors', () => {
    expect(
      ledgerFrom(
        [
          tx('SUCCESS', t('0.0.1', -2_000_000), t('0.0.100', 2_000_000)),
          tx('SUCCESS', t('0.0.2', -3_000_000), t('0.0.100', 3_000_000)),
          tx('INSUFFICIENT_TOKEN_BALANCE', t('0.0.3', -9), t('0.0.100', 9)),
          tx('SUCCESS', t('0.0.4', -7, '0.0.999'), t('0.0.100', 7, '0.0.999')),
          // To a provider: spending. Back to donor 0.0.2: a refund.
          tx('SUCCESS', t('0.0.100', -50_000), t('0.0.9', 50_000)),
          tx('SUCCESS', t('0.0.100', -1_000_000), t('0.0.2', 1_000_000)),
        ],
        '0.0.100',
      ),
    ).toEqual({
      raised: 5_000_000n,
      spent: 50_000n,
      refunded: 1_000_000n,
      donors: 2,
      payments: 1,
      providers: 1,
    })
  })
})

describe('text', () => {
  it('formats USDC with two decimals and describes the plan', () => {
    expect(formatUsdc(5_000_000n)).toBe('5.00')
    expect(formatUsdc(1_234_567_890n)).toBe('1,234.57')
    expect(planLine(grant())).toBe(
      '100 calls to claude-haiku-5-5 through gateway.providers.probono.eth.',
    )
  })
})

describe('the hero trail', () => {
  const ledger = (over: Partial<Parameters<typeof trailSteps>[1]> = {}) => ({
    raised: 0n,
    spent: 0n,
    refunded: 0n,
    donors: 0,
    payments: 0,
    providers: 0,
    ...over,
  })

  it('picks the grant furthest along, newest first among equals', () => {
    const gifted = {
      grant: grant({ grantId: 'a', request: { postedAt: '2026-12-06T00:00:00Z' } }),
      ledger: ledger({ raised: 1n }),
    }
    const paying = {
      grant: grant({ grantId: 'b', request: { postedAt: '2026-12-01T00:00:00Z' } }),
      ledger: ledger({ raised: 5n, payments: 2 }),
    }
    const newer = {
      ...paying,
      grant: grant({ grantId: 'c', request: { postedAt: '2026-12-02T00:00:00Z' } }),
    }
    expect(pickTrail([gifted, paying, newer])?.grant.grantId).toBe('c')
    expect(pickTrail([])).toBeUndefined()
  })

  it('tells a spending grant as gifts and payments, the report still due', () => {
    const steps = trailSteps(
      grant({ spendBy: Date.parse('2026-12-19T00:00:00Z') / 1000 }),
      ledger({ raised: 5_000_000n, spent: 300_000n, donors: 1, payments: 6, providers: 1 }),
    )
    expect(steps.map((s) => [s.title, s.detail, s.pending])).toEqual([
      ['Funded by 1 donor', '5.00 of 5.00 USDC', false],
      ['6 payments to 1 provider', '0.30 of 5.00 USDC spent', false],
      ['Report not published yet', 'Due by 19 Dec', true],
    ])
  })

  it('ends with the report and any refund once there is a result', () => {
    const [, , report] = trailSteps(
      grant({ result: { consensusTimestamp: '1796500000.1' } }),
      ledger({
        raised: 5_000_000n,
        spent: 4_000_000n,
        refunded: 1_000_000n,
        donors: 2,
        payments: 3,
        providers: 2,
      }),
    )
    expect(report).toMatchObject({
      title: 'Report published, 1.00 USDC refunded',
      pending: false,
      link: 'Read the report',
    })
  })
})
