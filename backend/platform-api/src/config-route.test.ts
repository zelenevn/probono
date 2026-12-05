import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { configRoutes, watchedHealth } from './config-route.ts'
import { createPlatformServer } from './server.ts'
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

async function healthz(healthy: () => Promise<boolean>) {
  const server = createPlatformServer({
    routes: configRoutes(settings, async () => null, healthy),
    allowedOrigins: settings.allowedOrigins,
    log: () => undefined,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  const { port } = server.address() as AddressInfo
  const response = await fetch(`http://127.0.0.1:${port}/healthz`)
  return {
    status: response.status,
    body: await response.json(),
    cors: response.headers.get('access-control-allow-origin'),
  }
}

describe('GET /healthz', () => {
  it('answers ok while the database answers', async () => {
    expect(await healthz(async () => true)).toEqual({
      status: 200,
      body: { status: 'ok' },
      cors: '*',
    })
  })

  it('answers 503 when the database does not answer or its check fails', async () => {
    const down = {
      status: 503,
      body: { error: 'database_unavailable', detail: 'the database does not answer' },
      cors: '*',
    }
    expect(await healthz(async () => false)).toEqual(down)
    expect(await healthz(async () => Promise.reject(new Error('gone')))).toEqual(down)
  })
})

describe('watchedHealth', () => {
  it('logs why the database check failed once per change of state', async () => {
    const outcomes: (Error | null)[] = [
      null,
      new Error('connect ECONNREFUSED 10.0.0.5:5432'),
      new Error('connect ECONNREFUSED 10.0.0.5:5432'),
      null,
      null,
      new Error('the database did not answer within 3000 ms'),
    ]
    const lines: string[] = []
    const healthy = watchedHealth(
      async () => {
        const outcome = outcomes.shift()
        if (outcome) throw outcome
      },
      (line) => lines.push(line),
    )
    const answers: boolean[] = []
    for (let index = 0; index < 6; index += 1) answers.push(await healthy())
    expect(answers).toEqual([true, false, false, true, true, false])
    expect(lines).toEqual([
      'healthz: the database does not answer: connect ECONNREFUSED 10.0.0.5:5432',
      'healthz: the database answers again',
      'healthz: the database does not answer: the database did not answer within 3000 ms',
    ])
  })
})
