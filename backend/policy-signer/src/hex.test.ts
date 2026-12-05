import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { isDerHex, withoutHexPrefix } from './hex.ts'

describe('withoutHexPrefix', () => {
  it.each([
    ['0xabcd', 'abcd'],
    ['0XABCD', 'ABCD'],
    ['  abcd  ', 'abcd'],
    ['abcd', 'abcd'],
  ])('reads %j as %j', (text, expected) => {
    expect(withoutHexPrefix(text)).toBe(expected)
  })
})

describe('isDerHex', () => {
  const ed25519 = PrivateKey.generateED25519()
  const ecdsa = PrivateKey.generateECDSA()

  it.each([
    ['an ED25519 private key', ed25519.toStringDer()],
    ['an ED25519 public key', ed25519.publicKey.toStringDer()],
    ['an ECDSA private key', ecdsa.toStringDer()],
    ['an ECDSA public key', ecdsa.publicKey.toStringDer()],
    ['upper-case DER', ed25519.toStringDer().toUpperCase()],
    ['a long-form length', `3081${'80'}${'00'.repeat(128)}`],
  ])('accepts %s', (_name, text) => {
    expect(isDerHex(text)).toBe(true)
  })

  it.each([
    ['a raw ED25519 key that starts with 30', `30${'ab'.repeat(31)}`],
    ['a raw ED25519 key whose length byte fits 32 bytes', `301e${'ab'.repeat(30)}`],
    ['a compressed ECDSA key that starts with 30', `30${'ab'.repeat(32)}`],
    ['a sequence whose length does not match', `302f${'00'.repeat(46)}`],
    ['a truncated DER key', ed25519.toStringDer().slice(0, -2)],
    ['an odd number of digits', `${ed25519.toStringDer()}0`],
    ['a long-form length of three bytes', `3083000080${'00'.repeat(128)}`],
    ['not hex', `30zz${'00'.repeat(46)}`],
    ['a string that does not start with 30', 'abcd'],
    ['a lone 30', '30'],
    ['an empty string', ''],
  ])('refuses %s', (_name, text) => {
    expect(isDerHex(text)).toBe(false)
  })
})
