import type { AddressInfo } from 'node:net'
import { MirrorNodeError } from '@probono/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { GrantView } from './ledger.ts'
import { type OpenedGrant, OpenGrantError } from './open-grant.ts'
import { createSignerServer, type ServerDeps } from './server.ts'

const policyKey = { type: 'ED25519' as const, key: 'aa'.repeat(32) }
const opened = {
  grantId: 'grant-0011223344556677',
  accountId: '0.0.9001',
  transactionId: '0.0.700-1796388464-000000001',
  key: { summary: 'policy AND (lab OR refund)' },
} as unknown as OpenedGrant
const view = { grantId: 'grant-0011223344556677', state: 'open', reserved: '0' } as GrantView

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

async function start(overrides: Partial<ServerDeps> = {}) {
  const logged: string[] = []
  const server = createSignerServer({
    policyKey,
    openGrant: async () => opened,
    grantView: async (grantId) => (grantId === view.grantId ? view : null),
    log: (line) => logged.push(line),
    ...overrides,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const call = async (method: string, path: string, body?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      body,
      headers: body ? { 'content-type': 'application/json' } : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  return { call, logged }
}

describe('signer HTTP API', () => {
  it('answers /healthz', async () => {
    const { call } = await start()
    await expect(call('GET', '/healthz')).resolves.toEqual({ status: 200, body: { status: 'ok' } })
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
