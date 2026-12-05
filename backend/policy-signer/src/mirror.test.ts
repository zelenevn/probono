import { encodeMessage, type Message, MirrorNodeError } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  fetchAccount,
  fetchAccountCreations,
  fetchAccountTransactions,
  fetchTokenBalance,
  fetchTopicMessagesSince,
} from './mirror.ts'

const BASE = 'https://mirror.test'
const USDC = '0.0.429274'

type Route = { status?: number; body: unknown } | ((url: URL) => Promise<Response>)

function fakeFetch(routes: Record<string, Route>) {
  const requested: string[] = []
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input)
    const key = `${url.pathname}${url.search}`
    requested.push(key)
    const route = routes[key]
    if (!route) return new Response('not found', { status: 404 })
    if (typeof route === 'function') return route(url)
    if (init?.signal?.aborted) throw new Error('aborted')
    const text = typeof route.body === 'string' ? route.body : JSON.stringify(route.body)
    return new Response(text, { status: route.status ?? 200 })
  }) as typeof fetch
  return { fetchImpl, requested }
}

function transaction(overrides: Record<string, unknown> = {}) {
  return {
    transaction_id: '0.0.7162784-1796388474-460450217',
    consensus_timestamp: '1796388478.424706057',
    result: 'SUCCESS',
    name: 'CRYPTOTRANSFER',
    memo_base64: '',
    entity_id: null,
    token_transfers: [
      { token_id: USDC, account: '0.0.11718303', amount: 10000, is_approval: false },
      { token_id: USDC, account: '0.0.11728634', amount: -10000, is_approval: false },
    ],
    ...overrides,
  }
}

const firstPage =
  '/api/v1/transactions?account.id=0.0.5&order=asc&limit=100&timestamp=gte:100.000000000'

