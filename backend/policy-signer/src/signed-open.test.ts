import { KeyList, PrivateKey } from '@hiero-ledger/sdk'
import { canonicalBytes, MirrorNodeError } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { mirrorForm } from '../test/support/fakes.ts'
import type { OpenedGrant } from './open-grant.ts'
import {
  keySignsAlone,
  type LabRecord,
  LabResolverError,
  NonceMemory,
  type SignedOpenDeps,
  signedGrantOpener,
} from './signed-open.ts'

const NOW = 1_800_000_000
const LAB_ACCOUNT = '0.0.600'
const LAB_NAME = 'amr-lab.labs.probono.eth'
const accountKey = PrivateKey.generateED25519()
const ownerKey = PrivateKey.generateED25519()
const ecdsaAccountKey = PrivateKey.generateECDSA()
const grantKey = PrivateKey.generateED25519().publicKey

const opened = {
  grantId: 'grant-0011223344556677',
  accountId: '0.0.9001',
  transactionId: '0.0.700-1796388464-000000001',
  key: { summary: 'policy AND (lab OR refund)' },
} as unknown as OpenedGrant

function simpleMirrorKey(key: PrivateKey) {
  return {
    _type: key.type === 'secp256k1' ? 'ECDSA_SECP256K1' : 'ED25519',
    key: key.publicKey.toStringRaw(),
  }
}

let opens: unknown[]
let records: Record<string, LabRecord>
let mirrorKeys: Record<string, unknown>

beforeEach(() => {
  opens = []
  records = { [LAB_NAME]: { account: LAB_ACCOUNT, status: 'active' } }
  mirrorKeys = {
    [LAB_ACCOUNT]: mirrorForm(KeyList.of(accountKey.publicKey, ownerKey.publicKey).setThreshold(1)),
  }
})

function deps(overrides: Partial<SignedOpenDeps> = {}): SignedOpenDeps {
  return {
    resolveLab: async (name) => records[name] ?? { account: null, status: 'unknown' },
    accountKey: async (accountId) => mirrorKeys[accountId] ?? null,
    now: () => NOW,
    nonces: new NonceMemory(300),
    open: async (body) => {
      opens.push(body)
      return opened
    },
    ...overrides,
  }
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    labGrantKey: grantKey.toStringRaw(),
    labAccountId: LAB_ACCOUNT,
    labName: LAB_NAME,
    requestedAt: NOW,
    nonce: 'nonce-0123456789abcdef',
    ...overrides,
  }
}

function signed(body: unknown, key: PrivateKey = accountKey) {
  return {
    key: key.publicKey.toStringRaw(),
    signature: Buffer.from(key.sign(canonicalBytes(body))).toString('hex'),
  }
}

