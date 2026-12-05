import { PrivateKey } from '@hiero-ledger/sdk'
import { canonicalBytes } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { failure, json } from '../test/support/world.ts'
import { ToolsError } from './errors.ts'
import { type LabSigner, SignerAnswerError, signerClient } from './signer-client.ts'

const URL_BASE = 'http://signer.test'
const TOKEN = 'a'.repeat(40)

type Seen = { url: string; init: RequestInit | undefined }

function client(reply: (seen: Seen) => Response | Promise<Response>, seen: Seen[] = []) {
  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const entry = { url: String(input), init }
    seen.push(entry)
    return reply(entry)
  }) as typeof fetch
  return signerClient({ url: URL_BASE, token: TOKEN, fetch: fakeFetch })
}

const decisionBody = {
  requestId: 'req-0001',
  grantId: 'grant-0011223344556677',
  provider: 'node-1.probono.eth',
  model: 'm',
  amount: '10000',
  asset: '0.0.429274',
  payTo: '0.0.11718303',
  feePayer: '0.0.7162784',
  requestedAt: 1_796_375_473,
}

describe('signerClient', () => {
  it('opens a grant with the bearer token and the lab key', async () => {
    const seen: Seen[] = []
    const opened = await client(
      () =>
        json(
          {
            grantId: 'grant-0011223344556677',
            accountId: '0.0.5005',
            transactionId: '0.0.2-1796375000-000000001',
            key: {},
          },
          201,
        ),
      seen,
    ).openGrant('ab'.repeat(32), '0.0.4004')
    expect(opened).toEqual({
      grantId: 'grant-0011223344556677',
      accountId: '0.0.5005',
      transactionId: '0.0.2-1796375000-000000001',
    })
    expect(seen[0]?.url).toBe(`${URL_BASE}/grants`)
    const headers = new Headers(seen[0]?.init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('content-type')).toBe('application/json')
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      labGrantKey: 'ab'.repeat(32),
      labAccountId: '0.0.4004',
    })
  })

  it('refuses to open a grant with neither a token nor the lab signer', async () => {
    const tokenless = signerClient({ url: URL_BASE, fetch: (async () => json({})) as typeof fetch })
    expect((await failure(tokenless.openGrant('ab'.repeat(32), '0.0.4004'))).reason).toBe(
      'config_invalid',
    )
  })

  const accountKey = PrivateKey.generateED25519()
  const labSigner: LabSigner = {
    labName: 'amr-lab.labs.probono.eth',
    publicKey: accountKey.publicKey.toStringRaw(),
    sign: (bytes) => accountKey.sign(bytes),
  }
  const openedAnswer = () =>
    json(
      {
        grantId: 'grant-0011223344556677',
        accountId: '0.0.5005',
        transactionId: '0.0.2-1796375000-000000001',
      },
      201,
    )

  it('opens a grant signed with the lab account key when no token is set', async () => {
    const seen: Seen[] = []
    const tokenless = signerClient({
      url: URL_BASE,
      now: () => 1_800_000_000_000,
      nonce: () => 'nonce-0123456789abcdef',
      fetch: (async (input: string | URL, init?: RequestInit) => {
        seen.push({ url: String(input), init })
        return openedAnswer()
      }) as typeof fetch,
    })
    const opened = await tokenless.openGrant('ab'.repeat(32), '0.0.4004', labSigner)
    expect(opened.grantId).toBe('grant-0011223344556677')
    const headers = new Headers(seen[0]?.init?.headers)
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('x-probono-lab-key')).toBe(accountKey.publicKey.toStringRaw())
    const body = JSON.parse(String(seen[0]?.init?.body))
    expect(body).toEqual({
      labGrantKey: 'ab'.repeat(32),
      labAccountId: '0.0.4004',
      labName: 'amr-lab.labs.probono.eth',
      requestedAt: 1_800_000_000,
      nonce: 'nonce-0123456789abcdef',
    })
    const signature = Buffer.from(headers.get('x-probono-lab-signature') ?? '', 'hex')
    expect(signature).toHaveLength(64)
    expect(accountKey.publicKey.verify(canonicalBytes(body), signature)).toBe(true)
  })

  it('makes a fresh nonce for every signed request by default', async () => {
    const bodies: Record<string, unknown>[] = []
    const tokenless = signerClient({
      url: URL_BASE,
      fetch: (async (_input: string | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return openedAnswer()
      }) as typeof fetch,
    })
    await tokenless.openGrant('ab'.repeat(32), '0.0.4004', labSigner)
    await tokenless.openGrant('ab'.repeat(32), '0.0.4004', labSigner)
    expect(bodies[0]?.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(bodies[0]?.nonce).not.toBe(bodies[1]?.nonce)
  })

  it('keeps to the token path when a token is set, sending no lab name', async () => {
    const seen: Seen[] = []
    await client(openedAnswer, seen).openGrant('ab'.repeat(32), '0.0.4004', labSigner)
    const headers = new Headers(seen[0]?.init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    expect(headers.get('x-probono-lab-signature')).toBeNull()
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({
      labGrantKey: 'ab'.repeat(32),
      labAccountId: '0.0.4004',
    })
  })

  it('turns an error answer into signer_error with its code, never quoting the token', async () => {
    const error = await failure(
      client(() => json({ error: 'unauthorized', detail: 'bad token' }, 401)).openGrant(
        'ab'.repeat(32),
        '0.0.4004',
      ),
    )
    expect(error.reason).toBe('signer_error')
    expect(error.detail).toContain('401 unauthorized')
    expect(String(error)).not.toContain(TOKEN)
  })

  it.each([
    ['lab_delisted', 403],
    ['lab_name_mismatch', 403],
    ['lab_name_invalid', 400],
    ['lab_key_not_on_account', 403],
    ['names_not_from_ens', 403],
    ['ens_unavailable', 502],
    ['too_many_open_grants', 409],
    ['too_many_open_grants_for_lab', 409],
    ['too_many_grants_for_lab_today', 429],
  ] as const)('passes the signer’s %s through as its own reason', async (code, status) => {
    const error = await failure(
      client(() => json({ error: code, detail: 'refused' }, status)).openGrant(
        'ab'.repeat(32),
        '0.0.4004',
      ),
    )
    expect(error).toBeInstanceOf(SignerAnswerError)
    expect(error.reason).toBe(code)
    expect((error as SignerAnswerError).status).toBe(status)
    expect(error.detail).toContain(`${status} ${code}`)
  })

  it('keeps any other error code as signer_error', async () => {
    const error = await failure(
      client(() => json({ error: 'nonce_reused', detail: 'again' }, 409)).openGrant(
        'ab'.repeat(32),
        '0.0.4004',
      ),
    )
    expect(error.reason).toBe('signer_error')
  })

  it('reports a signer it cannot reach as signer_unreachable', async () => {
    const error = await failure(
      client(() => {
        throw new TypeError('fetch failed')
      }).grant('grant-0011223344556677'),
    )
    expect(error.reason).toBe('signer_unreachable')
  })

  it('reports an answer that is not JSON as signer_error', async () => {
    const error = await failure(client(() => new Response('<html>')).policyKey())
    expect(error.reason).toBe('signer_error')
  })

  it('keeps the status of an error answer that is not JSON, so a gateway 503 can be retried', async () => {
    const error = await failure(
      client(() => new Response('<html>Service Unavailable</html>', { status: 503 })).policyKey(),
    )
    expect(error).toBeInstanceOf(SignerAnswerError)
    expect((error as SignerAnswerError).status).toBe(503)
    expect(error.cause).toBeDefined()
  })

  const view = {
    grantId: 'grant-0011223344556677',
    account: '0.0.5005',
    state: 'open',
    spendingAllowed: false,
    terms: { budget: '20000', fundBy: 1_796_400_000, spendBy: 1_797_000_000, plan: [] },
    accepted: '5000',
    spent: '0',
    balance: '5000',
  }

  it('reads and validates the grant view', async () => {
    const seen: Seen[] = []
    const read = await client(() => json(view), seen).grant('grant-0011223344556677')
    expect(seen[0]?.url).toBe(`${URL_BASE}/grants/grant-0011223344556677`)
    expect(read).toEqual({
      grantId: 'grant-0011223344556677',
      account: '0.0.5005',
      state: 'open',
      accepted: 5_000n,
      spent: 0n,
      terms: { budget: 20_000n, fundBy: 1_796_400_000, spendBy: 1_797_000_000 },
    })
  })

  it('reads a grant without terms', async () => {
    const read = await client(() =>
      json({ ...view, state: 'awaiting_request', terms: null }),
    ).grant('grant-0011223344556677')
    expect(read.terms).toBeNull()
  })

  it.each([
    ['an unknown state', { state: 'funded' }],
    ['another grant', { grantId: 'grant-ffffffffffffffff' }],
    ['an account that is not an account', { account: 'x' }],
    ['an accepted amount that is a number', { accepted: 5000 }],
    ['a budget that is not an amount', { terms: { ...view.terms, budget: '-1' } }],
    ['a deadline that is not whole seconds', { terms: { ...view.terms, fundBy: 1.5 } }],
  ])('refuses a view with %s as signer_error', async (_name, change) => {
    const error = await failure(
      client(() => json({ ...view, ...change })).grant('grant-0011223344556677'),
    )
    expect(error.reason).toBe('signer_error')
  })

  it('reads the policy key', async () => {
    expect(await client(() => json({ type: 'ED25519', key: 'cd'.repeat(32) })).policyKey()).toEqual(
      { type: 'ED25519', key: 'cd'.repeat(32) },
    )
  })

  it('sends a payment request with the signature header and reads an approval', async () => {
    const seen: Seen[] = []
    const decision = await client(
      () =>
        json({
          approved: true,
          transactionId: '0.0.7162784-1796375473-285836711',
          transaction: 'AAEC',
          lapsesAt: 1_796_375_609,
        }),
      seen,
    ).requestPayment(decisionBody, 'ef'.repeat(64))
    expect(decision).toEqual({
      approved: true,
      transactionId: '0.0.7162784-1796375473-285836711',
      transaction: 'AAEC',
      lapsesAt: 1_796_375_609,
    })
    expect(seen[0]?.url).toBe(`${URL_BASE}/payments`)
    expect(new Headers(seen[0]?.init?.headers).get('x-probono-signature')).toBe('ef'.repeat(64))
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual(decisionBody)
  })

  it('reads a refusal', async () => {
    const decision = await client(() =>
      json({ approved: false, reason: 'over_budget' }),
    ).requestPayment(decisionBody, 'ef'.repeat(64))
    expect(decision).toEqual({ approved: false, reason: 'over_budget' })
  })

  it('treats a malformed decision as signer_error', async () => {
    const error = await failure(
      client(() => json({ approved: true })).requestPayment(decisionBody, 'ef'.repeat(64)),
    )
    expect(error.reason).toBe('signer_error')
  })

  it('refuses a signer URL that is not http or https', () => {
    expect(() => signerClient({ url: 'file:///etc/passwd' })).toThrow(ToolsError)
  })
})
