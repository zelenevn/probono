import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { TopicMessage } from '@probono/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { configRoutes, watchedHealth } from '../../src/config-route.ts'
import { migrate } from '../../src/database.ts'
import { PgStore } from '../../src/pg-store.ts'
import { createPlatformServer, type Route } from '../../src/server.ts'
import { loadSettings } from '../../src/settings.ts'
import { uploadRoutes } from '../../src/uploads.ts'
import { agentSignature, ed25519Key, mirrorKeyOf } from '../support/keys.ts'
import { freshDatabase, type TestDatabase } from './database.ts'

const GRANT = 'grant-0011223344556677'
const LAB = '0.0.1001'
const NOW = Date.parse('2026-12-05T10:01:00.000Z')
const PUBLIC = 'https://probono-platform-api.zlnck.dev'
const labKey = ed25519Key()
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

let database: TestDatabase
let store: PgStore
let feedMessages: TopicMessage[]
let base: string
let close: () => Promise<void>

async function serve(routes: Route[]) {
  const server = createPlatformServer({
    routes,
    allowedOrigins: ['https://platform.example'],
    log: () => undefined,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

beforeEach(async () => {
  database = await freshDatabase()
  await migrate(database.sql)
  store = new PgStore(database.sql)
  feedMessages = []
  const settings = loadSettings({
    PLATFORM_ADMIN_TOKEN: 'admin-token-0123456789abcdef0123456789',
    PLATFORM_ALLOWED_ORIGINS: 'https://platform.example',
  })
  await serve([
    ...configRoutes(
      settings,
      async () => null,
      watchedHealth(
        () => store.check(),
        () => undefined,
      ),
    ),
    ...uploadRoutes({
      store,
      nonces: store,
      accounts: async (id) => (id === LAB ? { key: mirrorKeyOf(labKey.publicKey) } : null),
      grants: async (grantId) => (grantId === GRANT ? { labAccountId: LAB } : null),
      feed: { messages: async () => feedMessages },
      allowedDomains: ['platform.example'],
      publicUrl: PUBLIC,
      now: () => NOW,
    }),
  ])
})

afterEach(async () => {
  await close()
  await database.drop()
})

async function put(bytes: string | Uint8Array) {
  const timestamp = Math.floor(NOW / 1000)
  const response = await fetch(`${base}/reports/${GRANT}`, {
    method: 'PUT',
    body: typeof bytes === 'string' ? bytes : Buffer.from(bytes),
    headers: {
      'x-probono-account': LAB,
      'x-probono-public-key': labKey.publicKey.toStringRaw(),
      'x-probono-timestamp': String(timestamp),
      'x-probono-signature': agentSignature(labKey, {
        kind: 'report',
        grantId: GRANT,
        sha256: sha(bytes),
        timestamp,
      }),
    },
  })
  return { status: response.status, body: await response.json() }
}

describe('the routes on Postgres', () => {
  it('replaces a report until its result is posted, then locks it, serving the exact bytes', async () => {
    const binary = Uint8Array.from({ length: 300 }, (_, index) => (index * 7) % 256)
    expect(await put(binary)).toEqual({
      status: 201,
      body: { url: `${PUBLIC}/reports/${GRANT}.html`, sha256: sha(binary), bytes: 300 },
    })
    expect((await put('<h1>final</h1>')).status).toBe(201)
    feedMessages.push({
      sequenceNumber: 1,
      consensusTimestamp: '1700000000.000000000',
      payer: LAB,
      message: {
        v: 1,
        type: 'grant.result',
        grantId: GRANT,
        resultUri: 'u',
        resultHash: sha('<h1>final</h1>'),
      },
    })
    const refused = await put('<h1>changed</h1>')
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('already_posted')
    const download = await fetch(`${base}/reports/${GRANT}.html`)
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(download.headers.get('x-content-type-options')).toBe('nosniff')
    expect(download.headers.get('cache-control')).toBe('no-cache')
    expect(download.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    )
    expect(await download.text()).toBe('<h1>final</h1>')
  })

  it('answers /healthz while the database answers, and 503 once it does not', async () => {
    const healthy = await fetch(`${base}/healthz`)
    expect(healthy.status).toBe(200)
    expect(await healthy.json()).toEqual({ status: 'ok' })
    await database.sql.end({ timeout: 5 })
    const down = await fetch(`${base}/healthz`)
    expect(down.status).toBe(503)
    expect(await down.json()).toEqual({
      error: 'database_unavailable',
      detail: 'the database does not answer',
    })
  })

  it('answers 500, not a refusal, when a query fails during a request', async () => {
    await database.sql.end({ timeout: 5 })
    const response = await fetch(`${base}/reports/${GRANT}.html`)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'internal_error',
      detail: 'the platform API failed; see its log',
    })
  })
})
