import { describe, expect, it } from 'vitest'
import { loadFixtures } from '../test/support/fixtures.ts'
import { canonicalize } from './canonical.ts'
import { MirrorNodeError, readTopic } from './mirror.ts'

const BASE = 'https://mirror.test'
const TOPIC = '0.0.4242'
const PAYER = '0.0.11700642'

const validMessages = loadFixtures()
  .filter((fixture) => fixture.expected === 'ok')
  .map((fixture) => fixture.value)

function entry(sequence: number, text: string, overrides: Record<string, unknown> = {}) {
  return {
    chunk_info: {
      initial_transaction_id: { account_id: PAYER, nonce: 0, scheduled: false },
      number: 1,
      total: 1,
    },
    consensus_timestamp: `17963764${String(sequence).padStart(2, '0')}.088880104`,
    message: Buffer.from(text, 'utf8').toString('base64'),
    payer_account_id: PAYER,
    running_hash: 'aGFzaA==',
    running_hash_version: 3,
    sequence_number: sequence,
    topic_id: TOPIC,
    ...overrides,
  }
}

type Page = { status?: number; body: unknown }

function fakeFetch(pages: Record<string, Page>) {
  const calls: string[] = []
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    const page = pages[url]
    if (!page) return new Response('not found', { status: 404 })
    const body = typeof page.body === 'string' ? page.body : JSON.stringify(page.body)
    return new Response(body, { status: page.status ?? 200 })
  }
  return { fetchImpl: fetchImpl as typeof fetch, calls }
}

const firstUrl = (from = 1) =>
  `${BASE}/api/v1/topics/${TOPIC}/messages?sequencenumber=gte:${from}&order=asc&limit=100`

const read = (fetchImpl: typeof fetch, fromSequence = 1) =>
  readTopic({ topicId: TOPIC, fromSequence, mirrorNodeUrl: BASE, fetch: fetchImpl })

describe('readTopic', () => {
  it('returns typed messages with sequence, timestamp and paying account', async () => {
    const { fetchImpl } = fakeFetch({
      [firstUrl()]: {
        body: { messages: [entry(1, canonicalize(validMessages[0]))], links: { next: null } },
      },
    })
    const result = await read(fetchImpl)
    expect(result).toEqual({
      messages: [
        {
          sequenceNumber: 1,
          consensusTimestamp: '1796376401.088880104',
          payer: PAYER,
          message: validMessages[0],
        },
      ],
      rejected: [],
      nextSequence: 2,
    })
  })

  it('follows links.next in ascending order', async () => {
    const next = `/api/v1/topics/${TOPIC}/messages?order=asc&limit=100&sequencenumber=gt:2`
    const { fetchImpl, calls } = fakeFetch({
      [firstUrl()]: {
        body: {
          messages: [
            entry(1, canonicalize(validMessages[0])),
            entry(2, canonicalize(validMessages[1])),
          ],
          links: { next },
        },
      },
      [`${BASE}${next}`]: {
        body: { messages: [entry(3, canonicalize(validMessages[2]))], links: { next: null } },
      },
    })
    const result = await read(fetchImpl)
    expect(result.messages.map((m) => m.sequenceNumber)).toEqual([1, 2, 3])
    expect(result.nextSequence).toBe(4)
    expect(calls).toEqual([firstUrl(), `${BASE}${next}`])
  })

  it('starts from the given sequence number', async () => {
    const { fetchImpl } = fakeFetch({
      [firstUrl(7)]: { body: { messages: [], links: { next: null } } },
    })
    expect(await read(fetchImpl, 7)).toEqual({ messages: [], rejected: [], nextSequence: 7 })
  })

  it('returns junk in a separate list with its reason code instead of throwing', async () => {
    const pretty = JSON.stringify(validMessages[0], null, 1)
    const { fetchImpl } = fakeFetch({
      [firstUrl()]: {
        body: {
          messages: [
            entry(1, 'hello'),
            entry(2, '{"v":1,"type":"grant.request.v9"}'),
            entry(3, pretty),
            entry(4, canonicalize(validMessages[1])),
          ],
          links: { next: null },
        },
      },
    })
    const result = await read(fetchImpl)
    expect(result.rejected.map((r) => [r.sequenceNumber, r.reason])).toEqual([
      [1, 'invalid_json'],
      [2, 'unknown_type'],
      [3, 'not_canonical'],
    ])
    expect(result.rejected[0]).toMatchObject({
      payer: PAYER,
      consensusTimestamp: expect.any(String),
    })
    expect(result.messages.map((m) => m.sequenceNumber)).toEqual([4])
  })

  const failures: [string, Page | 'network'][] = [
    ['an HTTP error', { status: 500, body: { _status: { messages: [] } } }],
    ['a body that is not JSON', { body: '<html>' }],
    ['a body without a messages array', { body: { links: { next: null } } }],
    ['a body without links', { body: { messages: [] } }],
    [
      'an entry without payer_account_id',
      {
        body: {
          messages: [entry(1, '{}', { payer_account_id: undefined })],
          links: { next: null },
        },
      },
    ],
    [
      'an entry with a malformed timestamp',
      {
        body: {
          messages: [entry(1, '{}', { consensus_timestamp: 'yesterday' })],
          links: { next: null },
        },
      },
    ],
    [
      'an entry with invalid base64',
      {
        body: { messages: [entry(1, '{}', { message: '!!!' })], links: { next: null } },
      },
    ],
    [
      'an entry from another topic',
      {
        body: { messages: [entry(1, '{}', { topic_id: '0.0.1' })], links: { next: null } },
      },
    ],
    [
      'a gap in sequence numbers',
      {
        body: { messages: [entry(1, '{}'), entry(3, '{}')], links: { next: null } },
      },
    ],
    [
      'a first message after the requested one',
      {
        body: { messages: [entry(2, '{}')], links: { next: null } },
      },
    ],
    [
      'a next link to another host',
      {
        body: {
          messages: [entry(1, '{}')],
          links: { next: 'https://evil.test/api/v1/topics/0.0.4242/messages' },
        },
      },
    ],
    ['a network failure', 'network'],
  ]

  it.each(failures)('throws MirrorNodeError on %s', async (_label, page) => {
    const fetchImpl =
      page === 'network'
        ? ((async () => {
            throw new TypeError('fetch failed')
          }) as typeof fetch)
        : fakeFetch({ [firstUrl()]: page }).fetchImpl
    await expect(read(fetchImpl)).rejects.toBeInstanceOf(MirrorNodeError)
  })

  it('refuses a sequence number below 1', async () => {
    const { fetchImpl } = fakeFetch({})
    await expect(read(fetchImpl, 0)).rejects.toThrow(RangeError)
  })

  it('refuses a page size above 100', async () => {
    const { fetchImpl } = fakeFetch({})
    await expect(
      readTopic({ topicId: TOPIC, mirrorNodeUrl: BASE, fetch: fetchImpl, pageSize: 101 }),
    ).rejects.toThrow(RangeError)
  })

  it('refuses a malformed topic id', async () => {
    const { fetchImpl } = fakeFetch({})
    await expect(
      readTopic({ topicId: '0.0.1/../x', mirrorNodeUrl: BASE, fetch: fetchImpl }),
    ).rejects.toThrow(RangeError)
  })
})
