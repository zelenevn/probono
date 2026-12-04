import { readFileSync } from 'node:fs'
import { proto } from '@hiero-ledger/proto'
import { type Key, KeyList, PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { buildGrantKey, describeGrantKey } from './grant-key.ts'
import { checkGrantKey } from './grant-key-check.ts'

const fixtures = JSON.parse(
  readFileSync(new URL('../test/fixtures/mirror-keys.json', import.meta.url), 'utf8'),
)

function mirrorForm(key: Key) {
  const bytes = proto.Key.encode(key._toProtobufKey()).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(bytes).toString('hex') }
}

const policy = PrivateKey.generateED25519().publicKey
const lab = PrivateKey.generateED25519().publicKey
const refund = PrivateKey.generateED25519().publicKey
const outsider = PrivateKey.generateED25519().publicKey
const ecdsaLab = PrivateKey.generateECDSA().publicKey
const policyHex = policy.toStringRaw()

describe('checkGrantKey on keys the Mirror Node reported', () => {
  it('accepts the nested key of the stage 0 account and names its three keys', () => {
    const { key, policy, lab, refund } = fixtures.nested
    expect(checkGrantKey(key, policy)).toEqual({
      ok: true,
      keys: {
        policy: { type: 'ED25519', hex: policy },
        lab: { type: 'ED25519', hex: lab },
        refund: { type: 'ED25519', hex: refund },
      },
    })
  })

  it('accepts the policy key in upper case and with a 0x prefix', () => {
    const { key, policy } = fixtures.nested
    expect(checkGrantKey(key, `0x${policy.toUpperCase()}`).ok).toBe(true)
  })

  it('refuses the nested key when the policy key is another key', () => {
    expect(checkGrantKey(fixtures.nested.key, outsider.toStringRaw())).toMatchObject({
      ok: false,
      reason: 'policy_key_mismatch',
    })
  })

  it('refuses the nested key when the given policy key sits in the lab position', () => {
    expect(checkGrantKey(fixtures.nested.key, fixtures.nested.lab)).toMatchObject({
      ok: false,
      reason: 'policy_key_mismatch',
    })
  })

  it('refuses the flat 2-of-3 key', () => {
    expect(checkGrantKey(fixtures.flat.key, fixtures.nested.policy)).toMatchObject({
      ok: false,
      reason: 'wrong_structure',
    })
  })
})

describe('checkGrantKey on built keys', () => {
  it('accepts the key buildGrantKey makes', () => {
    const result = checkGrantKey(mirrorForm(buildGrantKey({ policy, lab, refund })), policyHex)
    expect(result).toEqual({
      ok: true,
      keys: {
        policy: { type: 'ED25519', hex: policyHex },
        lab: { type: 'ED25519', hex: lab.toStringRaw() },
        refund: { type: 'ED25519', hex: refund.toStringRaw() },
      },
    })
  })

  it('accepts an ECDSA secp256k1 lab key', () => {
    const result = checkGrantKey(
      mirrorForm(buildGrantKey({ policy, lab: ecdsaLab, refund })),
      policyHex,
    )
    expect(result).toMatchObject({
      ok: true,
      keys: { lab: { type: 'ECDSA_SECP256K1', hex: ecdsaLab.toStringRaw() } },
    })
  })

  const wrongStructures: [string, Key][] = [
    ['a single key', policy],
    ['policy and lab, both required', new KeyList([policy, lab])],
    ['inner threshold of 2', new KeyList([policy, new KeyList([lab, refund], 2)])],
    ['inner list without a threshold', new KeyList([policy, new KeyList([lab, refund])])],
    [
      'inner threshold over three keys',
      new KeyList([policy, new KeyList([lab, refund, outsider], 1)]),
    ],
    [
      'outer list with a third entry',
      new KeyList([policy, new KeyList([lab, refund], 1), outsider]),
    ],
    ['outer threshold of 1', new KeyList([policy, new KeyList([lab, refund], 1)], 1)],
    ['policy and inner pair swapped', new KeyList([new KeyList([lab, refund], 1), policy])],
    [
      'inner entry that is itself a list',
      new KeyList([policy, new KeyList([new KeyList([lab]), refund], 1)]),
    ],
  ]

  it.each(wrongStructures)('refuses %s as wrong_structure', (_name, key) => {
    expect(checkGrantKey(mirrorForm(key), policyHex)).toMatchObject({
      ok: false,
      reason: 'wrong_structure',
    })
  })

  it('refuses a key that uses the policy key as the lab key', () => {
    const key = buildGrantKey({ policy, lab: policy, refund })
    expect(checkGrantKey(mirrorForm(key), policyHex)).toMatchObject({
      ok: false,
      reason: 'duplicate_keys',
    })
  })

  it('refuses a key whose lab and refund keys are the same', () => {
    const key = buildGrantKey({ policy, lab: refund, refund })
    expect(checkGrantKey(mirrorForm(key), policyHex)).toMatchObject({
      ok: false,
      reason: 'duplicate_keys',
    })
  })
})

describe('checkGrantKey on malformed input', () => {
  const nestedHex: string = fixtures.nested.key.key
  const malformed: [string, unknown][] = [
    ['null', null],
    ['a string', 'ed25519'],
    ['a simple ED25519 mirror key', { _type: 'ED25519', key: fixtures.nested.policy }],
    ['a key without _type', { key: nestedHex }],
    ['hex of odd length', { _type: 'ProtobufEncoded', key: `${nestedHex}0` }],
    ['non-hex characters', { _type: 'ProtobufEncoded', key: `zz${nestedHex.slice(2)}` }],
    ['truncated bytes', { _type: 'ProtobufEncoded', key: nestedHex.slice(0, -2) }],
    ['trailing bytes', { _type: 'ProtobufEncoded', key: `${nestedHex}00` }],
    ['an empty key', { _type: 'ProtobufEncoded', key: '' }],
    ['a varint that never ends', { _type: 'ProtobufEncoded', key: '08ffffffffffffffffffff' }],
  ]

  it.each(malformed)('refuses %s as malformed_key', (_name, input) => {
    expect(checkGrantKey(input, fixtures.nested.policy)).toMatchObject({
      ok: false,
      reason: 'malformed_key',
    })
  })

  it('refuses a policy key argument that is not 32 or 33 bytes of hex', () => {
    expect(checkGrantKey(fixtures.nested.key, 'abcd')).toMatchObject({
      ok: false,
      reason: 'policy_key_mismatch',
    })
  })
})

describe('describeGrantKey', () => {
  it('names the structure and every key with its role', () => {
    expect(describeGrantKey({ policy, lab, refund })).toEqual({
      summary: 'policy AND (lab OR refund)',
      keyList: {
        requires: 'all',
        keys: [
          { role: 'policy', type: 'ED25519', key: policyHex },
          {
            threshold: 1,
            keys: [
              { role: 'lab', type: 'ED25519', key: lab.toStringRaw() },
              { role: 'refund', type: 'ED25519', key: refund.toStringRaw() },
            ],
          },
        ],
      },
    })
  })
})
