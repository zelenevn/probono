import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ecdsaKey, ed25519Key, mirrorKeyOf, mirrorListKey } from '../test/support/keys.ts'
import type { ApplicationRecord } from './application-store.ts'
import { type Creation, mirrorCreations } from './creations.ts'
import type { MirrorAccount } from './mirror.ts'
import { PairingStore } from './pairing-store.ts'
import {
  CODE_ALPHABET,
  fingerprintOf,
  newPairingCode,
  normalizeCode,
  pairingRoutes,
} from './pairings.ts'
import { createPlatformServer } from './server.ts'
import { UpstreamError } from './upstream.ts'

const START = Date.parse('2026-12-06T10:00:00.000Z')
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
const FRONTEND = 'https://platform.probono-lab.app'

const agentKey = ed25519Key()
const ownerKey = ecdsaKey()
const strangerKey = ed25519Key()
const AGENT_HEX = agentKey.publicKey.toStringRaw()

const OWNER = '0.0.2001'
const AGENT = '0.0.2002'
const STRANGER = '0.0.2003'
const APP = 'app-00112233445566aa'

let now: number
let codes: string[]
let accounts: Map<string, MirrorAccount>
let creations: Map<string, Creation>
let applications: Map<string, ApplicationRecord>
let mirrorDown: boolean
let dir: string
let base: string
let close: (() => Promise<void>) | undefined

function application(overrides: Partial<ApplicationRecord> = {}): ApplicationRecord {
  return {
    id: APP,
    role: 'donor',
    status: 'submitted',
    ensName: 'kind-donor.donors.probono.eth',
    label: 'kind-donor',
    agentAccount: AGENT,
    ownerAccount: OWNER,
    ownerKeyOnAgentAccount: true,
    form: {},
    submittedAt: new Date(START).toISOString(),
    approvedAt: null,
    nameIssuedAt: null,
    rejectedAt: null,
    rejectionReason: null,
    ensTransaction: null,
    signedWith: 'wallet',
    ...overrides,
  }
}

function unavailable(): never {
  throw new UpstreamError('mirror_unavailable', 'the Mirror Node is down')
}

beforeEach(async () => {
  now = START
  codes = ['7F3K-Q2XM']
  mirrorDown = false
  dir = await mkdtemp(join(tmpdir(), 'pairings-'))
  accounts = new Map([
    [OWNER, { key: mirrorKeyOf(ownerKey.publicKey) }],
    [STRANGER, { key: mirrorKeyOf(strangerKey.publicKey) }],
    [AGENT, { key: mirrorListKey([agentKey.publicKey, ownerKey.publicKey], 1) }],
  ])
  creations = new Map([[AGENT, { payer: OWNER, transactionId: `${OWNER}-1796551200-000000000` }]])
  applications = new Map()
  const server = createPlatformServer({
    routes: pairingRoutes({
      store: new PairingStore(join(dir, 'pairings.json')),
      applications: { get: async (id) => applications.get(id) ?? null },
      accounts: async (id) => (mirrorDown ? unavailable() : (accounts.get(id) ?? null)),
      creations: async (id) => (mirrorDown ? unavailable() : (creations.get(id) ?? null)),
      frontendUrl: FRONTEND,
      now: () => now,
      newCode: () => codes.shift() ?? 'ZZZZ-ZZZZ',
      sleep: async () => undefined,
    }),
    allowedOrigins: ['https://platform.example'],
    log: () => undefined,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await close?.()
  close = undefined
})

type Reply = { status: number; body: Record<string, unknown>; headers: Headers }

async function call(method: string, path: string, body?: unknown): Promise<Reply> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin: 'https://anywhere.example' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json(), headers: response.headers }
}

const start = (body: unknown = { role: 'donor', agentPublicKey: AGENT_HEX }) =>
  call('POST', '/pairings', body)
const attach = (accountId: string, code = '7F3K-Q2XM') =>
  call('POST', `/pairings/${code}/account`, { accountId })
const apply = (applicationId: string) =>
  call('POST', '/pairings/7F3K-Q2XM/application', { applicationId })
const read = (code = '7F3K-Q2XM') => call('GET', `/pairings/${code}`)

