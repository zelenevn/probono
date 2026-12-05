import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { PrivateKey } from '@hiero-ledger/sdk'
import { SettingsError } from './errors.ts'

export const KEY_ENCRYPTION_KEY_ENV = 'WEB_RUNNER_KEY_ENCRYPTION_KEY'

const ALGORITHM = 'aes-256-gcm'
const NONCE_BYTES = 12
const TAG_BYTES = 16
const keyForm = /^[0-9a-fA-F]{64}$/

export type SealedKey = { nonce: Buffer; ciphertext: Buffer; tag: Buffer }

export type KeyCipher = {
  seal(publicKeyHex: string, key: PrivateKey): SealedKey
  open(publicKeyHex: string, sealed: SealedKey): PrivateKey
}

export class KeyDecryptionError extends Error {
  override name = 'KeyDecryptionError'
}

export function parseKeyEncryptionKey(text: string | undefined): Buffer {
  const value = text?.trim() ?? ''
  if (value === '') {
    throw new SettingsError(
      `environment variable ${KEY_ENCRYPTION_KEY_ENV} is not set; make one with openssl rand -hex 32`,
    )
  }
  if (!keyForm.test(value)) {
    throw new SettingsError(
      `${KEY_ENCRYPTION_KEY_ENV} must be 32 bytes written as 64 hex characters, like the output of openssl rand -hex 32`,
    )
  }
  return Buffer.from(value, 'hex')
}

function boundTo(publicKeyHex: string): Buffer {
  return Buffer.from(`probono web-runner grant key v1 ${publicKeyHex}`, 'utf8')
}

export function createKeyCipher(encryptionKey: Buffer): KeyCipher {
  if (encryptionKey.length !== 32) {
    throw new SettingsError(`${KEY_ENCRYPTION_KEY_ENV} must be 32 bytes`)
  }
  const secret = Buffer.from(encryptionKey)
  return {
    seal(publicKeyHex, key) {
      const nonce = randomBytes(NONCE_BYTES)
      const cipher = createCipheriv(ALGORITHM, secret, nonce, { authTagLength: TAG_BYTES })
      cipher.setAAD(boundTo(publicKeyHex))
      const plain = Buffer.from(key.toBytesDer())
      try {
        const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
        return { nonce, ciphertext, tag: cipher.getAuthTag() }
      } finally {
        plain.fill(0)
      }
    },
    open(publicKeyHex, sealed) {
      let plain: Buffer
      try {
        const decipher = createDecipheriv(ALGORITHM, secret, sealed.nonce, {
          authTagLength: TAG_BYTES,
        })
        decipher.setAAD(boundTo(publicKeyHex))
        decipher.setAuthTag(sealed.tag)
        plain = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()])
      } catch {
        throw new KeyDecryptionError(
          `the grant key for public key ${publicKeyHex} cannot be decrypted: ${KEY_ENCRYPTION_KEY_ENV} is not the key it was stored with, or the stored key was changed`,
        )
      }
      try {
        const key = PrivateKey.fromStringDer(plain.toString('hex'))
        if (key.publicKey.toStringRaw() !== publicKeyHex) {
          throw new KeyDecryptionError(
            `the grant key stored for public key ${publicKeyHex} belongs to another public key`,
          )
        }
        return key
      } finally {
        plain.fill(0)
      }
    },
  }
}
