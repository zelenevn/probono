import { randomBytes } from 'node:crypto'
import { PrivateKey } from '@hiero-ledger/sdk'
import { describe, expect, it } from 'vitest'
import { createKeyCipher, KEY_ENCRYPTION_KEY_ENV, parseKeyEncryptionKey } from './key-cipher.ts'
import { SettingsError } from './settings.ts'

const hexKey = randomBytes(32).toString('hex')

function refusal(text: string | undefined): string {
  try {
    parseKeyEncryptionKey(text)
  } catch (error) {
    if (error instanceof SettingsError) return error.message
    throw error
  }
  return 'accepted'
}

describe('key cipher', () => {
  it('seals a grant key and opens it again with the same encryption key', () => {
    const cipher = createKeyCipher(parseKeyEncryptionKey(hexKey))
    const key = PrivateKey.generateED25519()
    const publicKeyHex = key.publicKey.toStringRaw()
    const sealed = cipher.seal(publicKeyHex, key)
    expect(sealed.nonce).toHaveLength(12)
    expect(sealed.tag).toHaveLength(16)
    expect(cipher.open(publicKeyHex, sealed).toStringDer()).toBe(key.toStringDer())
  })

  it('uses a fresh nonce for every key and never holds the key in clear', () => {
    const cipher = createKeyCipher(parseKeyEncryptionKey(hexKey))
    const key = PrivateKey.generateED25519()
    const publicKeyHex = key.publicKey.toStringRaw()
    const first = cipher.seal(publicKeyHex, key)
    const second = cipher.seal(publicKeyHex, key)
    expect(first.nonce.equals(second.nonce)).toBe(false)
    const stored = Buffer.concat([first.nonce, first.ciphertext, first.tag])
    expect(stored.includes(Buffer.from(key.toBytesRaw()))).toBe(false)
    expect(stored.toString('latin1')).not.toContain(key.toStringDer())
    expect(stored.toString('hex')).not.toContain(key.toStringRaw())
  })

  it('refuses to open with another encryption key, for another public key, or after tampering', () => {
    const cipher = createKeyCipher(parseKeyEncryptionKey(hexKey))
    const other = createKeyCipher(parseKeyEncryptionKey(randomBytes(32).toString('hex')))
    const key = PrivateKey.generateED25519()
    const publicKeyHex = key.publicKey.toStringRaw()
    const sealed = cipher.seal(publicKeyHex, key)
    expect(() => other.open(publicKeyHex, sealed)).toThrow(KEY_ENCRYPTION_KEY_ENV)
    const elsewhere = PrivateKey.generateED25519().publicKey.toStringRaw()
    expect(() => cipher.open(elsewhere, sealed)).toThrow(/cannot be decrypted/)
    const flipped = Buffer.from(sealed.ciphertext)
    flipped[0] = (flipped[0] ?? 0) ^ 1
    expect(() => cipher.open(publicKeyHex, { ...sealed, ciphertext: flipped })).toThrow(
      /cannot be decrypted/,
    )
  })

  it('names the setting when it is missing or not 64 hex characters', () => {
    for (const bad of [undefined, '', 'ab'.repeat(31), 'zz'.repeat(32), `${hexKey}00`]) {
      expect(refusal(bad)).toContain(KEY_ENCRYPTION_KEY_ENV)
    }
    expect(refusal(hexKey.toUpperCase())).toBe('accepted')
  })

  it('never puts the key in an error message', () => {
    const cipher = createKeyCipher(parseKeyEncryptionKey(hexKey))
    const other = createKeyCipher(parseKeyEncryptionKey(randomBytes(32).toString('hex')))
    const key = PrivateKey.generateED25519()
    const sealed = cipher.seal(key.publicKey.toStringRaw(), key)
    try {
      other.open(key.publicKey.toStringRaw(), sealed)
    } catch (error) {
      const text = String(error)
      expect(text).not.toContain(key.toStringRaw())
      expect(text).not.toContain(key.toStringDer())
      expect(text).not.toContain(hexKey)
    }
  })
})
