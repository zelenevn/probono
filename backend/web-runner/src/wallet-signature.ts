import { proto } from '@hiero-ledger/proto'
import { PublicKey } from '@hiero-ledger/sdk'
import { isRecord } from './errors.ts'

const MAX_DEPTH = 8
const rawEd25519 = /^[0-9a-fA-F]{64}$/
const compressedEcdsa = /^0[23][0-9a-fA-F]{64}$/
const evenHex = /^(?:[0-9a-fA-F]{2})+$/
const base64 = /^[A-Za-z0-9+/]+={0,2}$/

export function walletPrefixed(message: string): Uint8Array {
  return Buffer.from(`\x19Hedera Signed Message:\n${message.length}${message}`)
}

function simpleKey(text: string, type: unknown): PublicKey | null {
  try {
    if (type === 'ED25519' && rawEd25519.test(text)) return PublicKey.fromStringED25519(text)
    if (type === 'ECDSA_SECP256K1' && compressedEcdsa.test(text)) {
      return PublicKey.fromStringECDSA(text)
    }
  } catch {
    return null
  }
  return null
}

function fromBytes(bytes: Uint8Array, type: 'ED25519' | 'ECDSA_SECP256K1'): PublicKey[] {
  const key = simpleKey(Buffer.from(bytes).toString('hex'), type)
  return key ? [key] : []
}

function soloKeysOf(key: proto.IKey, depth: number): PublicKey[] {
  if (depth > MAX_DEPTH) return []
  if (key.ed25519?.length) return fromBytes(key.ed25519, 'ED25519')
  if (key.ECDSASecp256k1?.length) return fromBytes(key.ECDSASecp256k1, 'ECDSA_SECP256K1')
  const list = key.keyList?.keys ?? null
  if (list) return list.length === 1 && list[0] ? soloKeysOf(list[0], depth + 1) : []
  const threshold = key.thresholdKey
  if (threshold) {
    const members = threshold.keys?.keys ?? []
    if ((threshold.threshold ?? 0) > 1) return []
    return members.flatMap((member) => soloKeysOf(member, depth + 1))
  }
  return []
}

export function soloSigningKeys(mirrorKey: unknown): PublicKey[] {
  if (!isRecord(mirrorKey) || typeof mirrorKey.key !== 'string') return []
  const { _type: type, key } = mirrorKey
  if (type !== 'ProtobufEncoded') {
    const simple = simpleKey(key, type)
    return simple ? [simple] : []
  }
  if (!evenHex.test(key)) return []
  try {
    return soloKeysOf(proto.Key.decode(Buffer.from(key, 'hex')), 0)
  } catch {
    return []
  }
}

function decodeSignatureMap(signatureMap: string): proto.SignatureMap | null {
  if (!base64.test(signatureMap)) return null
  try {
    return proto.SignatureMap.decode(Buffer.from(signatureMap, 'base64'))
  } catch {
    return null
  }
}

function isEd25519(key: PublicKey): boolean {
  return key.toBytesRaw().length === 32
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return prefix.every((byte, index) => bytes[index] === byte)
}

function verifies(key: PublicKey, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return key.verify(message, signature)
  } catch {
    return false
  }
}

export function verifyWalletSignature(
  message: string,
  signatureMap: string,
  keys: readonly PublicKey[],
): boolean {
  const decoded = decodeSignatureMap(signatureMap)
  if (!decoded) return false
  const prefixed = walletPrefixed(message)
  return decoded.sigPair.some((pair) => {
    const prefix = pair.pubKeyPrefix ?? new Uint8Array()
    const candidates = pair.ed25519?.length
      ? { signature: pair.ed25519, ed25519: true }
      : pair.ECDSASecp256k1?.length
        ? { signature: pair.ECDSASecp256k1, ed25519: false }
        : null
    if (!candidates) return false
    return keys.some(
      (key) =>
        isEd25519(key) === candidates.ed25519 &&
        startsWith(key.toBytesRaw(), prefix) &&
        verifies(key, prefixed, candidates.signature),
    )
  })
}
