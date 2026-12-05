import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrivateKey } from '@hiero-ledger/sdk'
import type { TopicMessage } from '@probono/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentSignature,
  ecdsaKey,
  ed25519Key,
  mirrorKeyOf,
  walletSignatureMap,
} from '../test/support/keys.ts'
import type { Feed } from './feed.ts'
import type { MirrorAccount } from './mirror.ts'
import { NonceBook } from './nonces.ts'
import { createPlatformServer } from './server.ts'
import { MAX_UPLOAD_BYTES, UploadStore, uploadRoutes } from './uploads.ts'
import { UpstreamError } from './upstream.ts'

const GRANT = 'grant-0011223344556677'
const LAB = '0.0.1001'
const OTHER = '0.0.1002'
const NOW = Date.parse('2026-12-05T10:01:00.000Z')
const DOMAIN = 'platform.example'
const PUBLIC = 'https://probono-platform-api.zlnck.dev'

const labKey = ed25519Key()
const otherKey = ecdsaKey()

let feedMessages: TopicMessage[]
let accounts: Map<string, MirrorAccount>
let grants: (grantId: string) => Promise<{ labAccountId: string } | null>
let close: (() => Promise<void>) | undefined
let base: string
let nonce = 0

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

let failingWrites = 0

class FailingUploadStore extends UploadStore {
  override write(kind: 'spec' | 'report', grantId: string, bytes: Uint8Array) {
    if (failingWrites > 0) {
      failingWrites -= 1
      return Promise.reject(new Error('disk full'))
    }
    return super.write(kind, grantId, bytes)
  }
}

