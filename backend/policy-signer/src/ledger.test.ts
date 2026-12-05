import { type GrantRequest, MirrorNodeError, type TopicMessage } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  contribution as closingContribution,
  DONOR_A,
  DONOR_B,
  derive,
  OPERATOR,
  requested,
  resultPosted,
  returned,
} from '../test/support/closing.ts'
import { tableFetch } from '../test/support/fakes.ts'
import { planClosing } from './closing.ts'
import {
  countCreatedSince,
  countOpenGrants,
  grantView,
  type LedgerSources,
  loadGrantLedger,
} from './ledger.ts'
import type { GrantRecord } from './registry.ts'
import { spendable } from './reservations.ts'

const USDC = '0.0.429274'
const GRANT = '0.0.500'
const LAB = '0.0.600'
const DONOR = '0.0.801'
const BASE = 'https://mirror.test'
const CREATED = '100.000000000'

const record: GrantRecord = {
  grantId: 'grant-ledger-01',
  accountId: GRANT,
  labGrantKey: 'aa'.repeat(32),
  labAccountId: LAB,
}

const grantRequest: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId: record.grantId,
  lab: 'lab-a.probono.eth',
  title: 'Ledger test',
  specUri: 'https://example.org/spec.md',
  specHash: 'a'.repeat(64),
  plan: [{ provider: 'node-1.providers.probono.eth', model: 'm', calls: 2, unitPrice: '10000' }],
  budget: '20000',
  fundBy: 1_000,
  spendBy: 2_000,
  account: GRANT,
}

const feed: TopicMessage[] = [
  { sequenceNumber: 1, consensusTimestamp: '150.000000000', payer: LAB, message: grantRequest },
  {
    sequenceNumber: 2,
    consensusTimestamp: '160.000000000',
    payer: LAB,
    message: { ...grantRequest, grantId: 'grant-other-01', account: '0.0.501' },
  },
]

function mirrorRoutes(accountId: string, transactions: unknown[], balance: number) {
  return {
    [`/api/v1/accounts/${accountId}`]: {
      account: accountId,
      memo: `probono:grant:${record.grantId}`,
      key: null,
      created_timestamp: CREATED,
      deleted: false,
    },
    [`/api/v1/transactions?account.id=${accountId}&order=asc&limit=100&timestamp=gte:${CREATED}`]: {
      transactions,
      links: { next: null },
    },
    [`/api/v1/accounts/${accountId}/tokens?token.id=${USDC}`]: {
      tokens: [{ token_id: USDC, balance }],
      links: { next: null },
    },
  }
}

function contribution(seconds: number, amount: number) {
  return {
    transaction_id: `${DONOR}-${seconds}-000000000`,
    consensus_timestamp: `${seconds}.000000001`,
    result: 'SUCCESS',
    name: 'CRYPTOTRANSFER',
    memo_base64: '',
    entity_id: null,
    token_transfers: [
      { token_id: USDC, account: DONOR, amount: -amount, is_approval: false },
      { token_id: USDC, account: GRANT, amount, is_approval: false },
    ],
  }
}

function sources(fetchImpl: typeof fetch, readFeed = async () => feed, now = 500): LedgerSources {
  return {
    mirror: { baseUrl: BASE, fetch: fetchImpl },
    readFeed,
    now: () => now,
    tokenId: USDC,
    parties: { operatorAccountId: '0.0.700', facilitatorFeePayer: '0.0.7162784' },
  }
}

describe('loadGrantLedger', () => {
  it('derives the state from the account, its transactions, its balance and the feed', async () => {
    const routes = mirrorRoutes(
      GRANT,
      [contribution(200, 10_000), contribution(300, 15_000)],
      25_000,
    )
    const ledger = await loadGrantLedger(record, sources(tableFetch(routes)))
    expect(ledger).toMatchObject({
      state: 'active',
      accepted: 20_000n,
      excess: 5_000n,
      balance: 25_000n,
      checkHolds: true,
    })
  })

  it.each([
    ['the account lookup', `/api/v1/accounts/${GRANT}`],
    ['the transaction list', '/api/v1/transactions'],
    ['the token balance', '/tokens'],
  ])(
    'fails with MirrorNodeError when %s fails, never with zero contributions',
    async (_name, part) => {
      const routes = mirrorRoutes(GRANT, [contribution(200, 20_000)], 20_000)
      await expect(
        loadGrantLedger(record, sources(tableFetch(routes, [part]))),
      ).rejects.toBeInstanceOf(MirrorNodeError)
    },
  )

  it('fails when the feed cannot be read', async () => {
    const routes = mirrorRoutes(GRANT, [], 0)
    const failingFeed = async (): Promise<TopicMessage[]> => {
      throw new MirrorNodeError('feed unavailable')
    }
    await expect(loadGrantLedger(record, sources(tableFetch(routes), failingFeed))).rejects.toThrow(
      /feed unavailable/,
    )
  })
})

