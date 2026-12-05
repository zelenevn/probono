import { proto } from '@hiero-ledger/proto'
import { describe, expect, it } from 'vitest'
import {
  agentSignature,
  ecdsaKey,
  ed25519Key,
  mirrorKeyOf,
  mirrorListKey,
  walletSignatureMap,
} from '../test/support/keys.ts'
import {
  agentSigned,
  allKeys,
  parsePublicKey,
  prefixMessage,
  soloKeys,
  walletSigned,
} from './signatures.ts'

const text = 'probono.example wants you to sign a Probono application with your Hedera account:'

describe('the HIP-820 prefix', () => {
  it('prefixes the text with its length as the wallet does', () => {
    expect(prefixMessage('abc')).toBe('\x19Hedera Signed Message:\n3abc')
  })
})

describe('soloKeys', () => {
  it('reads a single ED25519 or ECDSA key', () => {
    const ed = ed25519Key().publicKey
    const ec = ecdsaKey().publicKey
    expect(soloKeys(mirrorKeyOf(ed)).map((key) => key.toStringRaw())).toEqual([ed.toStringRaw()])
    expect(soloKeys(mirrorKeyOf(ec)).map((key) => key.toStringRaw())).toEqual([ec.toStringRaw()])
  })

  it('reads every key of a one-of threshold list and of a list of one', () => {
    const a = ed25519Key().publicKey
    const b = ecdsaKey().publicKey
    expect(soloKeys(mirrorListKey([a, b], 1))).toHaveLength(2)
    expect(soloKeys(mirrorListKey([a], null))).toHaveLength(1)
  })

  it('reads no key that cannot sign alone', () => {
    const a = ed25519Key().publicKey
    const b = ed25519Key().publicKey
    expect(soloKeys(mirrorListKey([a, b], 2))).toEqual([])
    expect(soloKeys(mirrorListKey([a, b], null))).toEqual([])
    expect(soloKeys({ _type: 'ED25519', key: 'zz' })).toEqual([])
    expect(soloKeys(null)).toEqual([])
    expect(allKeys(mirrorListKey([a, b], 2))).toHaveLength(2)
  })
})

describe('walletSigned', () => {
  it('accepts an ED25519 wallet signature over the prefixed text', () => {
    const key = ed25519Key()
    const map = walletSignatureMap(key, text)
    expect(walletSigned(text, map, [key.publicKey])).toBe(true)
  })

  it('accepts an ECDSA wallet signature over the prefixed text', () => {
    const key = ecdsaKey()
    const map = walletSignatureMap(key, text)
    expect(walletSigned(text, map, [key.publicKey])).toBe(true)
  })

  it('refuses another text, another key or a malformed map', () => {
    const key = ed25519Key()
    const map = walletSignatureMap(key, text)
    expect(walletSigned(`${text}!`, map, [key.publicKey])).toBe(false)
    expect(walletSigned(text, map, [ed25519Key().publicKey])).toBe(false)
    expect(walletSigned(text, 'not base64 !!', [key.publicKey])).toBe(false)
    expect(walletSigned(text, '', [key.publicKey])).toBe(false)
  })

  it('refuses a signature over the bare text', () => {
    const key = ed25519Key()
    const bare = Buffer.from(key.sign(Buffer.from(text)))
    const map = Buffer.from(
      proto.SignatureMap.encode({
        sigPair: [{ pubKeyPrefix: key.publicKey.toBytesRaw(), ed25519: bare }],
      }).finish(),
    ).toString('base64')
    expect(walletSigned(text, map, [key.publicKey])).toBe(false)
  })
})

describe('agentSigned', () => {
  const value = { grantId: 'grant-1', timestamp: 5 }

  it('accepts a signature over the canonical JSON by a key of the account', () => {
    for (const key of [ed25519Key(), ecdsaKey()]) {
      const signature = agentSignature(key, value)
      expect(agentSigned(value, key.publicKey.toStringRaw(), signature, [key.publicKey])).toBe(true)
      expect(agentSigned(value, key.publicKey.toStringDer(), signature, [key.publicKey])).toBe(true)
    }
  })

  it('refuses a key that is not the account’s, a wrong signature or a malformed key', () => {
    const key = ed25519Key()
    const other = ed25519Key()
    const signature = agentSignature(key, value)
    expect(agentSigned(value, key.publicKey.toStringRaw(), signature, [other.publicKey])).toBe(
      false,
    )
    expect(
      agentSigned({ ...value, timestamp: 6 }, key.publicKey.toStringRaw(), signature, [
        key.publicKey,
      ]),
    ).toBe(false)
    expect(agentSigned(value, 'nope', signature, [key.publicKey])).toBe(false)
    expect(agentSigned(value, key.publicKey.toStringRaw(), 'zz', [key.publicKey])).toBe(false)
  })

  it('parses raw and DER public keys', () => {
    const ec = ecdsaKey().publicKey
    expect(parsePublicKey(ec.toStringRaw())?.toStringRaw()).toBe(ec.toStringRaw())
    expect(parsePublicKey(`0x${ec.toStringDer()}`)?.toStringRaw()).toBe(ec.toStringRaw())
    expect(parsePublicKey('abc')).toBeNull()
  })
})
