import type { AddressInfo } from 'node:net'
import {
  SignerAnswerError,
  ToolsError,
  type ToolsReasonCode,
  toolsReasonCodes,
} from '@probono/tools'
import { afterEach, describe, expect, it } from 'vitest'
import { HttpError } from './errors.ts'
import { createRunnerServer, type RunnerDeps } from './server.ts'

const ORIGIN = 'https://platform.example'
const TOKEN = 'session-token'
const ACCOUNT = '0.0.5005'

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

type Sent = { status: number; headers: Headers; body: unknown; text: string }

async function start(overrides: Partial<RunnerDeps> = {}) {
  const logged: string[] = []
  const server = createRunnerServer({
    allowedOrigins: [ORIGIN],
    sessions: {
      signIn: async () => ({
        token: TOKEN,
        accountId: ACCOUNT,
        expiresAt: '2026-12-05T20:00:00.000Z',
      }),
      accountOf: (token) => (token === TOKEN ? ACCOUNT : null),
    },
    quote: async () => ({
      providerName: 'gw.providers.probono.eth',
      model: 'm',
      unitPrice: '100',
      payTo: '0.0.800',
      maxOutputTokens: 256,
    }),
    grants: {
      open: async (accountId, body) => {
        const { labName } = body as { labName: string }
        if (labName !== 'amr-lab.labs.probono.eth') {
          throw new HttpError(403, 'name_not_yours', `${labName} resolves to 0.0.6006`)
        }
        return {
          grantId: 'grant-0000000000000001',
          accountId: '0.0.9001',
          transactionId: `${accountId}-tx`,
        }
      },
      list: async (accountId) => ({ grants: accountId === ACCOUNT ? [listed] : [] }),
      ownGrant: () => {
        throw new HttpError(404, 'unknown_grant', 'none')
      },
    },
    calls: {
      call: async (accountId, grantId, body) => {
        if (accountId !== ACCOUNT) throw new HttpError(403, 'not_your_grant', 'another account')
        const { prompt } = body as { prompt: string }
        if (prompt === 'outside the plan') throw new ToolsError('signer_refused', 'not_in_plan')
        if (prompt === 'again') throw new HttpError(429, 'too_many_calls', 'wait')
        return { ...made, callId: `${grantId}-call` }
      },
      list: async (_accountId, grantId) => ({ grantId, calls: [] }),
      refreshed: async () => [],
      report: async (accountId, grantId) => {
        if (accountId !== ACCOUNT) throw new HttpError(403, 'not_your_grant', 'another account')
        return `<!DOCTYPE html>\n<title>${grantId}</title>\n`
      },
    },
    log: (line) => logged.push(line),
    ...overrides,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const send = async (
    method: string,
    path: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Sent> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
    const text = await response.text()
    let body: unknown = null
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
    return { status: response.status, headers: response.headers, body, text }
  }
  return { send, logged }
}

const listed = {
  grantId: 'grant-0000000000000001',
  accountId: '0.0.9001',
  labName: 'amr-lab.labs.probono.eth',
  transactionId: '0.0.2-1796388464-000000001',
  openedAt: '2026-12-05T18:00:00.000Z',
  status: 'open' as const,
  signer: {
    state: 'awaiting_request' as const,
    budget: null,
    accepted: '0',
    spent: '0',
    fundBy: null,
    spendBy: null,
  },
}

const made = {
  callId: 'call-0000000000000001',
  answer: 'Two.',
  amount: '10000',
  transactionId: '0.0.7162784-1796388464-000000001',
  receipt: { status: 'missing' as const, sequenceNumber: null, mismatches: [] },
}

const reasonCodes: readonly string[] = toolsReasonCodes

const signerCases: [number, string, number, string][] = [
  [409, 'too_many_open_grants', 429, 'too_many_open_grants'],
  [409, 'too_many_open_grants_for_lab', 429, 'too_many_open_grants_for_lab'],
  [429, 'too_many_grants_for_lab_today', 429, 'too_many_grants_for_lab_today'],
  [502, 'ens_unavailable', 502, 'ens_unavailable'],
  [502, 'mirror_unavailable', 502, 'mirror_unavailable'],
  [403, 'names_not_from_ens', 502, 'names_not_from_ens'],
  [403, 'lab_key_not_on_account', 502, 'lab_key_not_on_account'],
  [401, 'unauthorized', 502, 'signer_token_rejected'],
  [403, 'lab_delisted', 403, 'lab_delisted'],
  [403, 'lab_name_mismatch', 403, 'lab_name_mismatch'],
  [400, 'lab_name_invalid', 400, 'lab_name_invalid'],
  [400, 'invalid_request', 502, 'signer_error'],
]

const signedIn = { authorization: `Bearer ${TOKEN}`, origin: ORIGIN }

describe('web runner server', () => {
  it('answers /healthz to any origin', async () => {
    const { send } = await start()
    const answer = await send('GET', '/healthz', { headers: { origin: 'https://anyone.example' } })
    expect(answer.status).toBe(200)
    expect(answer.body).toEqual({ status: 'ok' })
    expect(answer.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('answers /healthz with 200 while the database answers and 503 when it does not', async () => {
    let answering = true
    const { send } = await start({ healthy: async () => answering })
    const up = await send('GET', '/healthz')
    expect([up.status, up.text]).toEqual([200, '{"status":"ok"}'])
    answering = false
    const down = await send('GET', '/healthz', { headers: { origin: 'https://anyone.example' } })
    expect(down.status).toBe(503)
    expect(down.body).toEqual({
      error: 'database_unavailable',
      detail: 'the web runner database does not answer',
    })
    expect(down.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('answers a failed database query during a request with a 500 the user is not blamed for', async () => {
    const { send, logged } = await start({
      grants: {
        open: async () => {
          throw new Error('connect ECONNREFUSED 10.0.0.5:5432')
        },
        list: async () => ({ grants: [] }),
        ownGrant: async () => {
          throw new Error('unused')
        },
      },
    })
    const answer = await send('POST', '/grants', {
      body: { labName: 'amr-lab.labs.probono.eth' },
      headers: signedIn,
    })
    expect(answer.status).toBe(500)
    expect(answer.body).toEqual({
      error: 'internal_error',
      detail: 'the web runner failed; see its log',
    })
    expect(logged.join('\n')).toContain('ECONNREFUSED')
  })

  it('signs in and allows only the configured origins', async () => {
    const { send } = await start()
    const answer = await send('POST', '/session', { body: {}, headers: { origin: ORIGIN } })
    expect(answer.status).toBe(201)
    expect(answer.body).toEqual({
      token: TOKEN,
      accountId: ACCOUNT,
      expiresAt: '2026-12-05T20:00:00.000Z',
    })
    expect(answer.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    const stranger = await send('POST', '/session', {
      body: {},
      headers: { origin: 'https://evil.example' },
    })
    expect(stranger.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('answers a preflight from an allowed origin and not from another', async () => {
    const { send } = await start()
    const allowed = await send('OPTIONS', '/quotes', {
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    })
    expect(allowed.status).toBe(204)
    expect(allowed.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(allowed.headers.get('access-control-allow-headers')).toContain('authorization')
    const other = await send('OPTIONS', '/quotes', {
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    })
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('passes a sign-in refusal through with its code', async () => {
    const { send } = await start({
      sessions: {
        signIn: async () => {
          throw new HttpError(401, 'signature_invalid', 'no key of 0.0.5005 signed this text')
        },
        accountOf: () => null,
      },
    })
    const answer = await send('POST', '/session', { body: {} })
    expect(answer.status).toBe(401)
    expect(answer.body).toEqual({
      error: 'signature_invalid',
      detail: 'no key of 0.0.5005 signed this text',
    })
  })

  it('needs a session for /quotes', async () => {
    const { send } = await start()
    const answer = await send('POST', '/quotes', { body: { providerName: 'x', model: 'm' } })
    expect(answer.status).toBe(401)
    expect((answer.body as { error: string }).error).toBe('unauthorized')
    const ok = await send('POST', '/quotes', { body: {}, headers: signedIn })
    expect(ok.status).toBe(200)
    expect((ok.body as { unitPrice: string }).unitPrice).toBe('100')
  })

  it('maps tools refusals to their reason code', async () => {
    const cases: [ToolsError, number, string][] = [
      [new ToolsError('name_unresolved', 'x does not resolve'), 404, 'name_unresolved'],
      [new ToolsError('provider_not_active', 'delisted'), 409, 'provider_not_active'],
      [new ToolsError('provider_unreachable', 'down'), 502, 'provider_unreachable'],
      [new ToolsError('resolver_failed', 'rpc down'), 502, 'resolver_failed'],
      [new ToolsError('signer_refused', 'not_in_plan'), 403, 'not_in_plan'],
      [
        new SignerAnswerError(500, 'POST /grants answered 500 internal_error: x'),
        502,
        'signer_error',
      ],
      [
        new SignerAnswerError(401, 'POST /grants answered 401 unauthorized: needs the token'),
        502,
        'signer_token_rejected',
      ],
      [
        new SignerAnswerError(403, 'POST /grants answered 403 forbidden: no'),
        502,
        'signer_token_rejected',
      ],
      [new ToolsError('endpoint_invalid', 'not a URL'), 502, 'endpoint_invalid'],
      ...signerCases.map(
        ([status, code, expectedStatus, expectedCode]) =>
          [
            new SignerAnswerError(status, `POST /grants answered ${status} ${code}: detail`, {
              reason: reasonCodes.includes(code as ToolsReasonCode)
                ? (code as ToolsReasonCode)
                : 'signer_error',
            }),
            expectedStatus,
            expectedCode,
          ] as [ToolsError, number, string],
      ),
    ]
    for (const [error, status, code] of cases) {
      const { send } = await start({
        quote: async () => {
          throw error
        },
      })
      const answer = await send('POST', '/quotes', { body: {}, headers: signedIn })
      expect([answer.status, (answer.body as { error: string }).error]).toEqual([status, code])
      await close?.()
      close = undefined
    }
  })

  it('refuses a body that is not JSON, a wrong media type, and an unknown path', async () => {
    const { send } = await start()
    const media = await send('POST', '/session', { headers: { 'content-type': 'text/plain' } })
    expect(media.status).toBe(415)
    const notFound = await send('GET', '/nowhere')
    expect(notFound.status).toBe(404)
    const wrongMethod = await send('GET', '/session')
    expect(wrongMethod.status).toBe(405)
  })

  it('hides an unexpected failure behind a 500 and logs it', async () => {
    const { send, logged } = await start({
      quote: async () => {
        throw new Error('boom')
      },
    })
    const answer = await send('POST', '/quotes', { body: {}, headers: signedIn })
    expect(answer.status).toBe(500)
    expect((answer.body as { error: string }).error).toBe('internal_error')
    expect(logged.join('\n')).toContain('boom')
  })

  it('opens a grant for the signed-in account and lists its grants', async () => {
    const { send } = await start()
    const opened = await send('POST', '/grants', {
      body: { labName: 'amr-lab.labs.probono.eth' },
      headers: signedIn,
    })
    expect(opened.status).toBe(201)
    expect(opened.body).toEqual({
      grantId: 'grant-0000000000000001',
      accountId: '0.0.9001',
      transactionId: `${ACCOUNT}-tx`,
    })
    const listing = await send('GET', '/grants', { headers: signedIn })
    expect(listing.status).toBe(200)
    expect(listing.body).toEqual({ grants: [listed] })
  })

  it('refuses a grant for a name that resolves elsewhere and needs a session', async () => {
    const { send } = await start()
    const elsewhere = await send('POST', '/grants', {
      body: { labName: 'other.labs.probono.eth' },
      headers: signedIn,
    })
    expect(elsewhere.status).toBe(403)
    expect((elsewhere.body as { error: string }).error).toBe('name_not_yours')
    expect((await send('GET', '/grants')).status).toBe(401)
    expect((await send('POST', '/grants', { body: {} })).status).toBe(401)
  })

  it('makes a paid call on the session’s grant and lists the calls', async () => {
    const { send } = await start()
    const path = '/grants/grant-0000000000000001/calls'
    const answer = await send('POST', path, {
      body: { providerName: 'gw.providers.probono.eth', model: 'm', prompt: 'two?' },
      headers: signedIn,
    })
    expect(answer.status).toBe(201)
    expect(answer.body).toEqual({ ...made, callId: 'grant-0000000000000001-call' })
    const listing = await send('GET', path, { headers: signedIn })
    expect(listing.body).toEqual({ grantId: 'grant-0000000000000001', calls: [] })
    expect((await send('GET', path)).status).toBe(401)
  })

  it('passes the signer’s refusal and the rate limit through', async () => {
    const { send } = await start()
    const path = '/grants/grant-0000000000000001/calls'
    const refused = await send('POST', path, {
      body: { prompt: 'outside the plan' },
      headers: signedIn,
    })
    expect([refused.status, (refused.body as { error: string }).error]).toEqual([
      403,
      'not_in_plan',
    ])
    const limited = await send('POST', path, { body: { prompt: 'again' }, headers: signedIn })
    expect([limited.status, (limited.body as { error: string }).error]).toEqual([
      429,
      'too_many_calls',
    ])
  })

  it('refuses a call path that is not a grant ID', async () => {
    const { send } = await start()
    const answer = await send('GET', '/grants/..%2Fx/calls', { headers: signedIn })
    expect(answer.status).toBe(404)
  })

  it('serves the report page as HTML that cannot run anything', async () => {
    const { send } = await start()
    const page = await send('GET', '/grants/grant-0000000000000001/report', { headers: signedIn })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(page.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    )
    expect(page.headers.get('x-content-type-options')).toBe('nosniff')
    expect(page.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(page.text).toBe('<!DOCTYPE html>\n<title>grant-0000000000000001</title>\n')
    expect((await send('GET', '/grants/grant-0000000000000001/report')).status).toBe(401)
    expect(
      (await send('POST', '/grants/grant-0000000000000001/report', { body: {}, headers: signedIn }))
        .status,
    ).toBe(405)
  })

  it('names the runner’s own token when the signer refuses it', async () => {
    const { send } = await start({
      quote: async () => {
        throw new SignerAnswerError(401, 'POST /grants answered 401 unauthorized: needs the token')
      },
    })
    const answer = await send('POST', '/quotes', { body: {}, headers: signedIn })
    expect(answer.status).toBe(502)
    expect((answer.body as { detail: string }).detail).toContain('POLICY_SIGNER_TOKEN')
  })

  it('logs every refused request on one line, without the body, the token or the prompt', async () => {
    const { send, logged } = await start({
      quote: async () => {
        throw new ToolsError('provider_unreachable', 'POST http://gateway.test/v1 timed out')
      },
    })
    await send('POST', '/quotes', {
      body: { providerName: 'gw.providers.probono.eth', model: 'secret-model-body' },
      headers: signedIn,
    })
    await send('POST', '/grants/grant-0000000000000001/calls', {
      body: { providerName: 'p', model: 'm', prompt: 'outside the plan' },
      headers: signedIn,
    })
    await send('GET', '/grants', { headers: { authorization: 'Bearer wrong-token' } })
    await send('GET', '/nowhere?token=abc')
    await send('GET', '/healthz')
    expect(logged).toEqual([
      'refused POST /quotes 502 provider_unreachable account 0.0.5005: POST http://gateway.test/v1 timed out',
      'refused POST /grants/grant-0000000000000001/calls 403 not_in_plan account 0.0.5005',
      'refused GET /grants 401 unauthorized account none',
      'refused GET /nowhere 404 not_found account none',
    ])
    const all = logged.join('\n')
    for (const secret of ['secret-model-body', 'outside the plan', TOKEN, 'wrong-token', 'abc']) {
      expect(all).not.toContain(secret)
    }
  })

  it('cleans the logged detail of an upstream error and cuts it to 300 characters', async () => {
    const forged = 'refused GET /grants 200 ok account 0.0.1'
    const { send, logged } = await start({
      quote: async () => {
        throw new ToolsError(
          'provider_unreachable',
          `upstream said\r\n${forged}\u0007${'x'.repeat(400)}`,
        )
      },
    })
    await send('POST', '/quotes', { body: {}, headers: signedIn })
    expect(logged).toHaveLength(1)
    const [line] = logged
    const head = 'refused POST /quotes 502 provider_unreachable account 0.0.5005: '
    expect(line?.startsWith(head)).toBe(true)
    const detail = (line ?? '').slice(head.length)
    expect(detail).toHaveLength(300)
    expect(detail.startsWith(`upstream said??${forged}?xxx`)).toBe(true)
    expect(line).not.toMatch(/[^\x20-\x7e]/)
  })

  it('logs no detail on the call and report routes, not even for an internal error', async () => {
    const { send, logged } = await start({
      calls: {
        call: async () => {
          throw new Error('failed while sending prompt: Name the only even prime.')
        },
        list: async () => {
          throw new Error('list failed for prompt: Name the only even prime.')
        },
        refreshed: async () => [],
        report: async () => {
          throw new Error('report failed with prompt: Name the only even prime.')
        },
      },
    })
    await send('POST', '/grants/grant-0000000000000001/calls', {
      body: { providerName: 'p', model: 'm', prompt: 'Name the only even prime.' },
      headers: signedIn,
    })
    await send('GET', '/grants/grant-0000000000000001/calls', { headers: signedIn })
    await send('GET', '/grants/grant-0000000000000001/report', { headers: signedIn })
    expect(logged).toEqual([
      'refused POST /grants/grant-0000000000000001/calls 500 internal_error account 0.0.5005',
      'refused GET /grants/grant-0000000000000001/calls 500 internal_error account 0.0.5005',
      'refused GET /grants/grant-0000000000000001/report 500 internal_error account 0.0.5005',
    ])
  })
})