async function expectError(answer: Promise<Reply>, status: number, error: string, detail?: RegExp) {
  const { status: got, body, headers } = await answer
  expect(body).toMatchObject({ error })
  expect(got).toBe(status)
  expect(typeof body.detail).toBe('string')
  expect(headers.get('access-control-allow-origin')).toBe('*')
  if (detail) expect(body.detail).toMatch(detail)
}

describe('POST /pairings', () => {
  it('creates a waiting pairing with a link, a code and a fingerprint', async () => {
    const answer = await start()
    expect(answer.status).toBe(201)
    expect(answer.headers.get('access-control-allow-origin')).toBe('*')
    expect(answer.body).toEqual({
      code: '7F3K-Q2XM',
      role: 'donor',
      agentPublicKey: AGENT_HEX,
      fingerprint: fingerprintOf(AGENT_HEX),
      status: 'waiting',
      accountId: null,
      ownerAccount: null,
      applicationId: null,
      ensName: null,
      createdAt: '2026-12-06T10:00:00.000Z',
      expiresAt: '2026-12-06T10:15:00.000Z',
      url: `${FRONTEND}/connect/7F3K-Q2XM`,
    })
  })

  it('refuses a bad role, a bad key and a body that is not an object', async () => {
    await expectError(start({ role: 'owner', agentPublicKey: AGENT_HEX }), 400, 'payload_invalid')
    await expectError(start({ role: 'lab', agentPublicKey: 'abcd' }), 400, 'payload_invalid')
    await expectError(
      start({ role: 'lab', agentPublicKey: ownerKey.publicKey.toStringRaw() }),
      400,
      'payload_invalid',
    )
    await expectError(start([1, 2]), 400, 'payload_invalid')
  })

  it('allows 60 new pairings an hour in all', async () => {
    for (let index = 0; index < 60; index += 1) {
      codes = []
      expect((await start()).status).toBe(201)
    }
    await expectError(start(), 429, 'too_many_pairings')
    now += 61 * MINUTE
    expect((await start()).status).toBe(201)
  })

  it('answers a preflight from any origin', async () => {
    const response = await fetch(`${base}/pairings`, {
      method: 'OPTIONS',
      headers: { origin: 'https://anywhere.example', 'access-control-request-method': 'POST' },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })
})

describe('GET /pairings/{code}', () => {
  it('reads the code with or without its hyphen, in either case', async () => {
    await start()
    for (const form of ['7F3K-Q2XM', '7F3KQ2XM', '7f3k-q2xm', '7f3kq2xm']) {
      const answer = await read(form)
      expect(answer.status).toBe(200)
      expect(answer.body.code).toBe('7F3K-Q2XM')
    }
  })

  it('answers 404 for an unknown or malformed code', async () => {
    await expectError(read('ABCD-EFGH'), 404, 'pairing_unknown')
    await expectError(read('0000-1111'), 404, 'pairing_unknown')
    await expectError(read('%E0%A4%A'), 404, 'pairing_unknown')
  })

  it('shows a pairing still waiting after 15 minutes as expired', async () => {
    await start()
    now += 15 * MINUTE - 1
    expect((await read()).body.status).toBe('waiting')
    now += 1
    const expired = await read()
    expect(expired.status).toBe(200)
    expect(expired.body.status).toBe('expired')
  })

  it('keeps a pairing with an account readable for 30 days', async () => {
    await start()
    await attach(AGENT)
    now += 29 * DAY
    expect((await read()).body.status).toBe('account_created')
    now += 2 * DAY
    await expectError(read(), 404, 'pairing_unknown')
  })
})

describe('POST /pairings/{code}/account', () => {
  it('accepts the account whose key is the agent’s key or the payer’s key', async () => {
    await start()
    const answer = await attach(AGENT, '7f3kq2xm')
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({
      status: 'account_created',
      accountId: AGENT,
      ownerAccount: OWNER,
    })
    now += 20 * MINUTE
    expect((await read()).body.status).toBe('account_created')
  })

  it('answers a second call with the same account unchanged', async () => {
    await start()
    const first = await attach(AGENT)
    const again = await attach(AGENT)
    expect(again.status).toBe(200)
    expect(again.body).toEqual(first.body)
  })

  it('refuses another account once one is set', async () => {
    await start()
    await attach(AGENT)
    await expectError(attach(STRANGER), 409, 'pairing_state')
  })

  it('refuses an expired pairing', async () => {
    await start()
    now += 15 * MINUTE
    await expectError(attach(AGENT), 410, 'pairing_expired')
  })

  it('refuses an unknown pairing and a malformed account', async () => {
    await expectError(attach(AGENT, 'ABCD-2345'), 404, 'pairing_unknown')
    await start()
    await expectError(attach('agent'), 400, 'payload_invalid')
  })

  it('refuses an account the Mirror Node does not show', async () => {
    await start()
    creations.delete(AGENT)
    await expectError(
      attach(AGENT),
      400,
      'account_mismatch',
      /shows no account 0\.0\.2002, or it is deleted/,
    )
  })

  it('refuses a single key, a list that needs both keys, and a list of three', async () => {
    await start()
    const cases = [
      mirrorKeyOf(agentKey.publicKey),
      mirrorListKey([agentKey.publicKey, ownerKey.publicKey], null),
      mirrorListKey([agentKey.publicKey, ownerKey.publicKey], 2),
      mirrorListKey([agentKey.publicKey, ownerKey.publicKey, strangerKey.publicKey], 1),
    ]
    for (const key of cases) {
      accounts.set(AGENT, { key })
      await expectError(
        attach(AGENT),
        400,
        'account_mismatch',
        /not a list of two keys of which one alone may sign/,
      )
    }
  })

  it('refuses a list without the agent’s key, or with it twice', async () => {
    await start()
    accounts.set(AGENT, { key: mirrorListKey([strangerKey.publicKey, ownerKey.publicKey], 1) })
    await expectError(
      attach(AGENT),
      400,
      'account_mismatch',
      /neither key of 0\.0\.2002 is the agent's key/,
    )
    accounts.set(AGENT, { key: mirrorListKey([agentKey.publicKey, agentKey.publicKey], 1) })
    await expectError(attach(AGENT), 400, 'account_mismatch', /both keys/)
  })

  it('refuses when the other key is not the payer’s key', async () => {
    await start()
    creations.set(AGENT, { payer: STRANGER, transactionId: `${STRANGER}-1-0` })
    await expectError(
      attach(AGENT),
      400,
      'account_mismatch',
      /is not the key of 0\.0\.2003, which paid for its creation/,
    )
  })

  it('refuses when no creating transaction or no payer account is shown', async () => {
    await start()
    creations.set(AGENT, { payer: null, transactionId: null })
    await expectError(attach(AGENT), 400, 'account_mismatch', /no transaction that created/)
    creations.set(AGENT, { payer: '0.0.9999', transactionId: '0.0.9999-1-0' })
    await expectError(attach(AGENT), 400, 'account_mismatch', /no longer exists/)
  })

  it('answers 502 when the Mirror Node fails, and changes nothing', async () => {
    await start()
    mirrorDown = true
    await expectError(attach(AGENT), 502, 'mirror_unavailable')
    mirrorDown = false
    expect((await read()).body.status).toBe('waiting')
  })
})

describe('POST /pairings/{code}/application', () => {
  async function paired() {
    await start()
    await attach(AGENT)
  }

  it('refuses before the account is set, and on an expired pairing', async () => {
    await start()
    applications.set(APP, application())
    await expectError(apply(APP), 409, 'pairing_state')
    now += 15 * MINUTE
    await expectError(apply(APP), 410, 'pairing_expired')
  })

  it('refuses an unknown application, another agent account, another applicant', async () => {
    await paired()
    await expectError(apply(APP), 400, 'application_mismatch')
    const otherAgent = 'app-00000000000000b1'
    applications.set(otherAgent, application({ id: otherAgent, agentAccount: STRANGER }))
    await expectError(apply(otherAgent), 400, 'application_mismatch', /agent account/)
    const otherOwner = 'app-00000000000000b2'
    applications.set(otherOwner, application({ id: otherOwner, ownerAccount: STRANGER }))
    await expectError(apply(otherOwner), 400, 'application_mismatch', /was made by/)
    await expectError(apply('nope'), 400, 'payload_invalid')
    await expectError(
      call('POST', '/pairings/ABCD-2345/application', { applicationId: APP }),
      404,
      'pairing_unknown',
    )
  })

  it('follows the application through approval to the issued name', async () => {
    await paired()
    applications.set(APP, application())
    const applied = await apply(APP)
    expect(applied.status).toBe(200)
    expect(applied.body).toMatchObject({ status: 'applied', applicationId: APP, ensName: null })
    applications.set(APP, application({ status: 'approved' }))
    expect((await read()).body).toMatchObject({ status: 'applied', ensName: null })
    applications.set(APP, application({ status: 'name_issued' }))
    expect((await read()).body).toMatchObject({
      status: 'name_issued',
      ensName: 'kind-donor.donors.probono.eth',
    })
    expect((await apply(APP)).status).toBe(200)
    const later = 'app-00000000000000c1'
    applications.set(later, application({ id: later }))
    await expectError(apply(later), 409, 'pairing_state')
  })

  it('takes a new application after a rejection', async () => {
    await paired()
    applications.set(APP, application({ status: 'rejected' }))
    await apply(APP)
    const second = 'app-00000000000000d1'
    applications.set(second, application({ id: second }))
    expect((await apply(second)).body).toMatchObject({ status: 'applied', applicationId: second })
  })
})

describe('codes and fingerprints', () => {
  it('makes codes of eight characters from the alphabet, in two groups of four', () => {
    for (let index = 0; index < 50; index += 1) {
      const code = newPairingCode()
      expect(code).toMatch(
        /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/,
      )
    }
  })

  it('normalizes codes', () => {
    expect(normalizeCode('7f3k-q2xm')).toBe('7F3K-Q2XM')
    expect(normalizeCode(' 7F3KQ2XM ')).toBe('7F3K-Q2XM')
    expect(normalizeCode('7F3K--Q2XM')).toBeNull()
    expect(normalizeCode('IO01-Q2XM')).toBeNull()
    expect(CODE_ALPHABET).toHaveLength(32)
  })

  it('takes the first 16 hex characters of the SHA-256 of the raw key, in groups of four', () => {
    const hex = createHash('sha256').update(Buffer.alloc(32)).digest('hex')
    const expected = `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
    expect(fingerprintOf('00'.repeat(32))).toBe(expected)
  })
})

describe('mirrorCreations', () => {
  function answering(routes: Record<string, { status: number; body: unknown }>): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = String(input)
      const path = Object.keys(routes).find((candidate) => url.endsWith(candidate))
      const answer = (path && routes[path]) || { status: 404, body: {} }
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }) as typeof fetch
  }

  it('finds the payer of the creating transaction', async () => {
    const fetchImpl = answering({
      '/accounts/0.0.2002': { status: 200, body: { created_timestamp: '1796551200.000000001' } },
      '/transactions?timestamp=1796551200.000000001': {
        status: 200,
        body: {
          transactions: [
            {
              name: 'CRYPTOCREATEACCOUNT',
              entity_id: AGENT,
              result: 'SUCCESS',
              transaction_id: '0.0.2001-1796551190-123456789',
            },
          ],
        },
      },
    })
    await expect(mirrorCreations({ fetch: fetchImpl })(AGENT)).resolves.toEqual({
      payer: OWNER,
      transactionId: '0.0.2001-1796551190-123456789',
    })
  })

  it('answers null for a missing or deleted account, and no payer without a creation', async () => {
    await expect(mirrorCreations({ fetch: answering({}) })(AGENT)).resolves.toBeNull()
    const deleted = answering({ '/accounts/0.0.2002': { status: 200, body: { deleted: true } } })
    await expect(mirrorCreations({ fetch: deleted })(AGENT)).resolves.toBeNull()
    const none = answering({
      '/accounts/0.0.2002': { status: 200, body: { created_timestamp: '1.2' } },
      '/transactions?timestamp=1.2': { status: 200, body: { transactions: [] } },
    })
    await expect(mirrorCreations({ fetch: none })(AGENT)).resolves.toEqual({
      payer: null,
      transactionId: null,
    })
  })

  it('throws an upstream error when the Mirror Node fails', async () => {
    const failing = answering({ '/accounts/0.0.2002': { status: 500, body: {} } })
    await expect(mirrorCreations({ fetch: failing })(AGENT)).rejects.toBeInstanceOf(UpstreamError)
    const noTime = answering({ '/accounts/0.0.2002': { status: 200, body: {} } })
    await expect(mirrorCreations({ fetch: noTime })(AGENT)).rejects.toMatchObject({
      code: 'mirror_unavailable',
    })
  })
})
