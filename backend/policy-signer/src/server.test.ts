import type { AddressInfo } from 'node:net'
import { MirrorNodeError } from '@probono/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseError } from './database.ts'
import { OpeningBusyError } from './errors.ts'
import { GrantListQueryError, type GrantPage, type PageQuery } from './grant-list.ts'
import type { GrantView } from './ledger.ts'
import { GrantNotRegisteredError, type OpenedGrant, OpenGrantError } from './open-grant.ts'
import { PaymentRequestError } from './payment-request.ts'
import { DecisionNotPublishedError, type PaymentAnswer } from './payments.ts'
import { createSignerServer, type ServerDeps } from './server.ts'
import { LabResolverError } from './signed-open.ts'

const policyKey = { type: 'ED25519' as const, key: 'aa'.repeat(32) }
const TOKEN = 'grants-token-0123456789abcdef0123456789'
const opened = {
  grantId: 'grant-0011223344556677',
  accountId: '0.0.9001',
  transactionId: '0.0.700-1796388464-000000001',
  key: { summary: 'policy AND (lab OR refund)' },
} as unknown as OpenedGrant
const view = { grantId: 'grant-0011223344556677', state: 'open', reserved: '0' } as GrantView

const listing: GrantPage = {
  grants: [
    { grantId: view.grantId, account: '0.0.9001', state: 'open', spendingAllowed: false },
    { grantId: 'grant-8899aabbccddeeff', account: '0.0.9002', error: 'mirror_unavailable' },
  ],
  next: null,
}

const approval: PaymentAnswer = {
  approved: true,
  transactionId: '0.0.7162784-1796375473-285836711',
  transaction: 'CgQKAhgD',
  lapsesAt: 1_796_375_609,
}

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

