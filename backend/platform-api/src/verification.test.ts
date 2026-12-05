import type { AddressInfo } from 'node:net'
import type { GrantRequest, TopicMessage, TopicRead } from '@probono/shared'
import { MirrorNodeError } from '@probono/shared'
import { type NameResolver, type Quote, ToolsError } from '@probono/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { ed25519Key, mirrorKeyOf } from '../test/support/keys.ts'
import { topicFeed } from './feed.ts'
import { createPlatformServer } from './server.ts'
import { toolsVerifier, verificationRoutes } from './verification.ts'

const GRANT = 'grant-0011223344556677'
const NOW = Date.parse('2026-12-05T10:00:00.000Z')
const POLICY = 'aa'.repeat(32)

const request: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId: GRANT,
  lab: 'amr-lab.labs.probono.eth',
  title: 'AMR literature',
  specUri: 'https://example.org/spec.md',
  specHash: 'ab'.repeat(32),
  plan: [{ provider: 'fast.providers.probono.eth', model: 'm', calls: 2, unitPrice: '500' }],
  budget: '1000',
  fundBy: 1_800_000_000,
  spendBy: 1_800_100_000,
  account: '0.0.9001',
}

function entry(sequenceNumber: number, message: TopicMessage['message'], payer = '0.0.1001') {
  return {
    sequenceNumber,
    consensusTimestamp: `${1_700_000_000 + sequenceNumber}.000000000`,
    payer,
    message,
  }
}

function feedOf(pages: TopicMessage[][]) {
  const reads: number[] = []
  let page = 0
  const read = async (fromSequence: number): Promise<TopicRead> => {
    reads.push(fromSequence)
    const messages = pages[page] ?? []
    page += 1
    return { messages, rejected: [], nextSequence: fromSequence + messages.length }
  }
  return { feed: topicFeed(read), reads }
}

const resolve: NameResolver = async (name) => {
  if (name === 'amr-lab.labs.probono.eth') return { account: '0.0.1001', status: 'active' }
  if (name === 'fast.providers.probono.eth') {
    return { account: '0.0.2002', status: 'active', endpoint: 'https://fast.example/v1' }
  }
  return null
}

const quote = async () => ({ amount: 500n, payTo: '0.0.2002' }) as Quote

function mirrorFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
}

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

async function start(routes: ReturnType<typeof verificationRoutes>) {
  const server = createPlatformServer({ routes, allowedOrigins: [], log: () => undefined })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return async (grantId: string) => {
    const response = await fetch(`${base}/requests/${grantId}/verification`)
    return { status: response.status, body: await response.json(), headers: response.headers }
  }
}