describe('countOpenGrants', () => {
  const awaiting: GrantRecord = { ...record, grantId: 'grant-awaiting', accountId: '0.0.502' }
  const broken: GrantRecord = { ...record, grantId: 'grant-broken', accountId: '0.0.503' }
  const funded = () => mirrorRoutes(GRANT, [contribution(200, 20_000)], 20_000)
  const unfunded = () => mirrorRoutes(GRANT, [], 0)
  const closedFeed: TopicMessage[] = [
    ...feed,
    {
      sequenceNumber: 3,
      consensusTimestamp: '400.000000000',
      payer: '0.0.700',
      message: { v: 1, type: 'grant.closed', grantId: record.grantId, spent: '0', refunds: [] },
    },
  ]

  it.each([
    ['an open grant', unfunded, feed, 500, 1],
    ['an active grant before spendBy', funded, feed, 2_000, 1],
    ['an active grant past spendBy', funded, feed, 2_001, 0],
    ['an expired grant', unfunded, feed, 1_001, 0],
    ['a closed grant', funded, closedFeed, 500, 0],
  ] as const)(
    'counts %s toward the limit as expected',
    async (_name, routes, messages, now, expected) => {
      await expect(
        countOpenGrants(
          [record],
          sources(tableFetch(routes()), async () => [...messages], now),
        ),
      ).resolves.toBe(expected)
    },
  )

  it.each([
    ['30 minutes old', 100 + 1_800, 1],
    ['older than 30 minutes', 100 + 1_801, 0],
  ])('counts a grant awaiting its request that is %s as expected', async (_name, now, expected) => {
    const routes = mirrorRoutes('0.0.502', [], 0)
    await expect(
      countOpenGrants(
        [awaiting],
        sources(tableFetch(routes), async () => feed, now),
      ),
    ).resolves.toBe(expected)
  })

  it('counts a grant whose state cannot be read as open and keeps counting', async () => {
    const routes = { ...funded(), ...mirrorRoutes('0.0.503', [], 0) }
    const fetchImpl = tableFetch(routes, ['0.0.503'])
    await expect(countOpenGrants([record, broken], sources(fetchImpl))).resolves.toBe(2)
    await expect(
      countOpenGrants(
        [broken],
        sources(fetchImpl, async () => feed, 1_500),
      ),
    ).resolves.toBe(1)
  })

  it('counts every grant as open when the feed cannot be read', async () => {
    const failingFeed = async (): Promise<TopicMessage[]> => {
      throw new MirrorNodeError('feed unavailable')
    }
    await expect(
      countOpenGrants([record, awaiting], sources(tableFetch(funded()), failingFeed, 5_000)),
    ).resolves.toBe(2)
  })

  it('passes on a failure that is not a Mirror Node failure', async () => {
    const brokenFeed = async (): Promise<TopicMessage[]> => {
      throw new TypeError('a bug in the feed reader')
    }
    await expect(
      countOpenGrants([record], sources(tableFetch(funded()), brokenFeed)),
    ).rejects.toBeInstanceOf(TypeError)
    const brokenClock = {
      ...sources(tableFetch(funded())),
      now: () => {
        throw new TypeError('a bug in the clock')
      },
    }
    await expect(countOpenGrants([record], brokenClock)).rejects.toBeInstanceOf(TypeError)
  })

  it('reads the feed once for all grants', async () => {
    let reads = 0
    const routes = { ...mirrorRoutes(GRANT, [], 0), ...mirrorRoutes('0.0.502', [], 0) }
    const readFeed = async () => {
      reads += 1
      return feed
    }
    await countOpenGrants([record, awaiting], sources(tableFetch(routes), readFeed))
    expect(reads).toBe(1)
  })
})

