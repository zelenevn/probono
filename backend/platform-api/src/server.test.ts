import { type AddressInfo, connect } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { configRoutes } from './config-route.ts'
import { HttpError } from './http.ts'
import { createPlatformServer, type Route } from './server.ts'
import { loadSettings } from './settings.ts'

const settings = loadSettings({
  PLATFORM_ADMIN_TOKEN: 'admin-token-0123456789abcdef0123456789',
  PLATFORM_ALLOWED_ORIGINS: 'https://platform.example',
})

let close: (() => Promise<void>) | undefined

afterEach(async () => {
  await close?.()
  close = undefined
})

function rawGet(port: number, target: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let text = ''
    socket.setEncoding('utf8')
    socket.setTimeout(2000, () => {
      socket.destroy()
      reject(new Error(`no answer to GET ${target}`))
    })
    socket.on('data', (chunk: string) => {
      text += chunk
    })
    socket.on('error', reject)
    socket.on('end', () => {
      const split = text.indexOf('\r\n\r\n')
      const head = text.slice(0, split).toLowerCase()
      const status = Number(head.split(' ')[1])
      let rest = text.slice(split + 4)
      let body = ''
      if (head.includes('transfer-encoding: chunked')) {
        for (;;) {
          const line = rest.indexOf('\r\n')
          const size = Number.parseInt(rest.slice(0, line), 16)
          if (!size) break
          body += rest.slice(line + 2, line + 2 + size)
          rest = rest.slice(line + 4 + size)
        }
      } else {
        body = rest
      }
      try {
        resolve({ status, body: JSON.parse(body) })
      } catch {
        resolve({ status, body: null })
      }
    })
    socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
  })
}