beforeEach(async () => {
  feedMessages = []
  accounts = new Map([
    [LAB, { key: mirrorKeyOf(labKey.publicKey) }],
    [OTHER, { key: mirrorKeyOf(otherKey.publicKey) }],
  ])
  grants = async (grantId) => (grantId === GRANT ? { labAccountId: LAB } : null)
  const dir = await mkdtemp(join(tmpdir(), 'platform-uploads-'))
  const feed: Feed = { messages: async () => feedMessages }
  const server = createPlatformServer({
    routes: uploadRoutes({
      store: new FailingUploadStore(dir),
      nonces: new NonceBook(join(dir, 'nonces.json')),
      accounts: async (id) => accounts.get(id) ?? null,
      grants: (grantId) => grants(grantId),
      feed,
      allowedDomains: [DOMAIN],
      publicUrl: PUBLIC,
      now: () => NOW,
    }),
    allowedOrigins: [`https://${DOMAIN}`],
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

type AgentUpload = {
  kind?: 'spec' | 'report'
  bytes?: string | Uint8Array
  account?: string
  key?: PrivateKey
  timestamp?: number
  grantId?: string
}

async function agentPut(upload: AgentUpload = {}) {
  const kind = upload.kind ?? 'spec'
  const bytes = upload.bytes ?? '# Spec\n'
  const timestamp = upload.timestamp ?? Math.floor(NOW / 1000)
  const grantId = upload.grantId ?? GRANT
  const key = upload.key ?? labKey
  const signed = { kind, grantId, sha256: sha(bytes), timestamp }
  const response = await fetch(`${base}/${kind}s/${grantId}`, {
    method: 'PUT',
    body: typeof bytes === 'string' ? bytes : Buffer.from(bytes),
    headers: {
      'x-probono-account': upload.account ?? LAB,
      'x-probono-public-key': key.publicKey.toStringRaw(),
      'x-probono-timestamp': String(timestamp),
      'x-probono-signature': agentSignature(key, signed),
    },
  })
  return { status: response.status, body: await response.json() }
}

type WalletUpload = {
  kind?: 'spec' | 'report'
  bytes?: string
  lines?: Record<string, string>
  key?: PrivateKey
  account?: string
  nonce?: string
  mutate?: (message: string) => string
}

async function walletPost(upload: WalletUpload = {}) {
  const kind = upload.kind ?? 'report'
  const bytes = upload.bytes ?? '<h1>Report</h1>'
  const account = upload.account ?? LAB
  const values = {
    Kind: kind,
    Grant: GRANT,
    'SHA-256': sha(bytes),
    Network: 'hedera:testnet',
    Version: '1',
    Nonce: upload.nonce ?? String(++nonce).padStart(32, 'f'),
    'Issued At': new Date(NOW - 60_000).toISOString(),
    'Expiration Time': new Date(NOW + 300_000).toISOString(),
    ...upload.lines,
  }
  const built = [
    `${DOMAIN} wants you to sign a Probono upload with your Hedera account:`,
    account,
    '',
    'Probono upload',
    '',
    ...Object.entries(values).map(([key, value]) => `${key}: ${value}`),
  ].join('\n')
  const message = upload.mutate ? upload.mutate(built) : built
  const response = await fetch(`${base}/${kind}s/${GRANT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `https://${DOMAIN}` },
    body: JSON.stringify({
      accountId: account,
      message,
      signatureMap: walletSignatureMap(upload.key ?? labKey, message),
      contentBase64: Buffer.from(bytes).toString('base64'),
    }),
  })
  return {
    status: response.status,
    body: await response.json(),
    cors: response.headers.get('access-control-allow-origin'),
  }
}

function posted(message: TopicMessage['message'], payer = LAB): void {
  feedMessages.push({
    sequenceNumber: feedMessages.length + 1,
    consensusTimestamp: '1700000000.000000000',
    payer,
    message,
  })
}

describe('uploads from an agent', () => {
  it('stores a specification and serves the exact bytes as plain text', async () => {
    const answer = await agentPut({ bytes: '# Spec\n<script>alert(1)</script>' })
    expect(answer).toEqual({
      status: 201,
      body: {
        url: `${PUBLIC}/specs/${GRANT}.md`,
        sha256: sha('# Spec\n<script>alert(1)</script>'),
        bytes: 32,
      },
    })
    const download = await fetch(`${base}/specs/${GRANT}.md`)
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(download.headers.get('x-content-type-options')).toBe('nosniff')
    expect(download.headers.get('access-control-allow-origin')).toBe('*')
    expect(await download.text()).toBe('# Spec\n<script>alert(1)</script>')
  })

  it('refuses an uploader that is not the grant’s lab', async () => {
    const answer = await agentPut({ account: OTHER, key: otherKey })
    expect(answer.status).toBe(403)
    expect(answer.body.error).toBe('not_grant_lab')
  })

  it('refuses a stale time, a wrong signature and an unknown account', async () => {
    const stale = await agentPut({ timestamp: Math.floor(NOW / 1000) - 61 })
    expect(stale.status).toBe(400)
    expect(stale.body.error).toBe('message_expired')
    const forged = await agentPut({ key: otherKey })
    expect(forged.status).toBe(401)
    expect(forged.body.error).toBe('signature_invalid')
    accounts.delete(LAB)
    expect((await agentPut()).body.error).toBe('account_unknown')
  })

  it('replaces the upload until the request is on the feed, then accepts only the posted hash', async () => {
    expect((await agentPut({ bytes: 'first' })).status).toBe(201)
    expect((await agentPut({ bytes: 'second' })).status).toBe(201)
    expect(await (await fetch(`${base}/specs/${GRANT}.md`)).text()).toBe('second')
    posted({
      v: 1,
      type: 'grant.request',
      grantId: GRANT,
      lab: 'amr-lab.labs.probono.eth',
      title: 't',
      specUri: `${PUBLIC}/specs/${GRANT}.md`,
      specHash: sha('second'),
      plan: [],
      budget: '0',
      fundBy: 1,
      spendBy: 2,
      account: '0.0.9001',
    })
    const refused = await agentPut({ bytes: 'third' })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('already_posted')
    expect((await agentPut({ bytes: 'second' })).status).toBe(201)
    expect(await (await fetch(`${base}/specs/${GRANT}.md`)).text()).toBe('second')
  })

  it('ignores a message on the feed paid by another account', async () => {
    posted(
      { v: 1, type: 'grant.result', grantId: GRANT, resultUri: 'u', resultHash: sha('x') },
      OTHER,
    )
    expect((await agentPut({ kind: 'report', bytes: 'mine' })).status).toBe(201)
  })

  it('refuses a body over 1 MB and an unknown grant, and answers 502 when the signer is down', async () => {
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1)
    expect((await agentPut({ bytes: big })).status).toBe(413)
    const unknown = await agentPut({ grantId: 'grant-ffffffffffffffff' })
    expect(unknown.status).toBe(404)
    expect(unknown.body.error).toBe('unknown_grant')
    grants = async () => {
      throw new UpstreamError('signer_unavailable', 'down')
    }
    expect((await agentPut()).status).toBe(502)
  })

  it('refuses missing headers', async () => {
    const response = await fetch(`${base}/specs/${GRANT}`, { method: 'PUT', body: 'x' })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('payload_invalid')
  })
})

describe('uploads from a wallet', () => {
  it('stores a report and serves it sandboxed', async () => {
    const answer = await walletPost({ bytes: '<h1>Report</h1><script>x()</script>' })
    expect(answer.status).toBe(201)
    expect(answer.cors).toBe(`https://${DOMAIN}`)
    expect(answer.body.url).toBe(`${PUBLIC}/reports/${GRANT}.html`)
    const download = await fetch(`${base}/reports/${GRANT}.html`)
    expect(download.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(download.headers.get('x-content-type-options')).toBe('nosniff')
    expect(download.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    )
    expect(await download.text()).toBe('<h1>Report</h1><script>x()</script>')
  })

  it('refuses after the result is on the feed unless the bytes are the posted ones', async () => {
    posted({ v: 1, type: 'grant.result', grantId: GRANT, resultUri: 'u', resultHash: sha('final') })
    expect((await walletPost({ bytes: 'changed' })).body.error).toBe('already_posted')
    expect((await walletPost({ bytes: 'final' })).status).toBe(201)
  })

  it('refuses a text that disagrees, a reused nonce, a wrong key and another uploader', async () => {
    expect((await walletPost({ lines: { Kind: 'spec' } })).body.error).toBe('message_invalid')
    expect((await walletPost({ lines: { Grant: 'grant-ffff' } })).body.error).toBe(
      'message_invalid',
    )
    expect((await walletPost({ lines: { 'SHA-256': sha('other') } })).body.error).toBe(
      'message_invalid',
    )
    expect((await walletPost({ lines: { Network: 'hedera:mainnet' } })).body.error).toBe(
      'message_invalid',
    )
    expect(
      (await walletPost({ lines: { 'Expiration Time': new Date(NOW - 1).toISOString() } })).body
        .error,
    ).toBe('message_expired')
    expect((await walletPost({ nonce: 'abcdef0123456789abcdef0123456789' })).status).toBe(201)
    expect((await walletPost({ nonce: 'abcdef0123456789abcdef0123456789' })).body.error).toBe(
      'nonce_reused',
    )
    expect((await walletPost({ key: otherKey })).body.error).toBe('signature_invalid')
    expect((await walletPost({ account: OTHER, key: otherKey })).body.error).toBe('not_grant_lab')
  })

  it('refuses a text that does not match the upload template', async () => {
    expect((await walletPost({ mutate: (m) => `${m}\nExtra: line` })).body.error).toBe(
      'message_invalid',
    )
    expect((await walletPost({ mutate: (m) => `${m}\n` })).body.error).toBe('message_invalid')
    expect(
      (await walletPost({ mutate: (m) => m.replace(/\nNetwork: [^\n]*/, '') })).body.error,
    ).toBe('message_invalid')
    expect((await walletPost({ nonce: 'short0001' })).body.error).toBe('message_invalid')
    expect(
      (
        await walletPost({
          lines: { 'Issued At': new Date(NOW - 60_000).toISOString().replace('.000', '') },
        })
      ).body.error,
    ).toBe('message_invalid')
  })

  it('counts a nonce as used only once the upload was saved', async () => {
    failingWrites = 1
    expect((await walletPost({ nonce: '00112233445566778899aabbccddeeff' })).status).toBe(500)
    expect((await walletPost({ nonce: '00112233445566778899aabbccddeeff' })).status).toBe(201)
  })

  it('answers 404 for a missing file', async () => {
    const response = await fetch(`${base}/reports/${GRANT}.html`)
    expect(response.status).toBe(404)
  })
})
