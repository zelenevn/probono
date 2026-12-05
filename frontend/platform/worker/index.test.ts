import { afterEach, describe, expect, it, vi } from 'vitest'
import { payloadProblems } from './applications'
import worker from './index'

const valid = {
  role: 'lab',
  form: { labName: 'Halvorsen Genomics Lab', label: 'genomics-lab' },
  message: [
    'localhost wants you to sign a Probono application with your Hedera account:',
    '0.0.4823001',
    '',
    'Probono application',
    '',
    'Role: lab',
    'Requested name: genomics-lab.labs.probono.eth',
    'Applicant account: 0.0.4823001',
    'Agent account: 0.0.4823117',
  ].join('\n'),
  signatureMap: 'CgQKAhgDEgA=',
  accountId: '0.0.4823001',
}

const assets = vi.fn(async () => new Response('asset'))
const env = { ASSETS: { fetch: assets } } as unknown as Parameters<
  NonNullable<typeof worker.fetch>
>[1]

const call = (path: string, init?: RequestInit) =>
  // biome-ignore lint/style/noNonNullAssertion: the Worker defines fetch
  worker.fetch!(
    new Request(`https://platform.example${path}`, init) as Parameters<
      NonNullable<typeof worker.fetch>
    >[0],
    env,
  )

const post = (body: unknown) =>
  call('/api/applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

afterEach(() => vi.restoreAllMocks())

describe('POST /api/applications', () => {
  it('answers a well-formed application with 201 { id, status } and logs it, storing nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const res = await post(valid)
    expect(res.status).toBe(201)
    const body = (await res.json()) as { status: string; id: string }
    expect(Object.keys(body).sort()).toEqual(['id', 'status'])
    expect(body.status).toBe('submitted')
    expect(body.id).toMatch(/^app-[0-9a-f-]{36}$/)
    expect(log).toHaveBeenCalledOnce()
    const line = JSON.parse(String(log.mock.calls[0]?.[0]))
    expect(line).toMatchObject({ event: 'application_received', id: body.id, stored: false })
    expect(line.payload).toEqual(valid)
  })

  it('rejects bad JSON and bad shapes with 400', async () => {
    const bad = await post('{nope')
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: 'payload_invalid' })
    const res = await post({ ...valid, role: 'buyer', accountId: 'x' })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; detail: string }
    expect(body.error).toBe('payload_invalid')
    expect(body.detail).toMatch(/role/)
    expect(body.detail).toMatch(/accountId/)
  })

  it('refuses other methods on the collection', async () => {
    const res = await call('/api/applications')
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
  })

  it('rejects oversized bodies', async () => {
    const res = await post({ ...valid, form: { labName: 'x'.repeat(20_000) } })
    expect(res.status).toBe(413)
  })
})

describe('other routes', () => {
  it('GET /api/applications/:id is 404 not_stored_yet', async () => {
    const res = await call('/api/applications/app_123')
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'not_stored_yet' })
  })

  it('keeps /api/auth/* at 501 and serves assets otherwise', async () => {
    expect((await call('/api/auth/challenge', { method: 'POST' })).status).toBe(501)
    expect((await call('/api/nope')).status).toBe(404)
    expect(await (await call('/lab')).text()).toBe('asset')
  })
})

describe('payloadProblems', () => {
  it('accepts the documented shape, for providers too', () => {
    expect(payloadProblems(valid)).toEqual([])
    const provider = {
      ...valid,
      role: 'provider',
      message: valid.message.replace('Role: lab', 'Role: provider'),
    }
    expect(payloadProblems(provider)).toEqual([])
  })

  it('checks the message against role and account', () => {
    expect(payloadProblems({ ...valid, role: 'donor' })).toContain('message role does not match')
    expect(payloadProblems({ ...valid, accountId: '0.0.9' })).toContain(
      'message account does not match accountId',
    )
    expect(payloadProblems({ ...valid, message: 'hello' })).toContain(
      'message is not a Probono application',
    )
  })

  it('checks form fields and the signature encoding', () => {
    expect(payloadProblems({ ...valid, form: {} })).toContain('form must have 1 to 20 fields')
    expect(payloadProblems({ ...valid, form: { labName: 3 } })[0]).toMatch(/form.labName/)
    expect(payloadProblems({ ...valid, signatureMap: 'not base64!' })).toContain(
      'signatureMap must be a base64 string',
    )
    expect(payloadProblems([])).toEqual(['body must be a JSON object'])
  })
})
