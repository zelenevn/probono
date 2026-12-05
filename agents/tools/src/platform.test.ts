import { PrivateKey, PublicKey } from '@hiero-ledger/sdk'
import { canonicalBytes, canonicalize, sha256Hex } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { failure, json } from '../test/support/world.ts'
import {
  APPLICATION_TTL_SECONDS,
  type ApplicationInput,
  buildAgentApplication,
  MAX_UPLOAD_BYTES,
  platformClient,
} from './platform.ts'

const BASE = 'http://platform.test'
const APPLICANT = '0.0.4004'
const accountKey = PrivateKey.generateED25519()
const ecdsaKey = PrivateKey.generateECDSA()
const NOW = Date.parse('2026-12-05T18:00:00.000Z')
const NONCE = '0123456789abcdef0123456789abcdef'

type Seen = { url: string; init: RequestInit | undefined }

function recording(reply: (seen: Seen) => Response, seen: Seen[] = []) {
  return (async (input: string | URL, init?: RequestInit) => {
    const entry = { url: String(input), init }
    seen.push(entry)
    return reply(entry)
  }) as typeof fetch
}

const labInput: ApplicationInput = {
  role: 'lab',
  label: 'amr-lab',
  fields: { labName: '  AMR Lab ', website: 'https://amr.example', description: 'Resistance.' },
}

function build(input: ApplicationInput, key: PrivateKey = accountKey) {
  return buildAgentApplication(
    input,
    { accountId: APPLICANT, privateKey: key },
    {
      now: () => NOW,
      nonce: () => NONCE,
    },
  )
}