async function startRaw(overrides: Partial<ServerDeps> = {}) {
  const server = createSignerServer({
    policyKey,
    grantsToken: TOKEN,
    openGrant: async () => opened,
    openSignedGrant: async () => opened,
    grantView: async (grantId) => (grantId === view.grantId ? view : null),
    listGrants: async () => listing,
    requestPayment: async () => approval,
    log: () => undefined,
    ...overrides,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  return { port: (server.address() as AddressInfo).port }
}

async function start(overrides: Partial<ServerDeps> = {}) {
  const logged: string[] = []
  const server = createSignerServer({
    policyKey,
    grantsToken: TOKEN,
    openGrant: async () => opened,
    openSignedGrant: async () => opened,
    grantView: async (grantId) => (grantId === view.grantId ? view : null),
    listGrants: async () => listing,
    requestPayment: async () => approval,
    log: (line) => logged.push(line),
    ...overrides,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const send = async (
    method: string,
    path: string,
    body: string | undefined,
    headers: Record<string, string>,
  ) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body, headers })
    return { status: response.status, body: await response.json() }
  }
  const call = (method: string, path: string, body?: string) =>
    send(
      method,
      path,
      body,
      body ? { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` } : {},
    )
  return { call, send, logged }
}

describe('signer HTTP API', () => {
  it('answers /healthz', async () => {
    const { call } = await start()
    await expect(call('GET', '/healthz')).resolves.toEqual({ status: 200, body: { status: 'ok' } })
  })

  it('answers /healthz with 200 while the database answers', async () => {
    const { call } = await start({ databaseAnswers: async () => true })
    await expect(call('GET', '/healthz')).resolves.toEqual({ status: 200, body: { status: 'ok' } })
  })

  it('answers /healthz with 503 when the database does not answer', async () => {
    const { call } = await start({ databaseAnswers: async () => false })
    await expect(call('GET', '/healthz')).resolves.toMatchObject({
      status: 503,
      body: { error: 'database_unavailable' },
    })
  })

  it('answers 502 and logs the cause when a database query fails during a request', async () => {
    const { call, logged } = await start({
      grantView: async () => {
        throw new DatabaseError('database query failed: ECONNRESET')
      },
    })
    const response = await call('GET', `/grants/${view.grantId}`)
    expect(response).toMatchObject({ status: 502, body: { error: 'database_unavailable' } })
    expect(JSON.stringify(response.body)).not.toContain('ECONNRESET')
    expect(logged.join('\n')).toContain('ECONNRESET')
  })

  it('returns the public half of the policy key', async () => {
    const { call } = await start()
    await expect(call('GET', '/policy-key')).resolves.toEqual({ status: 200, body: policyKey })
  })

  it('opens a grant and passes the parsed body through', async () => {
    let received: unknown
    const { call } = await start({
      openGrant: async (body) => {
        received = body
        return opened
      },
    })
    const response = await call(
      'POST',
      '/grants',
      JSON.stringify({ labGrantKey: 'k', labAccountId: '0.0.6' }),
    )
    expect(response).toEqual({ status: 201, body: opened })
    expect(received).toEqual({ labGrantKey: 'k', labAccountId: '0.0.6' })
  })

  it.each([
    [
      'an invalid request',
      new OpenGrantError('invalid_request', 'bad key'),
      400,
      'invalid_request',
    ],
    [
      'too many open grants',
      new OpenGrantError('too_many_open_grants', '5 open'),
      409,
      'too_many_open_grants',
    ],
    ['a Mirror Node failure', new MirrorNodeError('HTTP 503'), 502, 'mirror_unavailable'],
    ['a database failure', new DatabaseError('down'), 502, 'database_unavailable'],
    ['an opening that waited too long', new OpeningBusyError('busy'), 503, 'opening_busy'],
    ['anything else', new Error('INSUFFICIENT_PAYER_BALANCE'), 500, 'internal_error'],
  ])('maps %s on POST /grants', async (_name, error, status, code) => {
    const { call } = await start({
      openGrant: async () => {
        throw error
      },
    })
    const response = await call('POST', '/grants', '{}')
    expect(response.status).toBe(status)
    expect(response.body.error).toBe(code)
  })

  it('names the grant and account in a 502 when an account was created but not registered', async () => {
    const { call, logged } = await start({
      openGrant: async () => {
        throw new GrantNotRegisteredError(
          { grantId: 'grant-0011223344556677', accountId: '0.0.9001', transactionId: 'tx-1' },
          new Error('database down'),
        )
      },
    })
    const response = await call('POST', '/grants', '{}')
    expect(response.status).toBe(502)
    expect(response.body).toMatchObject({
      error: 'grant_not_registered',
      grantId: 'grant-0011223344556677',
      accountId: '0.0.9001',
      transactionId: 'tx-1',
    })
    expect(logged.join('\n')).toContain('grant-0011223344556677')
  })

  it('refuses a body that is not JSON', async () => {
    const { call } = await start()
    await expect(call('POST', '/grants', '{')).resolves.toMatchObject({
      status: 400,
      body: { error: 'invalid_json' },
    })
  })

  it('refuses a body above 16 KiB', async () => {
    const { call } = await start()
    const response = await call('POST', '/grants', JSON.stringify({ pad: 'x'.repeat(20_000) }))
    expect(response).toMatchObject({ status: 413, body: { error: 'body_too_large' } })
  })

  it('returns the view of a known grant', async () => {
    const { call } = await start()
    await expect(call('GET', `/grants/${view.grantId}`)).resolves.toEqual({
      status: 200,
      body: view,
    })
  })

  it('answers 404 for an unknown grant or a malformed ID', async () => {
    const { call } = await start()
    await expect(call('GET', '/grants/grant-ffffffffffffffff')).resolves.toMatchObject({
      status: 404,
      body: { error: 'unknown_grant' },
    })
    await expect(call('GET', '/grants/NOT_AN_ID')).resolves.toMatchObject({ status: 404 })
  })

  it('answers an error, never an empty grant, when the Mirror Node fails', async () => {
    const { call, logged } = await start({
      grantView: async () => {
        throw new MirrorNodeError('Mirror Node returned HTTP 503')
      },
    })
    const response = await call('GET', `/grants/${view.grantId}`)
    expect(response).toEqual({
      status: 502,
      body: { error: 'mirror_unavailable', detail: 'Mirror Node returned HTTP 503' },
    })
    expect(logged.join('\n')).toContain('HTTP 503')
  })

  it('answers 404 for other paths and 405 for other methods', async () => {
    const { call } = await start()
    await expect(call('GET', '/nowhere')).resolves.toMatchObject({ status: 404 })
    await expect(call('DELETE', '/grants')).resolves.toMatchObject({ status: 405 })
    await expect(call('POST', '/policy-key', '{}')).resolves.toMatchObject({ status: 405 })
  })

  it('does not reveal the details of an internal error', async () => {
    const { call } = await start({
      openGrant: async () => {
        throw new Error('secret detail')
      },
    })
    const response = await call('POST', '/grants', '{}')
    expect(JSON.stringify(response.body)).not.toContain('secret detail')
  })
})

describe('POST /grants access', () => {
  const body = JSON.stringify({ labGrantKey: 'k', labAccountId: '0.0.6' })
  const json = { 'content-type': 'application/json' }

  it.each([
    ['no Authorization header', { ...json }],
    ['a wrong token', { ...json, authorization: 'Bearer wrong-token' }],
    [
      'a token that is a prefix of the right one',
      { ...json, authorization: `Bearer ${TOKEN.slice(0, -1)}` },
    ],
    ['another scheme', { ...json, authorization: `Basic ${TOKEN}` }],
  ])('answers 401 to %s and opens nothing', async (_name, headers) => {
    let opens = 0
    const { send } = await start({
      openGrant: async () => {
        opens += 1
        return opened
      },
    })
    const response = await send('POST', '/grants', body, headers)
    expect(response).toMatchObject({ status: 401, body: { error: 'unauthorized' } })
    expect(JSON.stringify(response.body)).not.toContain(TOKEN)
    expect(opens).toBe(0)
  })

  it.each([
    ['text/plain', { 'content-type': 'text/plain' }],
    ['form data', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['no content type', {}],
  ])('answers 415 to %s', async (_name, headers) => {
    const { send } = await start()
    const response = await send('POST', '/grants', body, {
      ...headers,
      authorization: `Bearer ${TOKEN}`,
    })
    expect(response).toMatchObject({ status: 415, body: { error: 'unsupported_media_type' } })
  })

  it('accepts application/json with a charset and the bearer scheme in any case', async () => {
    const { send } = await start()
    const response = await send('POST', '/grants', body, {
      'content-type': 'application/json; charset=utf-8',
      authorization: `bearer ${TOKEN}`,
    })
    expect(response.status).toBe(201)
  })

  it('does not ask for the token on reads', async () => {
    const { send } = await start()
    await expect(send('GET', `/grants/${view.grantId}`, undefined, {})).resolves.toMatchObject({
      status: 200,
    })
  })
})

describe('POST /grants signed by the lab', () => {
  const body = JSON.stringify({
    labGrantKey: 'k',
    labAccountId: '0.0.6',
    labName: 'amr-lab.labs.probono.eth',
    requestedAt: 1,
    nonce: 'n',
  })
  const signedHeaders = {
    'content-type': 'application/json',
    'x-probono-lab-key': 'ab'.repeat(32),
    'x-probono-lab-signature': 'cd'.repeat(64),
  }

  it('opens a grant without a token, passing the body and both headers through', async () => {
    const received: unknown[] = []
    let tokenOpens = 0
    const { send } = await start({
      openGrant: async () => {
        tokenOpens += 1
        return opened
      },
      openSignedGrant: async (parsed, headers) => {
        received.push(parsed, headers)
        return opened
      },
    })
    const response = await send('POST', '/grants', body, signedHeaders)
    expect(response).toEqual({ status: 201, body: opened })
    expect(received).toEqual([
      JSON.parse(body),
      { key: 'ab'.repeat(32), signature: 'cd'.repeat(64) },
    ])
    expect(tokenOpens).toBe(0)
  })

  it('takes the token path when a bearer token is sent, even with lab headers', async () => {
    let signedOpens = 0
    const { send } = await start({
      openSignedGrant: async () => {
        signedOpens += 1
        return opened
      },
    })
    const response = await send('POST', '/grants', body, {
      ...signedHeaders,
      authorization: 'Bearer wrong-token',
    })
    expect(response).toMatchObject({ status: 401, body: { error: 'unauthorized' } })
    expect(signedOpens).toBe(0)
  })

  it.each([
    ['unauthorized', 401],
    ['names_not_from_ens', 403],
    ['lab_name_invalid', 400],
    ['lab_name_mismatch', 403],
    ['lab_delisted', 403],
    ['lab_key_not_on_account', 403],
    ['signature_invalid', 401],
    ['stale_request', 400],
    ['nonce_reused', 409],
    ['too_many_open_grants_for_lab', 409],
    ['too_many_grants_for_lab_today', 429],
  ] as const)('maps %s to HTTP %i', async (reason, status) => {
    const { send } = await start({
      openSignedGrant: async () => {
        throw new OpenGrantError(reason, 'refused')
      },
    })
    const response = await send('POST', '/grants', body, signedHeaders)
    expect(response).toMatchObject({ status, body: { error: reason } })
  })

  it('answers 502 ens_unavailable when ENS cannot be read', async () => {
    const { send } = await start({
      openSignedGrant: async () => {
        throw new LabResolverError('RPC timed out')
      },
    })
    const response = await send('POST', '/grants', body, signedHeaders)
    expect(response).toEqual({
      status: 502,
      body: { error: 'ens_unavailable', detail: 'RPC timed out' },
    })
  })
})

describe('GET /grants', () => {
  it('lists the registry without a token and passes the page query through', async () => {
    let asked: PageQuery | undefined
    const { send } = await start({
      listGrants: async (query) => {
        asked = query
        return listing
      },
    })
    const response = await send(
      'GET',
      '/grants?limit=2&after=grant-0011223344556677',
      undefined,
      {},
    )
    expect(response).toEqual({ status: 200, body: listing })
    expect(asked).toEqual({ limit: 2, after: 'grant-0011223344556677' })
  })

  it('uses the default page when no query is given', async () => {
    let asked: PageQuery | undefined
    const { send } = await start({
      listGrants: async (query) => {
        asked = query
        return listing
      },
    })
    await send('GET', '/grants', undefined, {})
    expect(asked).toEqual({ limit: 20, after: null })
  })

  it.each([
    ['a page above the limit', '/grants?limit=51'],
    ['a limit that is not a number', '/grants?limit=all'],
    ['a cursor that is not a grant ID', '/grants?after=..%2Fregistry'],
  ])('answers 400 to %s and reads nothing', async (_name, path) => {
    let reads = 0
    const { send } = await start({
      listGrants: async () => {
        reads += 1
        return listing
      },
    })
    const response = await send('GET', path, undefined, {})
    expect(response).toMatchObject({ status: 400, body: { error: 'invalid_query' } })
    expect(reads).toBe(0)
  })

  it('answers 400 to a cursor that names no grant in the registry', async () => {
    const { send } = await start({
      listGrants: async () => {
        throw new GrantListQueryError('no grant grant-ffffffffffffffff in the registry')
      },
    })
    const response = await send('GET', '/grants?after=grant-ffffffffffffffff', undefined, {})
    expect(response).toMatchObject({ status: 400, body: { error: 'invalid_query' } })
  })

  it('still asks for the token to open a grant', async () => {
    const { send } = await start()
    const body = JSON.stringify({ labGrantKey: 'k', labAccountId: '0.0.6' })
    const response = await send('POST', '/grants', body, { 'content-type': 'application/json' })
    expect(response).toMatchObject({ status: 401, body: { error: 'unauthorized' } })
  })
})

describe('POST /payments', () => {
  const request = { requestId: 'req-0001', grantId: 'grant-0011223344556677' }
  const body = JSON.stringify(request)
  const signature = 'ab'.repeat(64)
  const headers = { 'content-type': 'application/json', 'x-probono-signature': signature }

  it('passes the parsed body and the signature header through and answers 200', async () => {
    let received: unknown[] = []
    const { send } = await start({
      requestPayment: async (...args) => {
        received = args
        return approval
      },
    })
    await expect(send('POST', '/payments', body, headers)).resolves.toEqual({
      status: 200,
      body: approval,
    })
    expect(received).toEqual([request, signature])
  })

  it('answers a refusal with 200, because a refusal is a decision', async () => {
    const { send } = await start({
      requestPayment: async () => ({ approved: false, reason: 'over_budget' }),
    })
    await expect(send('POST', '/payments', body, headers)).resolves.toEqual({
      status: 200,
      body: { approved: false, reason: 'over_budget' },
    })
  })

  it('needs no bearer token, because the lab signature authenticates it', async () => {
    const { send } = await start()
    const response = await send('POST', '/payments', body, headers)
    expect(response.status).toBe(200)
  })

  it('passes a missing signature header through as undefined', async () => {
    let received: unknown = 'not called'
    const { send } = await start({
      requestPayment: async (_body, presented) => {
        received = presented
        return approval
      },
    })
    await send('POST', '/payments', body, { 'content-type': 'application/json' })
    expect(received).toBeUndefined()
  })

  it.each([
    [
      'a malformed request',
      new PaymentRequestError('invalid_request', 'x'),
      400,
      'invalid_request',
    ],
    ['a bad signature', new PaymentRequestError('unauthorized', 'x'), 401, 'unauthorized'],
    ['a stale request', new PaymentRequestError('stale_request', 'x'), 400, 'stale_request'],
    [
      'a reused requestId',
      new PaymentRequestError('request_id_reused', 'x'),
      409,
      'request_id_reused',
    ],
    ['the rate limit', new PaymentRequestError('too_many_requests', 'x'), 429, 'too_many_requests'],
    [
      'an unpublished decision',
      new DecisionNotPublishedError('the decision could not be published'),
      502,
      'decision_not_published',
    ],
    ['a Mirror Node failure', new MirrorNodeError('HTTP 503'), 502, 'mirror_unavailable'],
    ['a database failure', new DatabaseError('down'), 502, 'database_unavailable'],
    ['anything else', new Error('boom'), 500, 'internal_error'],
  ])('maps %s', async (_name, error, status, code) => {
    const { send } = await start({
      requestPayment: async () => {
        throw error
      },
    })
    const response = await send('POST', '/payments', body, headers)
    expect(response).toMatchObject({ status, body: { error: code } })
  })

  it('answers 415 to a body that is not application/json', async () => {
    const { send } = await start()
    const response = await send('POST', '/payments', body, { 'x-probono-signature': signature })
    expect(response).toMatchObject({ status: 415, body: { error: 'unsupported_media_type' } })
  })

  it('answers 400 to a body that is not JSON', async () => {
    const { send } = await start()
    const response = await send('POST', '/payments', '{', headers)
    expect(response).toMatchObject({ status: 400, body: { error: 'invalid_json' } })
  })

  it('answers 405 to other methods', async () => {
    const { send } = await start()
    await expect(send('GET', '/payments', undefined, {})).resolves.toMatchObject({ status: 405 })
  })
})

describe('reads from a browser', () => {
  const origin = { origin: 'https://probono.example' }

  it.each([
    ['/healthz'],
    ['/policy-key'],
    ['/grants'],
    [`/grants/${view.grantId}`],
    ['/grants/grant-ffffffffffffffff'],
  ])('lets any origin read GET %s', async (path) => {
    const { port } = await startRaw()
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: origin })
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })

  it.each([['/healthz'], ['/policy-key'], ['/grants'], [`/grants/${view.grantId}`]])(
    'answers a preflight for GET %s with GET only',
    async (path) => {
      const { port } = await startRaw()
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'OPTIONS',
        headers: { ...origin, 'access-control-request-method': 'GET' },
      })
      expect(response.status).toBe(204)
      expect(response.headers.get('access-control-allow-origin')).toBe('*')
      expect(response.headers.get('access-control-allow-methods')).toBe('GET')
    },
  )

  it.each([
    ['/grants', JSON.stringify({ labGrantKey: 'k', labAccountId: '0.0.6' })],
    ['/payments', JSON.stringify({})],
  ])('sends no CORS headers on POST %s', async (path, body) => {
    const { port } = await startRaw()
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      body,
      headers: { ...origin, 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    })
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it.each([['POST'], ['PUT'], ['DELETE']])(
    'sends no CORS headers on a preflight for %s /grants',
    async (method) => {
      const { port } = await startRaw()
      const response = await fetch(`http://127.0.0.1:${port}/grants`, {
        method: 'OPTIONS',
        headers: { ...origin, 'access-control-request-method': method },
      })
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
      expect(response.headers.get('access-control-allow-methods')).toBeNull()
      expect(response.status).not.toBe(204)
    },
  )

  it('sends no CORS headers on a preflight that names no method', async () => {
    const { port } = await startRaw()
    const response = await fetch(`http://127.0.0.1:${port}/grants`, {
      method: 'OPTIONS',
      headers: origin,
    })
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('sends no CORS headers on a preflight for POST /payments', async () => {
    const { port } = await startRaw()
    const response = await fetch(`http://127.0.0.1:${port}/payments`, {
      method: 'OPTIONS',
      headers: { ...origin, 'access-control-request-method': 'POST' },
    })
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })
})
