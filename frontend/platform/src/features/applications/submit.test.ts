import { describe, expect, it, vi } from 'vitest'
import type { ApplicationPayload } from './payload'
import { applicationsEndpoint, submitApplication } from './submit'

const payload: ApplicationPayload = {
  role: 'lab',
  form: { labName: 'Halvorsen Genomics Lab' },
  message: 'signed text',
  signatureMap: 'CgQKAhgDEgA=',
  accountId: '0.0.4823001',
}

const respond = (body: unknown, status: number) =>
  vi.fn<typeof fetch>(async () =>
    typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }),
  )

describe('submitApplication', () => {
  it('defaults to the platform Worker when VITE_APPLICATIONS_URL is empty', () => {
    expect(applicationsEndpoint()).toBe('/api/applications')
  })

  it('POSTs the payload as JSON and reads the 202 answer', async () => {
    const fetchMock = respond({ status: 'received', id: 'app_1' }, 202)
    const result = await submitApplication(payload, {
      fetch: fetchMock,
      endpoint: 'https://apps.example/x',
    })
    expect(result).toEqual({ ok: true, httpStatus: 202, status: 'received', id: 'app_1' })
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe('https://apps.example/x')
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toEqual(payload)
  })

  it('accepts a 2xx without a JSON body', async () => {
    const result = await submitApplication(payload, { fetch: respond('ok', 200) })
    expect(result).toEqual({ ok: true, httpStatus: 200, status: 'received', id: null })
  })

  it('reports the server detail on failure', async () => {
    const result = await submitApplication(payload, {
      fetch: respond({ error: 'invalid_application', detail: 'role is wrong' }, 400),
    })
    expect(result).toEqual({ ok: false, httpStatus: 400, error: 'role is wrong' })
    const bare = await submitApplication(payload, { fetch: respond('', 503) })
    expect(bare).toEqual({
      ok: false,
      httpStatus: 503,
      error: 'The application service answered 503.',
    })
  })

  it('reports a network failure without a status', async () => {
    const failing = vi.fn<typeof fetch>(async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(await submitApplication(payload, { fetch: failing })).toEqual({
      ok: false,
      httpStatus: null,
      error: 'The application service could not be reached.',
    })
  })
})