describe('fetchAccountTransactions', () => {
  it('follows next links through an empty page until next is null', async () => {
    const second = '/api/v1/transactions?account.id=0.0.5&order=asc&limit=100&timestamp=gt:150.0'
    const third = '/api/v1/transactions?account.id=0.0.5&order=asc&limit=100&timestamp=gt:200.0'
    const { fetchImpl, requested } = fakeFetch({
      [firstPage]: { body: { transactions: [], links: { next: second } } },
      [second]: { body: { transactions: [transaction()], links: { next: third } } },
      [third]: { body: { transactions: [], links: { next: null } } },
    })
    const result = await fetchAccountTransactions('0.0.5', '100.000000000', {
      baseUrl: BASE,
      fetch: fetchImpl,
    })
    expect(requested).toEqual([firstPage, second, third])
    expect(result).toEqual([
      {
        transactionId: '0.0.7162784-1796388474-460450217',
        consensusTimestamp: '1796388478.424706057',
        result: 'SUCCESS',
        name: 'CRYPTOTRANSFER',
        memo: '',
        entityId: null,
        tokenTransfers: [
          { tokenId: USDC, account: '0.0.11718303', amount: 10000n },
          { tokenId: USDC, account: '0.0.11728634', amount: -10000n },
        ],
      },
    ])
  })

  it('reads amounts above 2^53 exactly', async () => {
    const body = `{"transactions":[${JSON.stringify(transaction()).replace(
      '"amount":10000',
      '"amount":12345678901234567891',
    )}],"links":{"next":null}}`
    const { fetchImpl } = fakeFetch({ [firstPage]: { body } })
    const [result] = await fetchAccountTransactions('0.0.5', '100.000000000', {
      baseUrl: BASE,
      fetch: fetchImpl,
    })
    expect(result?.tokenTransfers[0]?.amount).toBe(12345678901234567891n)
  })

  it('fails loudly when the page cap is hit', async () => {
    const loop = `${firstPage}&again=1`
    const { fetchImpl } = fakeFetch({
      [firstPage]: { body: { transactions: [], links: { next: loop } } },
      [loop]: { body: { transactions: [], links: { next: loop } } },
    })
    await expect(
      fetchAccountTransactions('0.0.5', '100.000000000', {
        baseUrl: BASE,
        fetch: fetchImpl,
        maxPages: 3,
      }),
    ).rejects.toThrow(/3 pages/)
  })

  it.each([
    ['an HTTP error', { status: 500, body: { _status: 'boom' } }],
    ['a body that is not JSON', { body: '<html>' }],
    ['a body without a transactions list', { body: { links: { next: null } } }],
    ['a body without links', { body: { transactions: [] } }],
    [
      'an entry without a transaction ID',
      { body: { transactions: [transaction({ transaction_id: 7 })], links: { next: null } } },
    ],
    [
      'a malformed consensus timestamp',
      {
        body: {
          transactions: [transaction({ consensus_timestamp: '1.2' })],
          links: { next: null },
        },
      },
    ],
    [
      'a token transfer with a fractional amount',
      {
        body: {
          transactions: [
            transaction({ token_transfers: [{ token_id: USDC, account: '0.0.1', amount: 1.5 }] }),
          ],
          links: { next: null },
        },
      },
    ],
    [
      'a next link to another host',
      { body: { transactions: [], links: { next: 'https://evil.test/api/v1/transactions?x=1' } } },
    ],
    [
      'a next link to another path',
      { body: { transactions: [], links: { next: '/api/v1/accounts/0.0.5' } } },
    ],
  ])('throws MirrorNodeError on %s', async (_name, route) => {
    const { fetchImpl } = fakeFetch({ [firstPage]: route })
    await expect(
      fetchAccountTransactions('0.0.5', '100.000000000', { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toBeInstanceOf(MirrorNodeError)
  })

  it('throws MirrorNodeError when a request times out', async () => {
    const fetchImpl = ((_url: URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as typeof fetch
    await expect(
      fetchAccountTransactions('0.0.5', '100.000000000', {
        baseUrl: BASE,
        fetch: fetchImpl,
        timeoutMs: 20,
      }),
    ).rejects.toThrow(/timed out after 20 ms/)
  })

  it('refuses an account ID or timestamp that is not well formed', async () => {
    const { fetchImpl } = fakeFetch({})
    await expect(
      fetchAccountTransactions('5', '100.000000000', { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toThrow(RangeError)
    await expect(
      fetchAccountTransactions('0.0.5', 'yesterday', { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toThrow(RangeError)
  })
})

describe('fetchAccountCreations', () => {
  it('lists the account creations paid by an account, with their memo decoded', async () => {
    const path =
      '/api/v1/transactions?account.id=0.0.11700642&transactiontype=CRYPTOCREATEACCOUNT&order=asc&limit=100&timestamp=gte:1.000000000'
    const memo = Buffer.from('probono:grant:grant-1234 lab:0.0.77').toString('base64')
    const { fetchImpl } = fakeFetch({
      [path]: {
        body: {
          transactions: [
            transaction({
              transaction_id: '0.0.11700642-1796388464-224064575',
              name: 'CRYPTOCREATEACCOUNT',
              entity_id: '0.0.11728634',
              memo_base64: memo,
              token_transfers: [],
            }),
          ],
          links: { next: null },
        },
      },
    })
    const result = await fetchAccountCreations('0.0.11700642', '1.000000000', {
      baseUrl: BASE,
      fetch: fetchImpl,
    })
    expect(result).toMatchObject([
      { entityId: '0.0.11728634', memo: 'probono:grant:grant-1234 lab:0.0.77', tokenTransfers: [] },
    ])
  })
})

describe('fetchAccount', () => {
  const path = '/api/v1/accounts/0.0.11728634'

  it('returns the memo, key and creation time', async () => {
    const key = { _type: 'ProtobufEncoded', key: '3274' }
    const { fetchImpl } = fakeFetch({
      [path]: {
        body: {
          account: '0.0.11728634',
          memo: 'probono:grant:grant-1234',
          key,
          created_timestamp: '1796388471.224677920',
          deleted: false,
        },
      },
    })
    await expect(
      fetchAccount('0.0.11728634', { baseUrl: BASE, fetch: fetchImpl }),
    ).resolves.toEqual({
      accountId: '0.0.11728634',
      memo: 'probono:grant:grant-1234',
      key,
      createdTimestamp: '1796388471.224677920',
      deleted: false,
    })
  })

  it.each([
    ['a missing account', { status: 404, body: { _status: { messages: [] } } }],
    [
      'another account in the body',
      {
        body: {
          account: '0.0.1',
          memo: '',
          key: null,
          created_timestamp: '1.000000000',
          deleted: false,
        },
      },
    ],
    [
      'no creation time',
      { body: { account: '0.0.11728634', memo: '', key: null, deleted: false } },
    ],
  ])('throws MirrorNodeError on %s', async (_name, route) => {
    const { fetchImpl } = fakeFetch({ [path]: route })
    await expect(
      fetchAccount('0.0.11728634', { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toBeInstanceOf(MirrorNodeError)
  })
})

describe('fetchTokenBalance', () => {
  const path = `/api/v1/accounts/0.0.11728634/tokens?token.id=${USDC}`

  it('returns the balance of an associated token exactly', async () => {
    const body = `{"tokens":[{"token_id":"${USDC}","balance":9007199254740993}],"links":{"next":null}}`
    const { fetchImpl } = fakeFetch({ [path]: { body } })
    await expect(
      fetchTokenBalance('0.0.11728634', USDC, { baseUrl: BASE, fetch: fetchImpl }),
    ).resolves.toBe(9007199254740993n)
  })

  it('returns zero when the account has no relation with the token', async () => {
    const { fetchImpl } = fakeFetch({ [path]: { body: { tokens: [], links: { next: null } } } })
    await expect(
      fetchTokenBalance('0.0.11728634', USDC, { baseUrl: BASE, fetch: fetchImpl }),
    ).resolves.toBe(0n)
  })

  it.each([
    ['an HTTP error', { status: 503, body: 'busy' }],
    ['no tokens list', { body: { links: { next: null } } }],
    ['a balance that is not an integer', { body: { tokens: [{ token_id: USDC, balance: '12' }] } }],
    ['another token', { body: { tokens: [{ token_id: '0.0.1', balance: 5 }] } }],
  ])('throws MirrorNodeError on %s, never zero', async (_name, route) => {
    const { fetchImpl } = fakeFetch({ [path]: route })
    await expect(
      fetchTokenBalance('0.0.11728634', USDC, { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toBeInstanceOf(MirrorNodeError)
  })
})

describe('fetchTopicMessagesSince', () => {
  const TOPIC = '0.0.11726414'
  const FROM = '1796375465.000000000'
  const first = `/api/v1/topics/${TOPIC}/messages?timestamp=gte:${FROM}&order=asc&limit=100`
  const second = `/api/v1/topics/${TOPIC}/messages?timestamp=gt:1796375470.000000000&order=asc&limit=100`
  const decision: Message = {
    v: 1,
    type: 'policy.decision',
    grantId: 'grant-0011223344556677',
    provider: 'node-1.providers.probono.eth',
    amount: '1',
    approved: false,
    reason: 'over_budget',
  }

  function entry(sequence: number, seconds: number, bytes: Uint8Array | string) {
    const message = typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('base64')
    return {
      topic_id: TOPIC,
      sequence_number: sequence,
      consensus_timestamp: `${seconds}.000000000`,
      payer_account_id: '0.0.700',
      message,
    }
  }

  it('reads valid messages from a consensus time onward, across pages', async () => {
    const { fetchImpl, requested } = fakeFetch({
      [first]: {
        body: {
          messages: [entry(7, 1796375470, encodeMessage(decision))],
          links: { next: second },
        },
      },
      [second]: {
        body: { messages: [entry(8, 1796375471, encodeMessage(decision))], links: { next: null } },
      },
    })
    const read = await fetchTopicMessagesSince(TOPIC, FROM, { baseUrl: BASE, fetch: fetchImpl })
    expect(requested).toEqual([first, second])
    expect(read).toEqual([
      {
        sequenceNumber: 7,
        consensusTimestamp: '1796375470.000000000',
        payer: '0.0.700',
        message: decision,
      },
      {
        sequenceNumber: 8,
        consensusTimestamp: '1796375471.000000000',
        payer: '0.0.700',
        message: decision,
      },
    ])
  })

  it('skips messages that are not valid shared messages', async () => {
    const { fetchImpl } = fakeFetch({
      [first]: {
        body: {
          messages: [
            entry(7, 1796375470, Buffer.from('hello').toString('base64')),
            entry(8, 1796375471, encodeMessage(decision)),
          ],
          links: { next: null },
        },
      },
    })
    const read = await fetchTopicMessagesSince(TOPIC, FROM, { baseUrl: BASE, fetch: fetchImpl })
    expect(read.map((item) => item.sequenceNumber)).toEqual([8])
  })

  it('fails on an entry from another topic', async () => {
    const { fetchImpl } = fakeFetch({
      [first]: {
        body: {
          messages: [{ ...entry(7, 1796375470, encodeMessage(decision)), topic_id: '0.0.1' }],
          links: { next: null },
        },
      },
    })
    await expect(
      fetchTopicMessagesSince(TOPIC, FROM, { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toThrow(MirrorNodeError)
  })

  it('fails when the Mirror Node fails', async () => {
    const { fetchImpl } = fakeFetch({ [first]: { status: 503, body: 'down' } })
    await expect(
      fetchTopicMessagesSince(TOPIC, FROM, { baseUrl: BASE, fetch: fetchImpl }),
    ).rejects.toThrow(MirrorNodeError)
  })

  it('refuses a topic ID or timestamp that is not well formed', async () => {
    await expect(fetchTopicMessagesSince('topic', FROM)).rejects.toThrow(RangeError)
    await expect(fetchTopicMessagesSince(TOPIC, '17963')).rejects.toThrow(RangeError)
  })
})
