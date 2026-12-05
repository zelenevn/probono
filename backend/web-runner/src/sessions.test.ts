import { describe, expect, it } from 'vitest'
import { memoryNonces } from '../test/support/memory-stores.ts'
import {
  ecdsaWallet,
  ed25519Wallet,
  mirrorKeyOf,
  signInMessage,
  thresholdMirrorKey,
  type WalletKey,
  walletSign,
} from '../test/support/wallet.ts'
import { HttpError } from './errors.ts'
import { createSessions, SESSION_SECONDS, type SessionDeps } from './sessions.ts'

const account = '0.0.5005'
const start = Date.parse('2026-12-05T18:01:00.000Z')

function desk(wallet: WalletKey, overrides: Partial<SessionDeps> = {}) {
  let now = start
  const sessions = createSessions({
    allowedDomains: ['probono.example'],
    readAccountKey: async (accountId) => (accountId === account ? mirrorKeyOf(wallet) : null),
    nonces: memoryNonces(),
    now: () => now,
    ...overrides,
  })
  return { sessions, advance: (ms: number) => (now += ms) }
}

function signed(wallet: WalletKey, fields: Partial<Parameters<typeof signInMessage>[0]> = {}) {
  const message = signInMessage({ accountId: account, ...fields })
  return { accountId: account, message, signatureMap: walletSign(wallet, message) }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`
    throw error
  }
  return 'accepted'
}

describe('sessions', () => {
  it('signs in an ED25519 and an ECDSA wallet for two hours', async () => {
    for (const wallet of [ed25519Wallet(), ecdsaWallet()]) {
      const { sessions, advance } = desk(wallet)
      const session = await sessions.signIn(signed(wallet))
      expect(session.accountId).toBe(account)
      expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(session.expiresAt).toBe(new Date(start + SESSION_SECONDS * 1000).toISOString())
      expect(sessions.accountOf(session.token)).toBe(account)
      advance(SESSION_SECONDS * 1000)
      expect(sessions.accountOf(session.token)).toBeNull()
    }
    expect(SESSION_SECONDS).toBe(7200)
  })

  it('signs in one key of a threshold-of-one account key', async () => {
    const wallet = ed25519Wallet()
    const { sessions } = desk(wallet, {
      readAccountKey: async () => thresholdMirrorKey(1, [ecdsaWallet(), wallet]),
    })
    expect((await sessions.signIn(signed(wallet))).accountId).toBe(account)
  })

  it('knows no token it did not issue', () => {
    const { sessions } = desk(ed25519Wallet())
    expect(sessions.accountOf('nope')).toBeNull()
    expect(sessions.accountOf(undefined)).toBeNull()
  })

  it('refuses a malformed body', async () => {
    const { sessions } = desk(ed25519Wallet())
    expect(await refusal(sessions.signIn(null))).toBe('400 payload_invalid')
    expect(
      await refusal(sessions.signIn({ accountId: 'x', message: 'm', signatureMap: 's' })),
    ).toBe('400 payload_invalid')
    const wallet = ed25519Wallet()
    expect(await refusal(sessions.signIn({ ...signed(wallet), extra: 1 }))).toBe(
      '400 payload_invalid',
    )
  })

  it('refuses a text for another domain, an expired text and a reused nonce', async () => {
    const wallet = ed25519Wallet()
    const { sessions, advance } = desk(wallet)
    expect(await refusal(sessions.signIn(signed(wallet, { domain: 'evil.example' })))).toBe(
      '400 message_invalid',
    )
    await sessions.signIn(signed(wallet))
    expect(await refusal(sessions.signIn(signed(wallet)))).toBe('409 nonce_reused')
    advance(10 * 60_000)
    expect(
      await refusal(sessions.signIn(signed(wallet, { nonce: 'ffeeddccbbaa99887766554433221100' }))),
    ).toBe('400 message_expired')
  })

  it('refuses an unknown account and a signature by another key', async () => {
    const wallet = ed25519Wallet()
    const { sessions } = desk(wallet, { readAccountKey: async () => null })
    expect(await refusal(sessions.signIn(signed(wallet)))).toBe('400 account_unknown')
    const other = desk(wallet)
    expect(await refusal(other.sessions.signIn(signed(ed25519Wallet())))).toBe(
      '401 signature_invalid',
    )
  })

  it('lets a nonce refused for its signature be used again', async () => {
    const wallet = ed25519Wallet()
    const { sessions } = desk(wallet)
    await refusal(sessions.signIn(signed(ecdsaWallet())))
    expect((await sessions.signIn(signed(wallet))).accountId).toBe(account)
  })

  it('passes a failed Mirror Node read through as a 502', async () => {
    const wallet = ed25519Wallet()
    const { sessions } = desk(wallet, {
      readAccountKey: async () => {
        throw new HttpError(502, 'mirror_unavailable', 'down')
      },
    })
    expect(await refusal(sessions.signIn(signed(wallet)))).toBe('502 mirror_unavailable')
  })

  it('remembers a used nonce across a restart, in the nonce book it shares', async () => {
    const wallet = ed25519Wallet()
    const nonces = memoryNonces()
    const before = desk(wallet, { nonces })
    const text = signed(wallet)
    await before.sessions.signIn(text)
    const after = desk(wallet, { nonces })
    expect(await refusal(after.sessions.signIn(text))).toBe('409 nonce_reused')
  })

  it('accepts a nonce once when two sign-ins with it race', async () => {
    const wallet = ed25519Wallet()
    const nonces = memoryNonces()
    const text = signed(wallet)
    const outcomes = await Promise.all(
      [desk(wallet, { nonces }), desk(wallet, { nonces })].map(({ sessions }) =>
        refusal(sessions.signIn(text)),
      ),
    )
    expect(outcomes.sort()).toEqual(['409 nonce_reused', 'accepted'])
  })
})
