import { describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import {
  type IndexedGrant,
  type IndexedReceipt,
  indexerClient,
  type ListedProvider,
  type MarketDeps,
  marketSnapshot,
  servingMarketOf,
} from './provider-market.ts'
import { parseCatalog } from './provider-policy.ts'

const NOW_MS = 1_796_421_000_000
const HOUR_MS = 3_600_000

const catalog = parseCatalog({
  models: [
    { tag: 'llama3.2:3b', sizeGb: 2.02, parametersBillions: 3.2, tasks: ['general'] },
    { tag: 'qwen2.5-coder:7b', sizeGb: 4.68, parametersBillions: 7.6, tasks: ['code'] },
  ],
})

function receipt(
  model: string,
  hoursAgo: number,
  extra: Partial<IndexedReceipt['message']> = {},
  state: 'valid' | 'invalid' = 'valid',
): IndexedReceipt {
  return {
    state,
    postedAt: new Date(NOW_MS - hoursAgo * HOUR_MS).toISOString(),
    message: { model, provider: 'node-1.providers.probono.eth', tokensOut: 100, ...extra },
  }
}

const grants: IndexedGrant[] = [
  {
    grantId: 'grant-live-one',
    live: true,
    plan: [
      {
        provider: 'node-1.providers.probono.eth',
        model: 'llama3.2:3b',
        calls: 5,
        unitPrice: 2_000n,
      },
      { provider: 'node-2.providers.probono.eth', model: 'gpt-big', calls: 10, unitPrice: 9_000n },
    ],
  },
  {
    grantId: 'grant-live-two',
    live: true,
    plan: [
      {
        provider: 'node-2.providers.probono.eth',
        model: 'llama3.2:3b',
        calls: 2,
        unitPrice: 3_000n,
      },
    ],
  },
  {
    grantId: 'grant-finished',
    live: false,
    plan: [
      {
        provider: 'node-1.providers.probono.eth',
        model: 'llama3.2:3b',
        calls: 50,
        unitPrice: 100n,
      },
    ],
  },
]

const receipts: IndexedReceipt[] = [
  receipt('llama3.2:3b', 1, { grantId: 'grant-live-one', tokensOut: 200 }),
  receipt('llama3.2:3b', 2, { grantId: 'grant-live-one', tokensOut: 301 }),
  receipt('llama3.2:3b', 3, {}, 'invalid'),
  receipt('llama3.2:3b', 30, { grantId: 'grant-live-one' }),
  receipt('qwen2.5-coder:7b', 5, { tokensOut: 40 }),
  receipt('gpt-big', 1),
]

function listed(label: string, account: string, extra: Partial<ListedProvider> = {}) {
  return {
    name: `${label}.providers.probono.eth`,
    account,
    status: 'active' as const,
    endpoint: `http://${label}/v1/chat/completions`,
    ...extra,
  }
}

const providers: ListedProvider[] = [
  listed('me', '0.0.100'),
  listed('cheap', '0.0.201'),
  listed('dear', '0.0.202'),
  listed('gone', '0.0.203', { status: 'delisted' }),
  listed('mute', '0.0.204'),
  { name: 'nourl.providers.probono.eth', account: '0.0.205', status: 'active' },
  listed('liar', '0.0.206'),
  listed('alias', '0.0.100'),
]

type Call = { kind: 'models' | 'quote'; host: string; model?: string; maxTokens?: number }

function deps(overrides: Partial<MarketDeps> = {}) {
  const calls: Call[] = []
  const host = (endpoint: string) => new URL(endpoint).host
  const market: MarketDeps = {
    grants: async () => ({ grants, indexedAt: '2026-12-06T10:00:00Z' }),
    receipts: async () => ({ receipts, indexedAt: '2026-12-06T10:00:01Z' }),
    providers: async () => providers,
    namesSource: 'the stand-in name directory',
    indexerUrl: 'http://indexer.test',
    models: async (endpoint) => {
      calls.push({ kind: 'models', host: host(endpoint) })
      if (host(endpoint) === 'mute') {
        throw new ToolsError('provider_unreachable', 'request timed out after 5000 ms')
      }
      return ['llama3.2:3b', 'qwen2.5-coder:7b', 'other']
    },
    quote: async (endpoint, model, maxTokens) => {
      calls.push({ kind: 'quote', host: host(endpoint), model, maxTokens })
      const prices: Record<string, bigint> = { cheap: 1_500n, dear: 4_000n, liar: 1n }
      const payees: Record<string, string> = { cheap: '0.0.201', dear: '0.0.202', liar: '0.0.999' }
      return { amount: prices[host(endpoint)] ?? 0n, payTo: payees[host(endpoint)] ?? '' }
    },
    own: { name: 'me.providers.probono.eth', account: '0.0.100' },
    now: () => NOW_MS,
    ...overrides,
  }
  return { market, calls }
}

function model(snapshot: Awaited<ReturnType<typeof marketSnapshot>>, tag: string) {
  const entry = snapshot.models.find((candidate) => candidate.model === tag)
  if (!entry) throw new Error(`no ${tag}`)
  return entry
}

const options = { catalog, lookbackHours: 24, referenceTierTokens: 512, hints: [] }

describe('marketSnapshot', () => {
  it('counts valid paid calls in the lookback and their mean output', async () => {
    const snapshot = await marketSnapshot(options, deps().market)
    expect(model(snapshot, 'llama3.2:3b')).toMatchObject({ paid: 2, avgOut: 251 })
    expect(model(snapshot, 'qwen2.5-coder:7b')).toMatchObject({ paid: 1, avgOut: 40 })
  })

  it('leaves the mean output open when no paid call carries one', async () => {
    const { market } = deps({ receipts: async () => ({ receipts: [], indexedAt: 'x' }) })
    expect(model(await marketSnapshot(options, market), 'llama3.2:3b')).toMatchObject({
      paid: 0,
      avgOut: null,
    })
  })

  it('counts the calls live grants still plan, less those paid for each line', async () => {
    const snapshot = await marketSnapshot(options, deps().market)
    expect(model(snapshot, 'llama3.2:3b')).toMatchObject({
      open: 2 + 2,
      planPrices: ['2000', '3000'],
    })
    expect(model(snapshot, 'qwen2.5-coder:7b')).toMatchObject({ open: 0, planPrices: [] })
  })

  it('finds the competitors that serve each model, at their reference-tier price', async () => {
    const { market, calls } = deps()
    const snapshot = await marketSnapshot(options, market)
    expect(model(snapshot, 'llama3.2:3b').competitors).toEqual([
      expect.objectContaining({ provider: 'cheap.providers.probono.eth', unitPrice: '1500' }),
      expect.objectContaining({ provider: 'dear.providers.probono.eth', unitPrice: '4000' }),
    ])
    const quotes = calls.filter((call) => call.kind === 'quote')
    expect(quotes.every((call) => call.maxTokens === 512)).toBe(true)
    const hosts = calls.map((call) => call.host)
    expect(hosts).not.toContain('me')
    expect(hosts).not.toContain('alias')
    expect(hosts).not.toContain('gone')
  })

  it('names the unreachable providers and those whose price does not hold', async () => {
    const snapshot = await marketSnapshot(options, deps().market)
    expect(snapshot.unreachable).toEqual([
      expect.objectContaining({ provider: 'mute.providers.probono.eth' }),
    ])
    expect(snapshot.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: 'gone.providers.probono.eth', reason: 'not_active' }),
        expect.objectContaining({ provider: 'nourl.providers.probono.eth', reason: 'no_endpoint' }),
        expect.objectContaining({
          provider: 'liar.providers.probono.eth',
          reason: 'quote_invalid',
        }),
      ]),
    )
  })

  it('keeps the source and the time of every figure', async () => {
    const snapshot = await marketSnapshot(options, deps().market)
    expect(snapshot.readAt).toBe(new Date(NOW_MS).toISOString())
    expect(snapshot.sources).toMatchObject({
      paid: { source: 'http://indexer.test/receipts', indexedAt: '2026-12-06T10:00:01Z' },
      open: { source: 'http://indexer.test/grants and /receipts' },
      planPrices: { source: 'http://indexer.test/grants', indexedAt: '2026-12-06T10:00:00Z' },
      competitors: { source: expect.stringContaining('the stand-in name directory') },
      hinted: { source: 'propose_serving hints' },
    })
  })

  it('counts a hint as the open calls of the grant it names', async () => {
    const snapshot = await marketSnapshot(
      {
        ...options,
        hints: [
          {
            grantId: 'grant-live-one',
            model: 'qwen2.5-coder:7b',
            reason: 'The job is code review.',
          },
          { grantId: 'grant-live-one', model: 'qwen2.5-coder:7b', reason: 'Said twice.' },
        ],
      },
      deps().market,
    )
    expect(model(snapshot, 'qwen2.5-coder:7b')).toMatchObject({ hinted: 2 + 10 })
    expect(model(snapshot, 'qwen2.5-coder:7b').hints).toHaveLength(1)
  })

  it.each([
    ['a model outside the catalog', { grantId: 'grant-live-one', model: 'gpt-big', reason: 'x' }],
    ['a grant that is not live', { grantId: 'grant-finished', model: 'llama3.2:3b', reason: 'x' }],
    ['a grant nobody posted', { grantId: 'grant-unknown', model: 'llama3.2:3b', reason: 'x' }],
    ['a hint with no reason', { grantId: 'grant-live-one', model: 'llama3.2:3b', reason: ' ' }],
  ])('refuses a hint for %s', async (_name, hint) => {
    await expect(
      marketSnapshot({ ...options, hints: [hint] }, deps().market),
    ).rejects.toMatchObject({ reason: 'request_invalid' })
  })

  it('turns into the figures the decision reads', async () => {
    const market = servingMarketOf(await marketSnapshot(options, deps().market))
    expect(market.models.find((entry) => entry.model === 'llama3.2:3b')).toEqual({
      model: 'llama3.2:3b',
      paid: 2,
      avgOut: 251,
      open: 4,
      planPrices: [2_000n, 3_000n],
      competitors: [1_500n, 4_000n],
      hinted: 0,
    })
  })
})