describe('grantView', () => {
  it('turns every amount into a decimal string and shows what is reserved and spendable', async () => {
    const routes = mirrorRoutes(
      GRANT,
      [contribution(200, 10_000), contribution(300, 15_000)],
      25_000,
    )
    const ledger = await loadGrantLedger(record, sources(tableFetch(routes)))
    const held = {
      grantId: record.grantId,
      transactionId: '0.0.7162784-400-000000001',
      amount: 4_000n,
      lapsesAt: 535,
    }
    const view = grantView(
      record,
      ledger,
      spendable(ledger, [held], 500),
      planClosing(ledger, [held], 500),
    )
    expect(view).toEqual({
      grantId: 'grant-ledger-01',
      account: GRANT,
      labAccountId: LAB,
      state: 'active',
      spendingAllowed: true,
      terms: {
        budget: '20000',
        fundBy: 1_000,
        spendBy: 2_000,
        lab: 'lab-a.probono.eth',
        title: 'Ledger test',
        specUri: 'https://example.org/spec.md',
        specHash: 'a'.repeat(64),
        plan: grantRequest.plan,
        requestSequenceNumber: 1,
        requestConsensusTimestamp: '150.000000000',
      },
      activatedAt: '300.000000001',
      received: '25000',
      accepted: '20000',
      excess: '5000',
      spent: '0',
      refunded: '0',
      unexpected: '0',
      balance: '25000',
      reserved: '4000',
      spendable: '16000',
      reservations: [{ transactionId: '0.0.7162784-400-000000001', amount: '4000', lapsesAt: 535 }],
      checkHolds: true,
      conserving: true,
      contributions: [
        {
          contributor: DONOR,
          amount: '10000',
          accepted: '10000',
          excess: '0',
          returned: '0',
          owed: '0',
          transactionId: `${DONOR}-200-000000000`,
          consensusTimestamp: '200.000000001',
        },
        {
          contributor: DONOR,
          amount: '15000',
          accepted: '10000',
          excess: '5000',
          returned: '0',
          owed: '5000',
          transactionId: `${DONOR}-300-000000000`,
          consensusTimestamp: '300.000000001',
        },
      ],
      irregular: [],
      payments: [],
      refunds: [],
      unexpectedDebits: [],
      returns: [],
      closing: {
        status: 'returning_excess',
        needsOperator: [],
        nextStep: {
          action: 'transfer',
          kind: 'excess',
          credits: [{ account: DONOR, amount: '5000' }],
          total: '5000',
        },
      },
    })
    expect(JSON.parse(JSON.stringify(view))).toEqual(view)
  })

  it('shows no terms for a grant awaiting its request', async () => {
    const routes = mirrorRoutes(GRANT, [], 0)
    const ledger = await loadGrantLedger(
      record,
      sources(tableFetch(routes), async () => []),
    )
    expect(
      grantView(record, ledger, spendable(ledger, [], 500), planClosing(ledger, [], 500)),
    ).toMatchObject({
      state: 'awaiting_request',
      terms: null,
      reserved: '0',
      spendable: '0',
      reservations: [],
      closing: { status: 'not_started', needsOperator: [], nextStep: { action: 'none' } },
    })
  })

  it('shows what was returned, what is still owed, and the grant.closed to post next', () => {
    const ledger = derive({
      transfers: [
        closingContribution(DONOR_A, 15_000n, 200),
        closingContribution(DONOR_B, 10_000n, 300),
        returned('excess', [[DONOR_B, 5_000n]], 400),
        returned(
          'unspent',
          [
            [DONOR_A, 15_000n],
            [DONOR_B, 5_000n],
          ],
          600,
        ),
      ],
      messages: [requested, resultPosted(500)],
      now: 700,
    })
    const view = grantView(record, ledger, spendable(ledger, [], 700), planClosing(ledger, [], 700))
    expect(view.contributions.map(({ returned, owed }) => ({ returned, owed }))).toEqual([
      { returned: '15000', owed: '0' },
      { returned: '10000', owed: '0' },
    ])
    expect(view.returns).toEqual([
      {
        transactionId: `${OPERATOR}-400-000000000`,
        consensusTimestamp: '400.000000001',
        memo: 'probono:return:excess:grant-close-01',
        kind: 'excess',
        credits: [{ account: DONOR_B, amount: '5000' }],
      },
      {
        transactionId: `${OPERATOR}-600-000000000`,
        consensusTimestamp: '600.000000001',
        memo: 'probono:return:unspent:grant-close-01',
        kind: 'unspent',
        credits: [
          { account: DONOR_A, amount: '15000' },
          { account: DONOR_B, amount: '5000' },
        ],
      },
    ])
    expect(view.closing).toMatchObject({
      status: 'posting_closed',
      needsOperator: [],
      nextStep: { action: 'post_closed', message: { type: 'grant.closed', spent: '0' } },
    })
    expect(JSON.parse(JSON.stringify(view))).toEqual(view)
  })
})

describe('countCreatedSince', () => {
  const at = (accountId: string, created: string) => ({
    [`/api/v1/accounts/${accountId}`]: {
      account: accountId,
      memo: '',
      key: null,
      created_timestamp: created,
      deleted: false,
    },
  })
  const grant = (accountId: string): GrantRecord => ({ ...record, accountId })

  it('counts the grant accounts created at or after the given time, from the Mirror Node', async () => {
    const routes = {
      ...at('0.0.501', '99.000000000'),
      ...at('0.0.502', '100.000000000'),
      ...at('0.0.503', '400.000000000'),
    }
    const records = [grant('0.0.501'), grant('0.0.502'), grant('0.0.503')]
    await expect(countCreatedSince(records, 100, sources(tableFetch(routes)))).resolves.toBe(2)
  })

  it('counts an account whose creation time cannot be read as created, so a failure never lets more through', async () => {
    const routes = at('0.0.501', '99.000000000')
    const records = [grant('0.0.501'), grant('0.0.502')]
    await expect(
      countCreatedSince(records, 100, sources(tableFetch(routes, ['0.0.502']))),
    ).resolves.toBe(1)
  })

  it('reads each creation time once and keeps it', async () => {
    let reads = 0
    const inner = tableFetch(at('0.0.501', '150.000000000'))
    const counting = (async (input: URL | string) => {
      reads += 1
      return inner(input)
    }) as typeof fetch
    const known = new Map<string, number>()
    await countCreatedSince([grant('0.0.501')], 100, sources(counting), known)
    await countCreatedSince([grant('0.0.501')], 100, sources(counting), known)
    expect(reads).toBe(1)
  })
})
