import { createHash } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrivateKey } from '@hiero-ledger/sdk'
import type { NameResolver } from '@probono/tools'
import { ToolsError } from '@probono/tools'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentSignature,
  ecdsaKey,
  ed25519Key,
  mirrorKeyOf,
  mirrorListKey,
  walletSignatureMap,
} from '../test/support/keys.ts'
import { ApplicationStore } from './application-store.ts'
import { applicationRoutes } from './applications.ts'
import type { MirrorAccount } from './mirror.ts'
import { NonceBook } from './nonces.ts'
import { createPlatformServer } from './server.ts'
import { UpstreamError } from './upstream.ts'

const ADMIN = 'admin-token-0123456789abcdef0123456789'
const NOW = Date.parse('2026-12-05T10:01:00.000Z')
const ISSUED = new Date('2026-12-05T10:00:00.000Z')
const EXPIRES = new Date('2026-12-05T10:10:00.000Z')
const DOMAIN = 'platform.example'

const applicantKey = ed25519Key()
const ecdsaApplicantKey = ecdsaKey()
const agentKey = ecdsaKey()
const strangerKey = ed25519Key()

const APPLICANT = '0.0.1001'
const AGENT = '0.0.1002'
const ECDSA_APPLICANT = '0.0.1003'
const LIST_APPLICANT = '0.0.1004'
const SHARED_AGENT = '0.0.1005'

let accounts: Map<string, MirrorAccount>
let resolveName: NameResolver
let dir: string
let close: (() => Promise<void>) | undefined
let base: string
let nonceCounter = 0
let submitted: Array<{ id: string; role: string; status: string }> = []

function sortKeys(value: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    ),
  )
}

function formHash(form: Record<string, string>): string {
  return `sha256:${createHash('sha256').update(sortKeys(form)).digest('hex')}`
}

const nextNonce = () => String(++nonceCounter).padStart(32, '0')

type WalletDraft = {
  role?: string
  form?: Record<string, string>
  accountId?: string
  key?: PrivateKey
  lines?: Partial<Record<string, string>>
  domain?: string
  issuedAt?: Date
  expiresAt?: Date
  nonce?: string
  mutate?: (message: string) => string
}

const labForm = (label = 'amr-lab', agentAccount = AGENT) => ({
  labName: 'AMR Lab',
  website: 'https://amr.example',
  label,
  agentAccount,
  description: 'Antimicrobial resistance',
})

const namespaceOf: Record<string, string> = { lab: 'labs', donor: 'donors', provider: 'providers' }

function walletBody(draft: WalletDraft = {}) {
  const role = draft.role ?? 'lab'
  const form = draft.form ?? labForm()
  const accountId = draft.accountId ?? APPLICANT
  const values: Record<string, string> = {
    Role: role,
    'Requested name': `${form.label}.${namespaceOf[role] ?? 'labs'}.probono.eth`,
    'Applicant account': accountId,
    'Agent account': form.agentAccount ?? '',
    Network: 'hedera:testnet',
    'Form hash': formHash(form),
    Version: '1',
    Nonce: draft.nonce ?? nextNonce(),
    'Issued At': (draft.issuedAt ?? ISSUED).toISOString(),
    'Expiration Time': (draft.expiresAt ?? EXPIRES).toISOString(),
    ...draft.lines,
  }
  const built = [
    `${draft.domain ?? DOMAIN} wants you to sign a Probono application with your Hedera account:`,
    accountId,
    '',
    'Probono application',
    '',
    ...Object.entries(values).map(([key, value]) => `${key}: ${value}`),
  ].join('\n')
  const message = draft.mutate ? draft.mutate(built) : built
  return {
    role,
    form,
    message,
    signatureMap: walletSignatureMap(draft.key ?? applicantKey, message),
    accountId,
  }
}

type AgentDraft = {
  role?: string
  form?: Record<string, string>
  key?: PrivateKey
  overrides?: Record<string, unknown>
  signOver?: Record<string, unknown>
}