describe('buildAgentApplication', () => {
  it('builds the agent form of POST /applications, signed over the application', async () => {
    const body = build(labInput)
    const form = {
      labName: 'AMR Lab',
      website: 'https://amr.example',
      description: 'Resistance.',
      label: 'amr-lab',
      agentAccount: APPLICANT,
    }
    expect(body.role).toBe('lab')
    expect(body.form).toEqual(form)
    expect(body.application).toEqual({
      role: 'lab',
      ensName: 'amr-lab.labs.probono.eth',
      applicantAccount: APPLICANT,
      agentAccount: APPLICANT,
      network: 'hedera:testnet',
      formHash: `sha256:${sha256Hex(canonicalize(form))}`,
      nonce: NONCE,
      issuedAt: '2026-12-05T18:00:00.000Z',
      expiresAt: new Date(NOW + APPLICATION_TTL_SECONDS * 1000).toISOString(),
    })
    expect(body.publicKey).toBe(accountKey.publicKey.toStringDer())
    const signature = Buffer.from(body.signature, 'hex')
    expect(accountKey.publicKey.verify(canonicalBytes(body.application), signature)).toBe(true)
  })

  it('names the agent account given, for a provider with its endpoint and models', async () => {
    const body = build(
      {
        role: 'provider',
        label: 'open-models',
        agentAccount: '0.0.5005',
        fields: { endpoint: 'https://models.example/v1', models: 'llama-3.3-70b,qwen' },
      },
      ecdsaKey,
    )
    expect(body.application).toMatchObject({
      ensName: 'open-models.providers.probono.eth',
      applicantAccount: APPLICANT,
      agentAccount: '0.0.5005',
    })
    expect(body.form).toMatchObject({ agentAccount: '0.0.5005', models: 'llama-3.3-70b,qwen' })
    const key = PublicKey.fromString(body.publicKey)
    expect(key.verify(canonicalBytes(body.application), Buffer.from(body.signature, 'hex'))).toBe(
      true,
    )
  })

  it('makes a fresh nonce by default', () => {
    const account = { accountId: APPLICANT, privateKey: accountKey }
    const first = buildAgentApplication(labInput, account)
    const second = buildAgentApplication(labInput, account)
    expect(first.application.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(first.application.nonce).not.toBe(second.application.nonce)
  })

  it.each([
    ['a label with capitals', { ...labInput, label: 'AMR' }],
    ['a label with a dot', { ...labInput, label: 'amr.lab' }],
    ['an agent account that is not an account ID', { ...labInput, agentAccount: '4004' }],
    ['a field named label', { ...labInput, fields: { label: 'other' } }],
    ['a field named agentAccount', { ...labInput, fields: { agentAccount: '0.0.1' } }],
    ['an empty field', { ...labInput, fields: { website: '  ' } }],
    ['a provider without an endpoint', { role: 'provider', label: 'p', fields: { models: 'm' } }],
    [
      'a provider whose endpoint is not http',
      { role: 'provider', label: 'p', fields: { endpoint: 'ftp://x', models: 'm' } },
    ],
    [
      'a provider without models',
      { role: 'provider', label: 'p', fields: { endpoint: 'https://x.example' } },
    ],
  ])('refuses %s as request_invalid', async (_name, input) => {
    expect(() => build(input as ApplicationInput)).toThrow(/request_invalid/)
  })
})

describe('platformClient', () => {
  it('posts an application and returns its ID and status', async () => {
    const seen: Seen[] = []
    const client = platformClient({
      url: BASE,
      fetch: recording(() => json({ id: 'app-0123456789abcdef', status: 'submitted' }, 201), seen),
    })
    const body = build(labInput)
    await expect(client.submitApplication(body)).resolves.toEqual({
      id: 'app-0123456789abcdef',
      status: 'submitted',
    })
    expect(seen[0]?.url).toBe(`${BASE}/applications`)
    expect(seen[0]?.init?.method).toBe('POST')
    expect(new Headers(seen[0]?.init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual(body)
  })

  it('lists the applications of an account, newest first as answered', async () => {
    const seen: Seen[] = []
    const applications = [
      {
        id: 'app-0123456789abcdef',
        role: 'lab',
        status: 'name_issued',
        ensName: 'amr-lab.labs.probono.eth',
        submittedAt: '2026-12-05T18:00:00.000Z',
      },
    ]
    const client = platformClient({
      url: `${BASE}/`,
      fetch: recording(() => json({ applications }), seen),
    })
    await expect(client.listApplications(APPLICANT)).resolves.toEqual(applications)
    expect(seen[0]?.url).toBe(`${BASE}/applications?account=${APPLICANT}`)
  })

  it('turns a refusal into platform_error with its code and detail', async () => {
    const client = platformClient({
      url: BASE,
      fetch: recording(() => json({ error: 'name_taken', detail: 'amr-lab is taken' }, 409)),
    })
    const error = await failure(client.submitApplication(build(labInput)))
    expect(error.reason).toBe('platform_error')
    expect(error.detail).toContain('409 name_taken: amr-lab is taken')
  })

  it('reports a platform it cannot reach as platform_unreachable', async () => {
    const client = platformClient({
      url: BASE,
      fetch: recording(() => {
        throw new TypeError('fetch failed')
      }),
    })
    expect((await failure(client.listApplications(APPLICANT))).reason).toBe('platform_unreachable')
  })

  it('refuses a malformed answer as platform_error', async () => {
    const client = platformClient({ url: BASE, fetch: recording(() => json({ id: 7 }, 201)) })
    expect((await failure(client.submitApplication(build(labInput)))).reason).toBe('platform_error')
  })

  it.each([
    ['not a URL', 'platform'],
    ['another scheme', 'ftp://platform.test'],
    ['credentials', 'https://user:pass@platform.test'],
  ])('refuses an address that is %s as config_invalid', (_name, url) => {
    expect(() => platformClient({ url })).toThrow(/config_invalid/)
  })
})

describe('uploads', () => {
  const GRANT = 'grant-0011223344556677'
  const bytes = new TextEncoder().encode('# Specification\n\nSummarise three texts.\n')
  const sha256 = sha256Hex(bytes)
  const applicant = { accountId: APPLICANT, privateKey: accountKey }
  const stored = (kind: string) => ({
    url: `${BASE}/${kind}s/${GRANT}.${kind === 'spec' ? 'md' : 'html'}`,
    sha256,
    bytes: bytes.length,
  })

  it.each([
    ['spec', 'specs'],
    ['report', 'reports'],
  ] as const)('puts a %s with the signed headers and returns where it is', async (kind, path) => {
    const seen: Seen[] = []
    const client = platformClient({
      url: BASE,
      now: () => NOW,
      fetch: recording(() => json(stored(kind), 201), seen),
    })
    await expect(client.upload(kind, GRANT, bytes, applicant)).resolves.toEqual(stored(kind))
    expect(seen[0]?.url).toBe(`${BASE}/${path}/${GRANT}`)
    expect(seen[0]?.init?.method).toBe('PUT')
    expect(Buffer.from(seen[0]?.init?.body as Uint8Array)).toEqual(Buffer.from(bytes))
    const headers = new Headers(seen[0]?.init?.headers)
    expect(headers.get('x-probono-account')).toBe(APPLICANT)
    expect(headers.get('x-probono-public-key')).toBe(accountKey.publicKey.toStringDer())
    expect(headers.get('x-probono-timestamp')).toBe(String(NOW / 1000))
    const signed = { kind, grantId: GRANT, sha256, timestamp: NOW / 1000 }
    const signature = Buffer.from(headers.get('x-probono-signature') ?? '', 'hex')
    expect(accountKey.publicKey.verify(canonicalBytes(signed), signature)).toBe(true)
  })

  it('refuses an answer whose hash is not the hash of the bytes sent', async () => {
    const client = platformClient({
      url: BASE,
      fetch: recording(() => json({ ...stored('spec'), sha256: 'ab'.repeat(32) }, 201)),
    })
    const error = await failure(client.upload('spec', GRANT, bytes, applicant))
    expect(error.reason).toBe('platform_error')
    expect(error.detail).toContain('sha256')
  })

  it('refuses an answer whose address is not http or https', async () => {
    const client = platformClient({
      url: BASE,
      fetch: recording(() => json({ ...stored('spec'), url: 'javascript:alert(1)' }, 201)),
    })
    expect((await failure(client.upload('spec', GRANT, bytes, applicant))).reason).toBe(
      'platform_error',
    )
  })

  it('passes a refusal through as platform_error', async () => {
    const client = platformClient({
      url: BASE,
      fetch: recording(() => json({ error: 'not_grant_lab', detail: 'wrong uploader' }, 403)),
    })
    const error = await failure(client.upload('report', GRANT, bytes, applicant))
    expect(error).toMatchObject({ reason: 'platform_error' })
    expect(error.detail).toContain('403 not_grant_lab')
  })

  it('refuses more than 1 MB before sending anything', async () => {
    const seen: Seen[] = []
    const client = platformClient({ url: BASE, fetch: recording(() => json({}), seen) })
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1)
    expect((await failure(client.upload('report', GRANT, big, applicant))).reason).toBe(
      'request_invalid',
    )
    expect(seen).toEqual([])
  })
})

describe('the agent application, byte for byte', () => {
  const fixedKey = PrivateKey.fromStringED25519('11'.repeat(32))
  const fixed = () =>
    buildAgentApplication(
      { role: 'lab', label: 'amr-lab', agentAccount: '0.0.5005', fields: { labName: 'AMR Lab' } },
      { accountId: APPLICANT, privateKey: fixedKey },
      { now: () => Date.parse('2026-12-05T18:22:00.000Z'), nonce: () => NONCE },
    )
  const formText = '{"agentAccount":"0.0.5005","labName":"AMR Lab","label":"amr-lab"}'
  const signedText =
    '{"agentAccount":"0.0.5005","applicantAccount":"0.0.4004","ensName":"amr-lab.labs.probono.eth","expiresAt":"2026-12-05T18:32:00.000Z","formHash":"sha256:918a4672791da6d2a2fb3c493fa28c9f0fc1fe5c3ecf2d89daac648ffba3edd8","issuedAt":"2026-12-05T18:22:00.000Z","network":"hedera:testnet","nonce":"0123456789abcdef0123456789abcdef","role":"lab"}'
  const signature =
    '70fa4df08909e31aaa97e5132d2c2c40d940f4e217bcb485d12de2d54079c693373deebf714cab075eb39e70cc42e1b478aa254c69d00e4e5078365f55b97a0c'

  it('signs exactly the canonical bytes of the literal application', () => {
    const body = fixed()
    expect(canonicalize(body.form)).toBe(formText)
    expect(`sha256:${sha256Hex(formText)}`).toBe(
      'sha256:918a4672791da6d2a2fb3c493fa28c9f0fc1fe5c3ecf2d89daac648ffba3edd8',
    )
    expect(Buffer.from(canonicalBytes(body.application))).toEqual(Buffer.from(signedText, 'utf8'))
    expect(body.signature).toBe(signature)
    expect(body.publicKey).toBe(
      '302a300506032b6570032100d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737',
    )
  })

  it.each([
    ['upper-case hex', 'ABCDEF0123456789ABCDEF0123456789'],
    ['31 characters', '0123456789abcdef0123456789abcde'],
    ['letters outside hex', 'nonce-0123456789abcdef0123456789'],
  ])('refuses a nonce in %s', (_name, nonce) => {
    expect(() =>
      buildAgentApplication(
        labInput,
        { accountId: APPLICANT, privateKey: accountKey },
        {
          nonce: () => nonce,
        },
      ),
    ).toThrow(/32 lowercase hex/)
  })
})
