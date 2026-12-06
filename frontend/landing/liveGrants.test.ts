import { describe, expect, it } from 'vitest'
import {
  cardState,
  formatUsdc,
  type IndexedGrant,
  isLabGrant,
  isShowcase,
  ledgerFrom,
  pickGrants,
  planLine,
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
    expect(cardState(grant({ result: { uri: 'x' } }), 5_000_000n, now)).toBe('closed')
    expect(cardState(grant({ fundBy: nowS - 1 }), 1n, now)).toBe('expired')
  })
})

describe('isLabGrant', () => {
  it('keeps grants posted under labs.probono.eth only', () => {
    expect(isLabGrant(grant())).toBe(true)
    expect(isLabGrant(grant({ lab: 'lab-signer-test.probono.eth' }))).toBe(false)
  })
})

describe('isShowcase', () => {
  it('leaves test runs off the front page', () => {
    expect(isShowcase(grant({ title: 'PKD1 variant summaries' }))).toBe(true)
    expect(isShowcase(grant({ title: 'test' }))).toBe(false)
    expect(isShowcase(grant({ title: 'Test grant: Claude summaries of PKD1 variants' }))).toBe(
      false,
    )
    expect(isShowcase(grant({ title: 'Testing variant effects' }))).toBe(true)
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
    ).toEqual({ raised: 5_000_000n, spent: 50_000n, refunded: 1_000_000n, donors: 2 })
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