describe('indexerClient', () => {
  function pages(routes: Record<string, unknown>) {
    const asked: string[] = []
    const fetch = (async (url: string | URL) => {
      const path = new URL(url).pathname + new URL(url).search
      asked.push(path)
      const body = routes[path]
      if (body === undefined) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof globalThis.fetch
    return { fetch, asked }
  }

  const rawReceipt = (tokensOut: number, hoursAgo: number) => ({
    state: 'valid',
    postedAt: new Date(NOW_MS - hoursAgo * HOUR_MS).toISOString(),
    message: { model: 'llama3.2:3b', provider: 'p.providers.probono.eth', tokensOut },
  })

  it('follows next pages and parses grants', async () => {
    const { fetch, asked } = pages({
      '/grants?limit=1000': {
        grants: [
          {
            grantId: 'grant-a',
            live: true,
            plan: [{ provider: 'p', model: 'm', calls: 2, unitPrice: '10' }],
          },
        ],
        next: '/grants?before=5&limit=1000',
        indexedAt: 'one',
      },
      '/grants?before=5&limit=1000': {
        grants: [{ grantId: 'grant-b', live: false, plan: [] }],
        next: null,
        indexedAt: 'two',
      },
    })
    const client = indexerClient('http://indexer.test', { fetch })
    const answer = await client.grants()
    expect(answer.grants.map((grant) => grant.grantId)).toEqual(['grant-a', 'grant-b'])
    expect(answer.grants[0]?.plan[0]?.unitPrice).toBe(10n)
    expect(answer.indexedAt).toBe('one')
    expect(asked).toEqual(['/grants?limit=1000', '/grants?before=5&limit=1000'])
  })

  it('reads receipts and skips one whose message is not a receipt', async () => {
    const { fetch } = pages({
      '/receipts?limit=1000': {
        receipts: [rawReceipt(1, 1), { state: 'valid', postedAt: 'x', message: { model: 3 } }],
        next: null,
        indexedAt: 'r',
      },
    })
    const answer = await indexerClient('http://indexer.test', { fetch }).receipts()
    expect(answer.receipts).toHaveLength(1)
  })

  it('reports an indexer it cannot read', async () => {
    const { fetch } = pages({})
    await expect(indexerClient('http://indexer.test', { fetch }).grants()).rejects.toMatchObject({
      reason: 'indexer_error',
    })
  })
})