describe('signedGrantOpener', () => {
  it('opens a grant for a lab that signed with a key of its account', async () => {
    const body = request()
    await expect(signedGrantOpener(deps())(body, signed(body))).resolves.toBe(opened)
    expect(opens).toEqual([{ labGrantKey: grantKey.toStringRaw(), labAccountId: LAB_ACCOUNT }])
  })

  it('accepts an ECDSA account key, in DER, on an account whose key is that key alone', async () => {
    mirrorKeys[LAB_ACCOUNT] = simpleMirrorKey(ecdsaAccountKey)
    const body = request()
    const headers = {
      ...signed(body, ecdsaAccountKey),
      key: ecdsaAccountKey.publicKey.toStringDer(),
    }
    await expect(signedGrantOpener(deps())(body, headers)).resolves.toBe(opened)
  })

  it('accepts a lab with no status record', async () => {
    records[LAB_NAME] = { account: LAB_ACCOUNT, status: 'unknown' }
    const body = request()
    await expect(signedGrantOpener(deps())(body, signed(body))).resolves.toBe(opened)
  })

  it.each([
    ['a body that is not an object', 'hello'],
    ['a missing nonce', { ...request(), nonce: undefined }],
    ['a short nonce', request({ nonce: 'abc' })],
    ['a time that is not a whole number', request({ requestedAt: NOW + 0.5 })],
    ['an unknown field', request({ budget: '1' })],
    ['a lab account that is not an account ID', request({ labAccountId: '600' })],
    ['a lab name that is not a string', request({ labName: 7 })],
  ])('refuses %s as invalid_request', async (_name, body) => {
    const headers = { key: accountKey.publicKey.toStringRaw(), signature: 'aa'.repeat(64) }
    await expect(signedGrantOpener(deps())(body, headers)).rejects.toMatchObject({
      reason: 'invalid_request',
    })
    expect(opens).toEqual([])
  })

  it('refuses when the signer does not read names from ENS', async () => {
    const body = request()
    await expect(
      signedGrantOpener(deps({ resolveLab: null }))(body, signed(body)),
    ).rejects.toMatchObject({ reason: 'names_not_from_ens' })
  })

  it.each([
    ['a provider name', 'amr-lab.providers.probono.eth'],
    ['a donor name', 'amr-lab.donors.probono.eth'],
    ['the namespace itself', 'labs.probono.eth'],
    ['a name outside Probono', 'amr-lab.eth'],
  ])('refuses %s as lab_name_invalid', async (_name, labName) => {
    const body = request({ labName })
    await expect(signedGrantOpener(deps())(body, signed(body))).rejects.toMatchObject({
      reason: 'lab_name_invalid',
    })
  })

  it.each([
    ['resolves to another account', { account: '0.0.601', status: 'active' as const }],
    ['resolves to no account', { account: null, status: 'active' as const }],
  ])('refuses a name that %s', async (_name, record) => {
    records[LAB_NAME] = record
    const body = request()
    await expect(signedGrantOpener(deps())(body, signed(body))).rejects.toMatchObject({
      reason: 'lab_name_mismatch',
    })
  })

  it('refuses a delisted lab', async () => {
    records[LAB_NAME] = { account: LAB_ACCOUNT, status: 'delisted' }
    const body = request()
    await expect(signedGrantOpener(deps())(body, signed(body))).rejects.toMatchObject({
      reason: 'lab_delisted',
    })
  })

  it('passes an ENS failure through as LabResolverError, never as a refusal', async () => {
    const body = request()
    const failing = deps({
      resolveLab: async () => {
        throw new LabResolverError('RPC down')
      },
    })
    await expect(signedGrantOpener(failing)(body, signed(body))).rejects.toBeInstanceOf(
      LabResolverError,
    )
  })

  it('passes a Mirror Node failure through', async () => {
    const body = request()
    const failing = deps({
      accountKey: async () => {
        throw new MirrorNodeError('HTTP 503')
      },
    })
    await expect(signedGrantOpener(failing)(body, signed(body))).rejects.toBeInstanceOf(
      MirrorNodeError,
    )
  })

  it('refuses a key that is not on the lab account', async () => {
    const stranger = PrivateKey.generateED25519()
    const body = request()
    await expect(signedGrantOpener(deps())(body, signed(body, stranger))).rejects.toMatchObject({
      reason: 'lab_key_not_on_account',
    })
  })

  it('refuses a key that is on the account but may not sign alone', async () => {
    mirrorKeys[LAB_ACCOUNT] = mirrorForm(KeyList.of(accountKey.publicKey, ownerKey.publicKey))
    const body = request()
    await expect(signedGrantOpener(deps())(body, signed(body))).rejects.toMatchObject({
      reason: 'lab_key_not_on_account',
    })
  })

  it.each([
    [
      'a signature over another body',
      (body: Record<string, unknown>) => ({
        ...signed({ ...body, nonce: 'nonce-other-0123456789' }),
      }),
    ],
    [
      'a signature that is not hex',
      (body: Record<string, unknown>) => ({
        ...signed(body),
        signature: 'zz'.repeat(64),
      }),
    ],
  ])('refuses %s as signature_invalid', async (_name, sign) => {
    const body = request()
    await expect(signedGrantOpener(deps())(body, sign(body))).rejects.toMatchObject({
      reason: 'signature_invalid',
    })
    expect(opens).toEqual([])
  })

  it.each([
    ['no key header', { signature: 'aa'.repeat(64) }],
    ['a key header that is not a key', { key: 'xyz', signature: 'aa'.repeat(64) }],
  ])('refuses %s as unauthorized', async (_name, headers) => {
    const body = request()
    await expect(
      signedGrantOpener(deps())(body, { key: undefined, ...headers }),
    ).rejects.toMatchObject({ reason: 'unauthorized' })
  })

  it.each([
    ['61 seconds old', NOW - 61],
    ['61 seconds ahead', NOW + 61],
  ])('refuses a request %s as stale_request', async (_name, requestedAt) => {
    const body = request({ requestedAt })
    await expect(signedGrantOpener(deps())(body, signed(body))).rejects.toMatchObject({
      reason: 'stale_request',
    })
  })

  it('refuses a nonce seen in the last five minutes, and accepts it again after', async () => {
    let now = NOW
    const open = signedGrantOpener(deps({ now: () => now }))
    const first = request()
    await open(first, signed(first))
    const again = request({ requestedAt: NOW + 30 })
    now = NOW + 30
    await expect(open(again, signed(again))).rejects.toMatchObject({ reason: 'nonce_reused' })
    now = NOW + 301
    const later = request({ requestedAt: now })
    await expect(open(later, signed(later))).resolves.toBe(opened)
    expect(opens).toHaveLength(2)
  })

  it('waits for a nonce store that answers later, and refuses a nonce it has seen', async () => {
    const asked: Array<[string, number]> = []
    const store = {
      firstUse: async (nonce: string, now: number) => {
        asked.push([nonce, now])
        return false
      },
    }
    const body = request()
    await expect(
      signedGrantOpener(deps({ nonces: store }))(body, signed(body)),
    ).rejects.toMatchObject({ reason: 'nonce_reused' })
    expect(asked).toEqual([['nonce-0123456789abcdef', NOW]])
    expect(opens).toEqual([])
  })

  it('opens nothing when the nonce store fails', async () => {
    const store = {
      firstUse: async () => {
        throw new Error('database down')
      },
    }
    const body = request()
    await expect(signedGrantOpener(deps({ nonces: store }))(body, signed(body))).rejects.toThrow(
      /database down/,
    )
    expect(opens).toEqual([])
  })
})

describe('keySignsAlone', () => {
  const key = accountKey.publicKey
  const other = ownerKey.publicKey

  it.each([
    ['the key itself', simpleMirrorKey(accountKey), true],
    ['another simple key', simpleMirrorKey(ownerKey), false],
    ['one of two with threshold 1', mirrorForm(KeyList.of(key, other).setThreshold(1)), true],
    ['one of two with threshold 2', mirrorForm(KeyList.of(key, other).setThreshold(2)), false],
    ['one of two in a plain key list', mirrorForm(KeyList.of(key, other)), false],
    ['the only key of a key list', mirrorForm(KeyList.of(key)), true],
    [
      'a 1-of-2 nested in a 1-of-2',
      mirrorForm(KeyList.of(other, KeyList.of(key, other).setThreshold(1)).setThreshold(1)),
      true,
    ],
    ['a missing key', null, false],
    ['a malformed protobuf', { _type: 'ProtobufEncoded', key: 'zz' }, false],
  ])('%s: %s', (_name, mirrorKey, expected) => {
    expect(keySignsAlone(mirrorKey, key)).toBe(expected)
  })
})
