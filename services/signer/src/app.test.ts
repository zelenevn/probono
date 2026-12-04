import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config, encodeMessage, type GrantRequest } from '@probono/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { type AppSettings, signerDeps } from './app.ts'
import { GrantRegistry } from './registry.ts'
import { createSignerServer } from './server.ts'

const BASE = 'https://mirror.test'
const USDC = config.usdc.tokenId
const GRANT = '0.0.500'
const LAB = '0.0.600'
const OPERATOR = '0.0.700'
const DONOR = '0.0.801'
const CREATED = '100.000000000'
const grantId = 'grant-app-0001'
const TOKEN = 'app-test-token-0123456789abcdef0123456789'

const settings: AppSettings = {
  policyKey: PrivateKey.generateED25519(),
  refundKey: PrivateKey.generateED25519(),
  maxOpenGrants: 1,
  operatorAccountId: OPERATOR,
  facilitatorFeePayer: config.facilitator.feePayer,
  usdcTokenId: USDC,
  requestTopicId: config.topics.requests.id,
  mirrorNodeUrl: BASE,
  grantsToken: TOKEN,
}

const grantRequest: GrantRequest = {
  v: 1,
  type: 'grant.request',
  grantId,
  lab: 'lab-a.probono.eth',
  title: 'App test',
  specUri: 'https://example.org/spec.md',
  specHash: 'a'.repeat(64),
  plan: [{ provider: 'node-1.probono.eth', model: 'm', calls: 2, unitPrice: '10000' }],
  budget: '20000',
  fundBy: 4_000_000_000,
  spendBy: 4_000_000_000,
  account: GRANT,
}

function routes(): Record<string, unknown> {
  const feed = `/api/v1/topics/${config.topics.requests.id}/messages?sequencenumber=gte:1&order=asc&limit=100`
  return {
    [feed]: {
      messages: [
        {
          topic_id: config.topics.requests.id,
          sequence_number: 1,
          consensus_timestamp: '150.000000000',
          payer_account_id: LAB,
          message: Buffer.from(encodeMessage(grantRequest)).toString('base64'),
        },
      ],
      links: { next: null },
    },
    [`/api/v1/accounts/${GRANT}`]: {
      account: GRANT,
      memo: `probono:grant:${grantId}`,
      key: null,
      created_timestamp: CREATED,
      deleted: false,
    },
    [`/api/v1/transactions?account.id=${GRANT}&order=asc&limit=100&timestamp=gte:${CREATED}`]: {
      transactions: [
        {
          transaction_id: `${DONOR}-200-000000000`,
          consensus_timestamp: '200.000000001',
          result: 'SUCCESS',
          name: 'CRYPTOTRANSFER',
          memo_base64: '',
          entity_id: null,
          token_transfers: [
            { token_id: USDC, account: DONOR, amount: -25000, is_approval: false },
            { token_id: USDC, account: GRANT, amount: 25000, is_approval: false },
          ],
        },
      ],
      links: { next: null },
    },
    [`/api/v1/accounts/${GRANT}/tokens?token.id=${USDC}`]: {
      tokens: [{ token_id: USDC, balance: 25000 }],
      links: { next: null },
    },
  }
}

function fakeMirror(failing = false) {
  const table = routes()
  return (async (input: URL | string) => {
    if (failing) return new Response('unavailable', { status: 503 })
    const url = new URL(input)
    const key = `${url.pathname}${url.search}`
    if (!(key in table)) return new Response('missing', { status: 404 })
    return new Response(JSON.stringify(table[key]))
  }) as typeof fetch
}

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

async function start(fetchImpl: typeof fetch) {
  const registry = GrantRegistry.open(
    join(mkdtempSync(join(tmpdir(), 'signer-app-')), 'grants.json'),
  )
  registry.add({ grantId, accountId: GRANT, labGrantKey: 'cc'.repeat(32), labAccountId: LAB })
  let created = 0
  const server = createSignerServer({
    ...signerDeps({
      settings,
      registry,
      mirror: { fetch: fetchImpl },
      createAccount: async () => {
        created += 1
        return { accountId: '0.0.9001', transactionId: `${OPERATOR}-1-000000001` }
      },
    }),
    log: () => undefined,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const call = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers:
        body === undefined
          ? {}
          : { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    })
    return { status: response.status, body: await response.json() }
  }
  return { call, created: () => created }
}

describe('the wired signer', () => {
  it('derives a grant from the Mirror Node and the request feed', async () => {
    const { call } = await start(fakeMirror())
    const response = await call('GET', `/grants/${grantId}`)
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      state: 'active',
      spendingAllowed: true,
      accepted: '20000',
      excess: '5000',
      balance: '25000',
      reserved: '0',
      checkHolds: true,
      terms: { budget: '20000' },
    })
  })

  it('answers 502 when the Mirror Node fails, not a grant with zero contributions', async () => {
    const { call } = await start(fakeMirror(true))
    const response = await call('GET', `/grants/${grantId}`)
    expect(response.status).toBe(502)
    expect(response.body.error).toBe('mirror_unavailable')
    expect(response.body).not.toHaveProperty('contributions')
  })

  it('serves the public half of the policy key', async () => {
    const { call } = await start(fakeMirror())
    await expect(call('GET', '/policy-key')).resolves.toEqual({
      status: 200,
      body: { type: 'ED25519', key: settings.policyKey.publicKey.toStringRaw() },
    })
  })

  it('refuses a new grant once the open ones reach the limit, counted from the ledger', async () => {
    const { call, created } = await start(fakeMirror())
    const response = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(response).toMatchObject({ status: 409, body: { error: 'too_many_open_grants' } })
    expect(created()).toBe(0)
  })

  it('counts a grant it cannot read as open, so it creates nothing at the limit', async () => {
    const { call, created } = await start(fakeMirror(true))
    const response = await call('POST', '/grants', {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    })
    expect(response).toMatchObject({ status: 409, body: { error: 'too_many_open_grants' } })
    expect(created()).toBe(0)
  })

  it('answers 401 to a POST with the wrong token and creates nothing', async () => {
    const { call, created } = await start(fakeMirror())
    const body = {
      labGrantKey: PrivateKey.generateED25519().publicKey.toStringRaw(),
      labAccountId: LAB,
    }
    const response = await call('POST', '/grants', body, 'wrong-token-0123456789abcdef0123456789')
    expect(response.status).toBe(401)
    expect(created()).toBe(0)
  })
})