function agentBody(draft: AgentDraft = {}) {
  const role = draft.role ?? 'lab'
  const form = draft.form ?? labForm('agent-lab')
  const key = draft.key ?? applicantKey
  const application = {
    role,
    ensName: `${form.label}.${namespaceOf[role] ?? 'labs'}.probono.eth`,
    applicantAccount: APPLICANT,
    agentAccount: form.agentAccount,
    network: 'hedera:testnet',
    formHash: formHash(form),
    nonce: nextNonce(),
    issuedAt: ISSUED.toISOString(),
    expiresAt: EXPIRES.toISOString(),
    ...draft.overrides,
  }
  return {
    role,
    form,
    application,
    publicKey: key.publicKey.toStringRaw(),
    signature: agentSignature(key, draft.signOver ?? application),
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'platform-api-'))
  accounts = new Map([
    [APPLICANT, { key: mirrorKeyOf(applicantKey.publicKey) }],
    [AGENT, { key: mirrorKeyOf(agentKey.publicKey) }],
    [ECDSA_APPLICANT, { key: mirrorKeyOf(ecdsaApplicantKey.publicKey) }],
    [LIST_APPLICANT, { key: mirrorListKey([strangerKey.publicKey, applicantKey.publicKey], 1) }],
    [SHARED_AGENT, { key: mirrorListKey([agentKey.publicKey, applicantKey.publicKey], 1) }],
  ])
  submitted = []
  resolveName = async (name) =>
    name === 'taken-lab.labs.probono.eth' ? { account: '0.0.4242', status: 'active' } : null
  await startServer()
})

afterEach(async () => {
  await close?.()
  close = undefined
})

let failingSaves = 0

class FailingStore extends ApplicationStore {
  override add(
    record: Parameters<ApplicationStore['add']>[0],
    admit: Parameters<ApplicationStore['add']>[1],
  ) {
    return super.add(record, async (existing) => {
      await admit(existing)
      if (failingSaves > 0) {
        failingSaves -= 1
        throw new Error('disk full')
      }
    })
  }
}

