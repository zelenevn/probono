import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertIntent, describeIntent } from '../../shared/wallet/intents'
import { normalizeCode, type Pairing } from './api'
import {
  accountIntent,
  appliesHere,
  fingerprintOf,
  MIN_TIME_LEFT_MS,
  parseHbar,
  stepOf,
} from './model'

const ZERO_KEY = '00'.repeat(32)
const WALLET_KEY = { type: 'ED25519' as const, hex: '5f'.repeat(32) }

const pairing = (over: Partial<Pairing> = {}): Pairing => ({
  code: '7F3K-Q2XM',
  role: 'lab',
  agentPublicKey: ZERO_KEY,
  fingerprint: '6668-7aad-f862-bd77',
  status: 'waiting',
  accountId: null,
  ownerAccount: null,
  applicationId: null,
  ensName: null,
  createdAt: '2026-12-06T10:00:00.000Z',
  expiresAt: '2026-12-06T10:15:00.000Z',
  ...over,
})

describe('fingerprintOf', () => {
  it('matches the platform API on the all-zero key', async () => {
    expect(await fingerprintOf(ZERO_KEY)).toBe('6668-7aad-f862-bd77')
  })

  it('is the first 16 hex of SHA-256 over the raw key bytes, in groups of four', async () => {
    // RFC 8032 test vector 1's public key, hashed the way backend/platform-api fingerprintOf does.
    const key = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
    const hex = createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex')
    const expected = `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
    expect(await fingerprintOf(key)).toBe(expected)
    expect(expected).toBe('21fe-31df-a154-a261')
  })
})

describe('normalizeCode', () => {
  it('takes either case, with or without the hyphen, like the service', () => {
    expect(normalizeCode('7f3k-q2xm')).toBe('7F3K-Q2XM')
    expect(normalizeCode(' 7F3KQ2XM ')).toBe('7F3K-Q2XM')
  })
  it('refuses codes outside the alphabet or of another shape', () => {
    expect(normalizeCode('7F3K--Q2XM')).toBeNull()
    expect(normalizeCode('IO01-Q2XM')).toBeNull()
    expect(normalizeCode('7F3K')).toBeNull()
  })
})

describe('parseHbar', () => {
  it('takes 1 to 20 HBAR with up to eight decimals', () => {
    expect(parseHbar('3')).toEqual({ ok: true, hbar: 3 })
    expect(parseHbar('2.5')).toEqual({ ok: true, hbar: 2.5 })
    expect(parseHbar('20')).toEqual({ ok: true, hbar: 20 })
  })
  it('refuses amounts out of range or not numbers', () => {
    expect(parseHbar('0.5').ok).toBe(false)
    expect(parseHbar('21').ok).toBe(false)
    expect(parseHbar('three').ok).toBe(false)
    expect(parseHbar('-3').ok).toBe(false)
  })
})

describe('accountIntent', () => {
  it('is a 1-of-2 key over the agent and the wallet, the balance, one token slot and the memo', () => {
    const intent = accountIntent(pairing({ role: 'donor' }), WALLET_KEY, 12.5)
    expect(intent).toEqual({
      kind: 'accountCreate',
      keys: [
        { type: 'ED25519', hex: ZERO_KEY, label: 'Agent' },
        { ...WALLET_KEY, label: 'Your wallet' },
      ],
      threshold: 1,
      initialTinybars: '1250000000',
      maxAutoAssociations: 1,
      accountMemo: 'probono:agent:donor',
      label: 'Agent account for a donor',
    })
    expect(() => assertIntent(intent)).not.toThrow()
    expect(describeIntent(intent).rows).toContainEqual(['Starting balance', '12.5 HBAR'])
  })

  it('takes an ECDSA wallet key', () => {
    const ecdsa = { type: 'ECDSA_SECP256K1' as const, hex: `02${'ab'.repeat(32)}` }
    expect(() => assertIntent(accountIntent(pairing(), ecdsa, 3))).not.toThrow()
  })

  it('refuses a malformed key', () => {
    const bad = { type: 'ED25519' as const, hex: 'abcd' }
    expect(() => assertIntent(accountIntent(pairing(), bad, 3))).toThrow(/not a valid ED25519/)
  })
})

describe('stepOf', () => {
  const now = Date.parse('2026-12-06T10:05:00.000Z')

  it('creates the account while waiting, unless the code is about to expire', () => {
    expect(stepOf(pairing(), false, now)).toEqual({ kind: 'create', tooLate: false })
    const late = Date.parse('2026-12-06T10:15:00.000Z') - MIN_TIME_LEFT_MS + 1000
    expect(stepOf(pairing(), false, late)).toEqual({ kind: 'create', tooLate: true })
  })

  it('continues with the attach step after this browser sent the creation', () => {
    expect(stepOf(pairing(), true, now)).toEqual({ kind: 'attach' })
  })

  it('applies for a name for labs and providers only', () => {
    const created = {
      status: 'account_created' as const,
      accountId: '0.0.9',
      ownerAccount: '0.0.8',
    }
    expect(stepOf(pairing(created), false, now)).toEqual({ kind: 'apply', accountId: '0.0.9' })
    expect(stepOf(pairing({ ...created, role: 'provider' }), false, now).kind).toBe('apply')
    expect(stepOf(pairing({ ...created, role: 'donor' }), false, now).kind).toBe('done')
    expect(stepOf(pairing({ ...created, role: 'buyer' }), false, now).kind).toBe('done')
    expect(appliesHere('donor')).toBe(false)
  })

  it('is done once applied or named, and expired when the service says so', () => {
    const applied = pairing({ status: 'applied', accountId: '0.0.9', applicationId: 'app-1' })
    expect(stepOf(applied, false, now)).toEqual({
      kind: 'done',
      accountId: '0.0.9',
      applicationId: 'app-1',
    })
    expect(stepOf(pairing({ status: 'expired' }), true, now)).toEqual({ kind: 'expired' })
  })
})