describe('GET /requests/{grantId}/verification', () => {
  it('runs the tools’ own checks and maps their names', async () => {
    const { feed } = feedOf([[entry(1, request)]])
    const call = await start(
      verificationRoutes({
        feed,
        verify: toolsVerifier({
          resolve,
          quote,
          policyKey: async () => POLICY,
          fetch: mirrorFetch(200, {
            account: '0.0.9001',
            key: mirrorKeyOf(ed25519Key().publicKey),
          }),
        }),
        now: () => NOW,
      }),
    )
    const answer = await call(GRANT)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('access-control-allow-origin')).toBe('*')
    expect(answer.body.grantId).toBe(GRANT)
    expect(answer.body.passed).toBe(false)
    expect(answer.body.checkedAt).toBe(new Date(NOW).toISOString())
    expect(
      answer.body.checks.map((check: { id: string; result: string }) => [check.id, check.result]),
    ).toEqual([
      ['lab', 'pass'],
      ['grantKey', 'fail'],
      ['providers', 'pass'],
      ['budget', 'pass'],
    ])
    for (const check of answer.body.checks) expect(typeof check.detail).toBe('string')
  })

  it('passes when all four checks pass, whatever a mandate would say', async () => {
    const { feed } = feedOf([[entry(1, request)]])
    const pass = { ok: true, reason: 'fine' }
    const call = await start(
      verificationRoutes({
        feed,
        verify: async (subject) => ({
          ...subject,
          grantId: subject.request.grantId,
          checkedAt: NOW,
          checks: {
            labName: pass,
            accountKey: pass,
            providers: pass,
            budget: pass,
            mandate: { ok: false, reason: 'none' },
          },
          passed: false,
          allowed: 0n,
        }),
        now: () => NOW,
      }),
    )
    const answer = await call(GRANT)
    expect(answer.body.passed).toBe(true)
    expect(answer.body.checks).toHaveLength(4)
  })

  it('answers 404 unknown_grant when the feed has no such request', async () => {
    const { feed } = feedOf([
      [
        entry(1, {
          v: 1,
          type: 'grant.result',
          grantId: GRANT,
          resultUri: 'u',
          resultHash: 'ab'.repeat(32),
        }),
      ],
    ])
    const call = await start(
      verificationRoutes({
        feed,
        verify: async () => {
          throw new Error('not called')
        },
        now: () => NOW,
      }),
    )
    const answer = await call(GRANT)
    expect(answer.status).toBe(404)
    expect(answer.body.error).toBe('unknown_grant')
    expect((await call('Not A Grant')).status).toBe(404)
  })

  it('keeps an answer for 30 seconds', async () => {
    let now = NOW
    let runs = 0
    const pass = { ok: true, reason: 'fine' }
    const { feed } = feedOf([[entry(1, request)]])
    const call = await start(
      verificationRoutes({
        feed,
        verify: async (subject) => {
          runs += 1
          return {
            ...subject,
            grantId: subject.request.grantId,
            checkedAt: now,
            checks: {
              labName: pass,
              accountKey: pass,
              providers: pass,
              budget: pass,
              mandate: pass,
            },
            passed: true,
            allowed: 0n,
          }
        },
        now: () => now,
      }),
    )
    await call(GRANT)
    now += 29_000
    await call(GRANT)
    expect(runs).toBe(1)
    now += 2_000
    await call(GRANT)
    expect(runs).toBe(2)
  })

  it('answers 502 when the Mirror Node, the signer or the feed cannot be read', async () => {
    const { feed } = feedOf([[entry(1, request)]])
    const mirrorDown = await start(
      verificationRoutes({
        feed,
        verify: toolsVerifier({
          resolve,
          quote,
          policyKey: async () => POLICY,
          fetch: mirrorFetch(500, {}),
        }),
        now: () => NOW,
      }),
    )
    expect((await mirrorDown(GRANT)).status).toBe(502)
    await close?.()
    const signerDown = await start(
      verificationRoutes({
        feed,
        verify: toolsVerifier({
          resolve,
          quote,
          policyKey: async () => null,
          fetch: mirrorFetch(500, {}),
        }),
        now: () => NOW,
      }),
    )
    expect((await signerDown(GRANT)).body.error).toBe('signer_unavailable')
    await close?.()
    const brokenFeed = topicFeed(async () => {
      throw new MirrorNodeError('down')
    })
    const feedDown = await start(
      verificationRoutes({
        feed: brokenFeed,
        verify: async () => {
          throw new Error('x')
        },
        now: () => NOW,
      }),
    )
    const answer = await feedDown(GRANT)
    expect(answer.status).toBe(502)
    expect(answer.body.error).toBe('mirror_unavailable')
  })
})

describe('failed reads during verification', () => {
  it('answers 502 provider_unavailable when a provider cannot be reached, and never keeps it', async () => {
    const { feed } = feedOf([[entry(1, request)]])
    let quotes = 0
    const call = await start(
      verificationRoutes({
        feed,
        verify: toolsVerifier({
          resolve,
          quote: async () => {
            quotes += 1
            throw new ToolsError('provider_unreachable', 'connect ECONNREFUSED')
          },
          policyKey: async () => POLICY,
          fetch: mirrorFetch(200, {
            account: '0.0.9001',
            key: mirrorKeyOf(ed25519Key().publicKey),
          }),
        }),
        now: () => NOW,
      }),
    )
    const first = await call(GRANT)
    expect(first.status).toBe(502)
    expect(first.body.error).toBe('provider_unavailable')
    const second = await call(GRANT)
    expect(second.status).toBe(502)
    expect(quotes).toBe(2)
  })

  it('answers 502 when a provider answers with an error', async () => {
    const { feed } = feedOf([[entry(1, request)]])
    const call = await start(
      verificationRoutes({
        feed,
        verify: toolsVerifier({
          resolve,
          quote: async () => {
            throw new ToolsError('provider_error', 'HTTP 500')
          },
          policyKey: async () => POLICY,
          fetch: mirrorFetch(200, {
            account: '0.0.9001',
            key: mirrorKeyOf(ed25519Key().publicKey),
          }),
        }),
        now: () => NOW,
      }),
    )
    expect((await call(GRANT)).body.error).toBe('provider_unavailable')
  })
})

describe('topicFeed', () => {
  it('reads only what is new', async () => {
    const { feed, reads } = feedOf([[entry(1, request)], [entry(2, request)]])
    expect(await feed.messages()).toHaveLength(1)
    expect(await feed.messages()).toHaveLength(2)
    expect(reads).toEqual([1, 2])
  })
})
