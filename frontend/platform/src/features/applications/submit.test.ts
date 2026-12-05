import { afterEach, describe, expect, it, vi } from 'vitest'
import { env } from '../../integrations/env'
import { APPLICATION_ERRORS, applicationErrorText } from './api'
import type { ApplicationPayload } from './payload'
import { applicationsEndpoint, submitApplication } from './submit'

const payload: ApplicationPayload = {
  role: 'provider',
  form: { providerName: 'Node A', label: 'node-a' },
  message: 'signed text',
  signatureMap: 'CgQKAhgDEgA=',
  accountId: '0.0.4823001',
}

const respond = (body: unknown, status: number) => {
  const fetchMock = vi.fn<typeof fetch>(async () =>
    typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const builtApiUrl = env.platformApiUrl

afterEach(() => {
  vi.unstubAllGlobals()
  env.platformApiUrl = builtApiUrl
})

describe('submitApplication', () => {
  // Independent of the build's VITE_PLATFORM_API_URL: CI sets it from a repository variable.
  it('defaults to the platform Worker when VITE_PLATFORM_API_URL is empty', () => {
    env.platformApiUrl = undefined
    expect(applicationsEndpoint()).toBe('/api/applications')
  })

  it('uses the platform API when VITE_PLATFORM_API_URL is set', () => {
    env.platformApiUrl = 'https://api.example'
    expect(applicationsEndpoint()).toBe('https://api.example/applications')
  })

  it('POSTs the payload as JSON and reads 201 { id, status }', async () => {
    const fetchMock = respond({ id: 'app-1', status: 'submitted' }, 201)
    const result = await submitApplication(payload, {
      endpoint: 'https://api.example/applications',
    })
    expect(result).toEqual({ ok: true, id: 'app-1', status: 'submitted' })
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe('https://api.example/applications')
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual(payload)
  })

  it('treats a 2xx without the contract body as a failure', async () => {
    respond('ok', 200)
    expect(await submitApplication(payload)).toMatchObject({ ok: false, code: 'bad_response' })
  })

  it.each(Object.entries(APPLICATION_ERRORS))('shows its own text for %s', async (code, text) => {
    respond({ error: code, detail: 'server words' }, 400)
    expect(await submitApplication(payload)).toEqual({
      ok: false,
      httpStatus: 400,
      code,
      error: text,
    })
  })

  it('gives every contract error code a distinct text', () => {
    const codes = [
      'payload_invalid',
      'message_invalid',
      'message_expired',
      'nonce_reused',
      'account_unknown',
      'signature_invalid',
      'name_taken',
      'too_many_applications',
    ]
    expect(Object.keys(APPLICATION_ERRORS).sort()).toEqual(codes.sort())
    expect(new Set(Object.values(APPLICATION_ERRORS)).size).toBe(codes.length)
  })

  it('says a 502 is not the applicant’s fault and falls back to the detail otherwise', async () => {
    respond({ error: 'upstream', detail: 'ENS timed out' }, 502)
    const failed = await submitApplication(payload)
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error).toMatch(/not your fault/)
    respond({ error: 'something_new', detail: 'A new reason.' }, 400)
    expect(await submitApplication(payload)).toMatchObject({ error: 'A new reason.' })
  })

  it('reports a network failure without a status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    expect(await submitApplication(payload)).toEqual({
      ok: false,
      httpStatus: null,
      code: 'unreachable',
      error: 'The application service could not be reached. Try again.',
    })
    expect(applicationErrorText(new Error('x'))).toBe('x')
  })
})