async function startServer() {
  await close?.()
  const server = createPlatformServer({
    routes: applicationRoutes({
      accounts: async (id) => accounts.get(id) ?? null,
      resolveName: (name, namespace) => resolveName(name, namespace),
      store: new FailingStore(join(dir, 'applications.json')),
      nonces: new NonceBook(join(dir, 'nonces.json')),
      allowedDomains: [DOMAIN],
      adminToken: ADMIN,
      now: () => NOW,
      onSubmitted: ({ id, role, status }) => {
        submitted.push({ id, role, status })
      },
    }),
    allowedOrigins: [`https://${DOMAIN}`],
    log: () => undefined,
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  close = () => new Promise((done) => server.close(() => done()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function post(body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/applications`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  })
  return { status: response.status, body: await response.json(), headers: response.headers }
}

async function get(path: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${path}`, { headers })
  return { status: response.status, body: await response.json(), headers: response.headers }
}

async function decide(id: string, body: unknown, token: string | null = ADMIN) {
  const response = await fetch(`${base}/admin/applications/${id}/decision`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
  })
  return { status: response.status, body: await response.json() }
}

async function expectRefusal(body: unknown, status: number, error: string) {
  const answer = await post(body)
  expect(answer.body).toMatchObject({ error })
  expect(answer.status).toBe(status)
  expect(typeof answer.body.detail).toBe('string')
}

describe('POST /applications from a wallet', () => {
  it('accepts an application signed by an ED25519 wallet and reads it back', async () => {
    const answer = await post(walletBody(), { origin: `https://${DOMAIN}` })
    expect(answer.status).toBe(201)
    expect(answer.headers.get('access-control-allow-origin')).toBe(`https://${DOMAIN}`)
    expect(answer.body).toEqual({
      id: expect.stringMatching(/^app-[0-9a-f]{16}$/),
      status: 'submitted',
    })
    const read = await get(`/applications/${answer.body.id}`)
    expect(read.status).toBe(200)
    expect(read.headers.get('access-control-allow-origin')).toBe('*')
    expect(read.body).toEqual({
      id: answer.body.id,
      role: 'lab',
      status: 'submitted',
      ensName: 'amr-lab.labs.probono.eth',
      label: 'amr-lab',
      agentAccount: AGENT,
      ownerAccount: APPLICANT,
      ownerKeyOnAgentAccount: false,
      form: labForm(),
      submittedAt: new Date(NOW).toISOString(),
      approvedAt: null,
      nameIssuedAt: null,
      rejectedAt: null,
      rejectionReason: null,
      ensTransaction: null,
    })
    const list = await get(`/applications?account=${APPLICANT}`)
    expect(list.body).toEqual({
      applications: [
        {
          id: answer.body.id,
          role: 'lab',
          status: 'submitted',
          ensName: 'amr-lab.labs.probono.eth',
          submittedAt: new Date(NOW).toISOString(),
        },
      ],
    })
  })

  it('accepts an application signed by an ECDSA wallet whose account is also the agent', async () => {
    const body = walletBody({
      accountId: ECDSA_APPLICANT,
      key: ecdsaApplicantKey,
      form: labForm('ecdsa-lab', ECDSA_APPLICANT),
    })
    const answer = await post(body)
    expect(answer.status).toBe(201)
    const read = await get(`/applications/${answer.body.id}`)
    expect(read.body.ownerKeyOnAgentAccount).toBe(true)
  })

  it('accepts an account whose key is a list in which one key alone may sign', async () => {
    const answer = await post(
      walletBody({ accountId: LIST_APPLICANT, form: labForm('list-lab', SHARED_AGENT) }),
    )
    expect(answer.status).toBe(201)
    const read = await get(`/applications/${answer.body.id}`)
    expect(read.body.ownerKeyOnAgentAccount).toBe(true)
  })

  it('accepts a form with as many and as long fields as the limits allow', async () => {
    const form: Record<string, string> = { ...labForm('long-lab') }
    for (let index = 0; Object.keys(form).length < 40; index += 1) {
      form[`extra${index}`] = 'x'.repeat(4_000)
    }
    const answer = await post(walletBody({ form }))
    expect(answer.status).toBe(201)
  })

  it('accepts a donor and a provider with its endpoint and models', async () => {
    const donor = await post(
      walletBody({ role: 'donor', form: { label: 'kind-donor', agentAccount: AGENT } }),
    )
    expect(donor.status).toBe(201)
    const provider = await post(
      walletBody({
        role: 'provider',
        form: {
          label: 'fast-models',
          agentAccount: AGENT,
          endpoint: 'https://models.example/v1',
          models: 'model-a, model-b',
        },
      }),
    )
    expect(provider.status).toBe(201)
    expect((await get(`/applications/${provider.body.id}`)).body.ensName).toBe(
      'fast-models.providers.probono.eth',
    )
  })

  it('hands every saved lab, donor and provider application to onSubmitted', async () => {
    const lab = await post(walletBody())
    const donor = await post(
      walletBody({ role: 'donor', form: { label: 'kind-donor', agentAccount: AGENT } }),
    )
    const provider = await post(
      walletBody({
        role: 'provider',
        form: {
          label: 'fast-models',
          agentAccount: AGENT,
          endpoint: 'https://models.example/v1',
          models: 'model-a',
        },
      }),
    )
    expect(submitted).toEqual([
      { id: lab.body.id, role: 'lab', status: 'submitted' },
      { id: donor.body.id, role: 'donor', status: 'submitted' },
      { id: provider.body.id, role: 'provider', status: 'submitted' },
    ])
  })

  it('does not call onSubmitted for a refused application', async () => {
    await post(walletBody({ form: labForm('taken-lab') }))
    expect(submitted).toEqual([])
  })

  it('answers 201 even when onSubmitted throws', async () => {
    await close?.()
    const server = createPlatformServer({
      routes: applicationRoutes({
        accounts: async (id) => accounts.get(id) ?? null,
        resolveName: (name, namespace) => resolveName(name, namespace),
        store: new ApplicationStore(join(dir, 'throwing.json')),
        nonces: new NonceBook(join(dir, 'throwing-nonces.json')),
        allowedDomains: [DOMAIN],
        adminToken: ADMIN,
        now: () => NOW,
        onSubmitted: () => {
          throw new Error('boom')
        },
      }),
      allowedOrigins: [`https://${DOMAIN}`],
      log: () => undefined,
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    close = () => new Promise((done) => server.close(() => done()))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    expect((await post(walletBody())).status).toBe(201)
  })

  it('refuses a wrong shape or a missing or malformed form field', async () => {
    await expectRefusal({ ...walletBody(), role: 'admin' }, 400, 'payload_invalid')
    await expectRefusal({ ...walletBody(), signatureMap: 7 }, 400, 'payload_invalid')
    await expectRefusal('nope', 400, 'payload_invalid')
    const { label: _label, ...noLabel } = labForm()
    await expectRefusal(
      walletBody({ form: noLabel as Record<string, string> }),
      400,
      'payload_invalid',
    )
    await expectRefusal(walletBody({ form: labForm('Bad_Label') }), 400, 'payload_invalid')
    await expectRefusal(walletBody({ form: labForm('ok-lab', 'account') }), 400, 'payload_invalid')
    await expectRefusal(
      walletBody({ role: 'provider', form: { label: 'p', agentAccount: AGENT, models: 'm' } }),
      400,
      'payload_invalid',
    )
    await expectRefusal(
      walletBody({
        role: 'provider',
        form: { label: 'p', agentAccount: AGENT, endpoint: 'ftp://x', models: 'm' },
      }),
      400,
      'payload_invalid',
    )
    await expectRefusal(
      walletBody({
        role: 'provider',
        form: { label: 'p', agentAccount: AGENT, endpoint: 'https://x', models: 'a,,b' },
      }),
      400,
      'payload_invalid',
    )
  })

  it('refuses a form with an invalid Unicode character as payload_invalid', async () => {
    await expectRefusal(
      walletBody({ form: { ...labForm('odd-lab'), description: 'broken \ud800 text' } }),
      400,
      'payload_invalid',
    )
    await expectRefusal(
      walletBody({ form: { ...labForm('odd-key'), '\udc00key': 'value' } }),
      400,
      'payload_invalid',
    )
  })

  it('refuses a signed text that disagrees with the payload', async () => {
    await expectRefusal(walletBody({ lines: { Role: 'donor' } }), 400, 'message_invalid')
    await expectRefusal(
      walletBody({ lines: { 'Requested name': 'other.labs.probono.eth' } }),
      400,
      'message_invalid',
    )
    await expectRefusal(walletBody({ lines: { 'Agent account': '0.0.9' } }), 400, 'message_invalid')
    await expectRefusal(
      walletBody({ lines: { 'Applicant account': '0.0.9' } }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({ lines: { Network: 'hedera:mainnet' } }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({ lines: { 'Form hash': `sha256:${'0'.repeat(64)}` } }),
      400,
      'message_invalid',
    )
    await expectRefusal(walletBody({ domain: 'evil.example' }), 400, 'message_invalid')
    await expectRefusal({ ...walletBody(), accountId: ECDSA_APPLICANT }, 400, 'message_invalid')
    await expectRefusal({ ...walletBody(), message: 'hello' }, 400, 'message_invalid')
  })

  it('refuses a text that does not match its template line for line', async () => {
    await expectRefusal(walletBody({ mutate: (m) => `${m}\nExtra: line` }), 400, 'message_invalid')
    await expectRefusal(walletBody({ mutate: (m) => `${m}\n` }), 400, 'message_invalid')
    await expectRefusal(
      walletBody({ mutate: (m) => m.replace(/\nVersion: 1/, '') }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({
        mutate: (m) => {
          const lines = m.split('\n')
          return [...lines.slice(0, 5), lines[6], lines[5], ...lines.slice(7)].join('\n')
        },
      }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({ mutate: (m) => m.replace('Role: lab', 'Role: läb') }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({ nonce: 'ABCDEF0123456789ABCDEF0123456789' }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({ lines: { 'Issued At': '2026-12-05T10:00:00Z' } }),
      400,
      'message_invalid',
    )
  })

  it('refuses a text outside its times or with times too far apart', async () => {
    await expectRefusal(
      walletBody({ issuedAt: new Date(NOW - 700_000), expiresAt: new Date(NOW - 100_000) }),
      400,
      'message_expired',
    )
    await expectRefusal(
      walletBody({ issuedAt: ISSUED, expiresAt: new Date(ISSUED.getTime() + 600_001) }),
      400,
      'message_expired',
    )
  })

  it('counts a nonce as used only once the application was saved', async () => {
    const body = walletBody({ nonce: '1234567890abcdef1234567890abcdef' })
    failingSaves = 1
    expect((await post(body)).status).toBe(500)
    expect((await post(body)).status).toBe(201)
  })

  it('refuses a nonce accepted before', async () => {
    expect((await post(walletBody({ nonce: 'abcdef0123456789abcdef0123456789' }))).status).toBe(201)
    await expectRefusal(
      walletBody({ nonce: 'abcdef0123456789abcdef0123456789', form: labForm('second-lab') }),
      409,
      'nonce_reused',
    )
  })

  it('refuses an applicant or agent account the Mirror Node does not show', async () => {
    await expectRefusal(
      walletBody({ form: labForm('ghost-lab', '0.0.777') }),
      400,
      'account_unknown',
    )
    accounts.delete(APPLICANT)
    await expectRefusal(walletBody(), 400, 'account_unknown')
  })

  it('refuses a signature by a key that is not the applicant’s', async () => {
    await expectRefusal(walletBody({ key: strangerKey }), 401, 'signature_invalid')
    await expectRefusal({ ...walletBody(), signatureMap: 'AAAA' }, 401, 'signature_invalid')
  })

  it('refuses a signature by the agent account’s key when the applicant is another account', async () => {
    await expectRefusal(walletBody({ key: agentKey }), 401, 'signature_invalid')
    await expectRefusal(agentBody({ key: agentKey }), 401, 'signature_invalid')
  })

  it('reports the first broken rule when a payload breaks two', async () => {
    await expectRefusal(
      walletBody({ form: labForm('Bad_Label'), lines: { Role: 'donor' } }),
      400,
      'payload_invalid',
    )
    await expectRefusal(
      walletBody({ lines: { Network: 'hedera:mainnet' }, expiresAt: new Date(NOW - 1) }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      walletBody({
        issuedAt: new Date(NOW - 700_000),
        expiresAt: new Date(NOW - 100_000),
        key: strangerKey,
      }),
      400,
      'message_expired',
    )
    expect((await post(walletBody({ nonce: 'aaaabbbbccccddddaaaabbbbccccdddd' }))).status).toBe(201)
    await expectRefusal(
      walletBody({
        nonce: 'aaaabbbbccccddddaaaabbbbccccdddd',
        form: labForm('other-lab'),
        key: strangerKey,
      }),
      409,
      'nonce_reused',
    )
    await expectRefusal(
      walletBody({ form: labForm('taken-lab', '0.0.777') }),
      400,
      'account_unknown',
    )
    await expectRefusal(
      walletBody({ form: labForm('taken-lab'), key: strangerKey }),
      401,
      'signature_invalid',
    )
  })

  it('refuses a name that resolves in ENS or that another open application asks for', async () => {
    await expectRefusal(walletBody({ form: labForm('taken-lab') }), 409, 'name_taken')
    const first = await post(walletBody({ form: labForm('wanted-lab') }))
    expect(first.status).toBe(201)
    await expectRefusal(
      walletBody({
        form: labForm('wanted-lab'),
        accountId: ECDSA_APPLICANT,
        key: ecdsaApplicantKey,
      }),
      409,
      'name_taken',
    )
    await decide(first.body.id, { decision: 'reject', reason: 'duplicate' })
    expect(
      (
        await post(
          walletBody({
            form: labForm('wanted-lab'),
            accountId: ECDSA_APPLICANT,
            key: ecdsaApplicantKey,
          }),
        )
      ).status,
    ).toBe(201)
  })

  it('refuses more than 5 from one account or 30 in all in an hour', async () => {
    for (let index = 0; index < 5; index += 1) {
      expect((await post(walletBody({ form: labForm(`lab-${index}`) }))).status).toBe(201)
    }
    await expectRefusal(walletBody({ form: labForm('lab-5') }), 429, 'too_many_applications')
    const seeded = Array.from({ length: 30 }, (_, index) => ({
      id: `app-${index.toString(16).padStart(16, '0')}`,
      role: 'lab',
      status: 'submitted',
      ensName: `seed-${index}.labs.probono.eth`,
      label: `seed-${index}`,
      agentAccount: AGENT,
      ownerAccount: `0.0.${5000 + index}`,
      ownerKeyOnAgentAccount: false,
      form: {},
      submittedAt: new Date(NOW - 60_000).toISOString(),
      approvedAt: null,
      nameIssuedAt: null,
      rejectedAt: null,
      rejectionReason: null,
      ensTransaction: null,
      signedWith: 'wallet',
    }))
    await writeFile(join(dir, 'applications.json'), JSON.stringify({ applications: seeded }))
    await startServer()
    await expectRefusal(
      walletBody({ form: labForm('one-more'), accountId: ECDSA_APPLICANT, key: ecdsaApplicantKey }),
      429,
      'too_many_applications',
    )
  })

  it('answers 502 when the Mirror Node or ENS cannot be read', async () => {
    accounts.get = () => {
      throw new UpstreamError('mirror_unavailable', 'down')
    }
    await expectRefusal(walletBody(), 502, 'mirror_unavailable')
    accounts = new Map([
      [APPLICANT, { key: mirrorKeyOf(applicantKey.publicKey) }],
      [AGENT, { key: mirrorKeyOf(agentKey.publicKey) }],
    ])
    resolveName = async () => {
      throw new ToolsError('resolver_failed', 'ENS read failed')
    }
    await expectRefusal(walletBody(), 502, 'ens_unavailable')
  })
})

describe('POST /applications from an agent', () => {
  it('accepts an application signed the agent way', async () => {
    const answer = await post(agentBody({ form: labForm('agent-lab', SHARED_AGENT) }))
    expect(answer.status).toBe(201)
    const read = await get(`/applications/${answer.body.id}`)
    expect(read.body).toMatchObject({
      ensName: 'agent-lab.labs.probono.eth',
      ownerAccount: APPLICANT,
      agentAccount: SHARED_AGENT,
      ownerKeyOnAgentAccount: true,
    })
  })

  it('refuses times given as Unix seconds or in another ISO form', async () => {
    await expectRefusal(
      agentBody({
        overrides: { issuedAt: ISSUED.getTime() / 1000, expiresAt: EXPIRES.getTime() / 1000 },
      }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      agentBody({ overrides: { issuedAt: '2026-12-05T10:00:00Z' } }),
      400,
      'message_invalid',
    )
  })

  it('refuses a form hash, network or nonce not in the agreed form', async () => {
    await expectRefusal(
      agentBody({ overrides: { formHash: `sha256:${'A'.repeat(64)}` } }),
      400,
      'message_invalid',
    )
    await expectRefusal(
      agentBody({ overrides: { formHash: 'ab'.repeat(32) } }),
      400,
      'message_invalid',
    )
    await expectRefusal(agentBody({ overrides: { network: 'testnet' } }), 400, 'message_invalid')
    await expectRefusal(
      agentBody({ overrides: { nonce: 'nonce-0001-0001' } }),
      400,
      'message_invalid',
    )
  })

  it('refuses an application object that disagrees, a stale one, or a wrong signature', async () => {
    await expectRefusal(
      agentBody({ overrides: { ensName: 'x.labs.probono.eth' } }),
      400,
      'message_invalid',
    )
    await expectRefusal(agentBody({ overrides: { role: 'donor' } }), 400, 'message_invalid')
    await expectRefusal(
      agentBody({ overrides: { network: 'hedera:mainnet' } }),
      400,
      'message_invalid',
    )
    await expectRefusal(agentBody({ overrides: { extra: 'x' } }), 400, 'payload_invalid')
    await expectRefusal(
      agentBody({ overrides: { expiresAt: new Date(NOW - 1).toISOString() } }),
      400,
      'message_expired',
    )
    await expectRefusal(agentBody({ key: strangerKey }), 401, 'signature_invalid')
    await expectRefusal(agentBody({ signOver: { other: 'object' } }), 401, 'signature_invalid')
  })
})

describe('the admin route', () => {
  async function submitted(): Promise<string> {
    return (await post(walletBody({ form: labForm(`admin-${nonceCounter}`) }))).body.id
  }

  it('needs the admin token', async () => {
    const id = await submitted()
    expect((await decide(id, { decision: 'approve' }, null)).status).toBe(401)
    expect((await decide(id, { decision: 'approve' }, `${ADMIN}x`)).body.error).toBe('unauthorized')
  })

  it('moves an application through approved to name_issued', async () => {
    const id = await submitted()
    expect(
      (await decide(id, { decision: 'name_issued', ensTransaction: `0x${'a'.repeat(64)}` })).status,
    ).toBe(409)
    const approved = await decide(id, { decision: 'approve' })
    expect(approved.status).toBe(200)
    expect(approved.body).toMatchObject({
      id,
      status: 'approved',
      approvedAt: new Date(NOW).toISOString(),
    })
    expect((await decide(id, { decision: 'name_issued', ensTransaction: 'nope' })).body.error).toBe(
      'payload_invalid',
    )
    const issued = await decide(id, {
      decision: 'name_issued',
      ensTransaction: `0x${'a'.repeat(64)}`,
    })
    expect(issued.body).toMatchObject({
      status: 'name_issued',
      ensTransaction: `0x${'a'.repeat(64)}`,
    })
    expect((await decide(id, { decision: 'reject', reason: 'late' })).body.error).toBe(
      'invalid_transition',
    )
  })

  it('marks a name issued without a known transaction as null', async () => {
    const id = await submitted()
    await decide(id, { decision: 'approve' })
    const issued = await decide(id, { decision: 'name_issued' })
    expect(issued.status).toBe(200)
    expect(issued.body).toMatchObject({ status: 'name_issued', ensTransaction: null })
    const other = await submitted()
    await decide(other, { decision: 'approve' })
    const nulled = await decide(other, { decision: 'name_issued', ensTransaction: null })
    expect(nulled.body).toMatchObject({ status: 'name_issued', ensTransaction: null })
  })

  it('saves the ENS transaction on an approved application and keeps it when the name is issued', async () => {
    const id = await submitted()
    const hash = `0x${'c'.repeat(64)}`
    const early = await decide(id, { decision: 'ens_transaction', ensTransaction: hash })
    expect(early.status).toBe(409)
    expect(early.body.error).toBe('invalid_transition')
    await decide(id, { decision: 'approve' })
    expect((await decide(id, { decision: 'ens_transaction' })).body.error).toBe('payload_invalid')
    const saved = await decide(id, { decision: 'ens_transaction', ensTransaction: hash })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({
      status: 'approved',
      ensTransaction: hash,
      nameIssuedAt: null,
    })
    const issued = await decide(id, { decision: 'name_issued' })
    expect(issued.body).toMatchObject({ status: 'name_issued', ensTransaction: hash })
  })

  it('rejects with a reason only, and knows no unknown application', async () => {
    const id = await submitted()
    expect((await decide(id, { decision: 'reject' })).body.error).toBe('payload_invalid')
    const rejected = await decide(id, { decision: 'reject', reason: 'not a lab' })
    expect(rejected.body).toMatchObject({ status: 'rejected', rejectionReason: 'not a lab' })
    expect((await decide('app-0000000000000000', { decision: 'approve' })).status).toBe(404)
  })

  it('cannot move a rejected application', async () => {
    const id = await submitted()
    expect((await decide(id, { decision: 'reject', reason: 'not a lab' })).status).toBe(200)
    for (const body of [
      { decision: 'approve' },
      { decision: 'reject', reason: 'again' },
      { decision: 'name_issued', ensTransaction: `0x${'b'.repeat(64)}` },
    ]) {
      const answer = await decide(id, body)
      expect(answer.status).toBe(409)
      expect(answer.body.error).toBe('invalid_transition')
    }
    expect((await get(`/applications/${id}`)).body.status).toBe('rejected')
  })

  it('lists every application for the admin', async () => {
    const id = await submitted()
    const response = await fetch(`${base}/admin/applications`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    const body = await response.json()
    expect(body.applications.map((entry: { id: string }) => entry.id)).toContain(id)
    expect((await fetch(`${base}/admin/applications`)).status).toBe(401)
  })
})

describe('the read routes', () => {
  it('answers 404 for an unknown application and 400 for a malformed account', async () => {
    expect((await get('/applications/app-0000000000000000')).body.error).toBe('unknown_application')
    expect((await get('/applications?account=me')).body.error).toBe('payload_invalid')
  })

  it('keeps the contact email off the public routes, for the admin only', async () => {
    const form = { ...labForm('mail-lab'), email: 'lab@example.org' }
    const id = (await post(walletBody({ form }))).body.id
    const shown = (await get(`/applications/${id}`)).body
    expect(shown.form.label).toBe('mail-lab')
    expect(shown.form).not.toHaveProperty('email')
    const response = await fetch(`${base}/admin/applications`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    const listed = (await response.json()).applications.find((a: { id: string }) => a.id === id)
    expect(listed.form.email).toBe('lab@example.org')
  })

  it('lists newest first', async () => {
    const first = (await post(walletBody({ form: labForm('old-lab') }))).body.id
    const second = (await post(walletBody({ form: labForm('new-lab') }))).body.id
    const list = await get(`/applications?account=${APPLICANT}`)
    expect(list.body.applications.map((entry: { id: string }) => entry.id)).toEqual([second, first])
  })
})
