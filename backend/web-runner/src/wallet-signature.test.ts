import { describe, expect, it } from 'vitest'
import {
  ecdsaWallet,
  ed25519Wallet,
  listMirrorKey,
  mirrorKeyOf,
  signatureMapOf,
  thresholdMirrorKey,
  walletSign,
} from '../test/support/wallet.ts'
import { soloSigningKeys, verifyWalletSignature, walletPrefixed } from './wallet-signature.ts'

const message = 'probono.example wants you to sign in\nNonce: 1'

describe('walletPrefixed', () => {
  it('prefixes the text as hedera-wallet-connect does', () => {
    expect(Buffer.from(walletPrefixed('abc')).toString()).toBe('\x19Hedera Signed Message:\n3abc')
  })
})

describe('soloSigningKeys', () => {
  it('reads a simple ED25519 or ECDSA key', () => {
    expect(soloSigningKeys(mirrorKeyOf(ed25519Wallet()))).toHaveLength(1)
    expect(soloSigningKeys(mirrorKeyOf(ecdsaWallet()))).toHaveLength(1)
  })

  it('takes every key of a threshold of one and none of a threshold of two', () => {
    const wallets = [ed25519Wallet(), ecdsaWallet()]
    expect(soloSigningKeys(thresholdMirrorKey(1, wallets))).toHaveLength(2)
    expect(soloSigningKeys(thresholdMirrorKey(2, wallets))).toHaveLength(0)
  })

  it('takes the key of a list of one and none of a list of two', () => {
    expect(soloSigningKeys(listMirrorKey([ed25519Wallet()]))).toHaveLength(1)
    expect(soloSigningKeys(listMirrorKey([ed25519Wallet(), ed25519Wallet()]))).toHaveLength(0)
  })

  it('reads nothing from a malformed key', () => {
    expect(soloSigningKeys(null)).toEqual([])
    expect(soloSigningKeys({ _type: 'ProtobufEncoded', key: 'zz' })).toEqual([])
    expect(soloSigningKeys({ _type: 'ED25519', key: '00' })).toEqual([])
  })
})

describe('verifyWalletSignature', () => {
  it('accepts an ED25519 and an ECDSA wallet signature over the prefixed text', () => {
    for (const wallet of [ed25519Wallet(), ecdsaWallet()]) {
      const keys = soloSigningKeys(mirrorKeyOf(wallet))
      expect(verifyWalletSignature(message, walletSign(wallet, message), keys)).toBe(true)
    }
  })

  it('accepts one key of a threshold-of-one list', () => {
    const signer = ecdsaWallet()
    const keys = soloSigningKeys(thresholdMirrorKey(1, [ed25519Wallet(), signer]))
    expect(verifyWalletSignature(message, walletSign(signer, message), keys)).toBe(true)
  })

  it('refuses a signature over the unprefixed text', () => {
    const wallet = ed25519Wallet()
    const keys = soloSigningKeys(mirrorKeyOf(wallet))
    const bare = signatureMapOf(wallet, Buffer.from(message))
    expect(verifyWalletSignature(message, bare, keys)).toBe(false)
  })

  it('refuses a signature by a key the account does not have', () => {
    const keys = soloSigningKeys(mirrorKeyOf(ed25519Wallet()))
    expect(verifyWalletSignature(message, walletSign(ed25519Wallet(), message), keys)).toBe(false)
  })

  it('refuses another text and a signature map that does not decode', () => {
    const wallet = ed25519Wallet()
    const keys = soloSigningKeys(mirrorKeyOf(wallet))
    expect(verifyWalletSignature(`${message}!`, walletSign(wallet, message), keys)).toBe(false)
    expect(verifyWalletSignature(message, '%%%', keys)).toBe(false)
    expect(verifyWalletSignature(message, Buffer.from([0xff, 0xff]).toString('base64'), keys)).toBe(
      false,
    )
  })
})