async function start(routes: Route[], allowedOrigins: string[] = settings.allowedOrigins) {
  const logged: string[] = []
  const server = createPlatformServer({
    routes,
    allowedOrigins,
    log: (line) => logged.push(line),
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, init)
  return { call, logged, port }
}

const extraRoutes: Route[] = [
  {
    method: 'POST',
    pattern: /^\/signed$/,
    access: 'signed',
    handle: async ({ json }) => ({ status: 201, body: await json() }),
  },
  {
    method: 'POST',
    pattern: /^\/admin$/,
    access: 'admin',
    handle: async () => ({ status: 200, body: { ok: true } }),
  },
  {
    method: 'GET',
    pattern: /^\/broken$/,
    access: 'public',
    handle: async () => {
      throw new Error('boom')
    },
  },
  {
    method: 'GET',
    pattern: /^\/refused$/,
    access: 'public',
    handle: async () => {
      throw new HttpError(409, 'name_taken', 'taken')
    },
  },
]

describe('platform HTTP server', () => {
  it('answers /healthz to any origin', async () => {
    const { call } = await start(configRoutes(settings, async () => null))
    const response = await call('/healthz', { headers: { origin: 'https://elsewhere.example' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    await expect(response.json()).resolves.toEqual({ status: 'ok' })
  })

  it('serves /config with the policy key when the signer answers', async () => {
    const { call } = await start(configRoutes(settings, async () => 'ab'.repeat(32)))
    const response = await call('/config')
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      network: 'testnet',
      policySigner: { url: 'http://localhost:8081', policyKey: 'ab'.repeat(32), reachable: true },
      webRunner: { url: 'http://localhost:8088' },
      topics: { requestFeed: '0.0.11726411', receiptLog: '0.0.11726414' },
      usdc: { tokenId: '0.0.429274', decimals: 6 },
      facilitatorFeePayer: '0.0.7162784',
      swap: { router: '0.0.19264', whbar: '0.0.15058', pair: '0.0.11735415' },
      ens: {
        labs: 'labs.probono.eth',
        donors: 'donors.probono.eth',
        providers: 'providers.probono.eth',
      },
      plugin: { marketplace: 'zelenevn/probono', name: 'probono', version: '0.5.0' },
    })
  })

  it('serves /config with a null key when the signer cannot be reached', async () => {
    const { call } = await start(configRoutes(settings, async () => null))
    const body = await (await call('/config')).json()
    expect(body.policySigner).toEqual({
      url: 'http://localhost:8081',
      policyKey: null,
      reachable: false,
    })
  })

  it('answers unknown paths and wrong methods with JSON errors', async () => {
    const { call } = await start(configRoutes(settings, async () => null))
    const missing = await call('/nothing')
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toMatchObject({ error: 'not_found' })
    const wrong = await call('/config', { method: 'DELETE' })
    expect(wrong.status).toBe(405)
    await expect(wrong.json()).resolves.toMatchObject({ error: 'method_not_allowed' })
  })

  it('allows only the configured origins on signed routes', async () => {
    const { call } = await start(extraRoutes)
    const allowed = await call('/signed', {
      method: 'POST',
      body: '{"a":1}',
      headers: { origin: 'https://platform.example', 'content-type': 'application/json' },
    })
    expect(allowed.status).toBe(201)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://platform.example')
    const other = await call('/signed', {
      method: 'POST',
      body: '{"a":1}',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    })
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('answers preflight requests by route access', async () => {
    const { call } = await start(extraRoutes)
    const signed = await call('/signed', {
      method: 'OPTIONS',
      headers: { origin: 'https://platform.example', 'access-control-request-method': 'POST' },
    })
    expect(signed.status).toBe(204)
    expect(signed.headers.get('access-control-allow-origin')).toBe('https://platform.example')
    expect(signed.headers.get('access-control-allow-methods')).toContain('POST')
    const admin = await call('/admin', {
      method: 'OPTIONS',
      headers: { origin: 'https://platform.example', 'access-control-request-method': 'POST' },
    })
    expect(admin.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('sends no CORS header on the admin route', async () => {
    const { call } = await start(extraRoutes)
    const response = await call('/admin', {
      method: 'POST',
      headers: { origin: 'https://platform.example' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('refuses bodies that are not JSON', async () => {
    const { call } = await start(extraRoutes)
    const response = await call('/signed', {
      method: 'POST',
      body: 'nope',
      headers: { 'content-type': 'application/json' },
    })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: 'payload_invalid' })
  })

  it.each(['//', '//?x', 'http://'])(
    'answers 400 to the request target %s and keeps serving',
    async (target) => {
      const { call, port } = await start(configRoutes(settings, async () => null))
      const answer = await rawGet(port, target)
      expect(answer.status).toBe(400)
      expect(answer.body).toEqual({ error: 'invalid_request_target', detail: expect.any(String) })
      expect((await call('/healthz')).status).toBe(200)
    },
  )

  it('answers 500 and logs when the request callback throws, and keeps serving', async () => {
    const unreadable = {
      includes: () => {
        throw new Error('origins unreadable')
      },
    } as unknown as string[]
    const { call, logged } = await start(
      [...configRoutes(settings, async () => null), ...extraRoutes],
      unreadable,
    )
    const answer = await call('/signed', {
      method: 'POST',
      headers: { origin: 'https://platform.example', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(answer.status).toBe(500)
    await expect(answer.json()).resolves.toEqual({
      error: 'internal_error',
      detail: expect.any(String),
    })
    expect(logged.join('\n')).toContain('origins unreadable')
    expect((await call('/healthz')).status).toBe(200)
  })

  it('passes refusals through and hides internal failures', async () => {
    const { call, logged } = await start(extraRoutes)
    const refused = await call('/refused')
    expect(refused.status).toBe(409)
    await expect(refused.json()).resolves.toEqual({ error: 'name_taken', detail: 'taken' })
    const broken = await call('/broken')
    expect(broken.status).toBe(500)
    await expect(broken.json()).resolves.toMatchObject({ error: 'internal_error' })
    expect(logged.join('\n')).toContain('boom')
  })
})
