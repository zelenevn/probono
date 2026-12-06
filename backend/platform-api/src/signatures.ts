import { proto } from '@hiero-ledger/proto'
import { PublicKey } from '@hiero-ledger/sdk'
import { canonicalBytes } from '@probono/shared'
import { isRecord } from './http.ts'

const MAX_DEPTH = 8
const hexText = /^(?:[0-9a-f]{2})+$/
const signatureHex = /^[0-9a-f]{128}$/
const rawEd25519 = /^[0-9a-f]{64}$/
const rawEcdsa = /^0[23][0-9a-f]{64}$/
const base64Text = /^[A-Za-z0-9+/]+={0,2}$/

export function prefixMessage(text: string): string {
  return `\x19Hedera Signed Message:\n${text.length}${text}`
}

function fromBytes(type: 'ED25519' | 'ECDSA', bytes: Uint8Array): PublicKey | null {
  try {
    return type === 'ED25519' ? PublicKey.fromBytesED25519(bytes) : PublicKey.fromBytesECDSA(bytes)
  } catch {
    return null
  }
}

export function decodeMirrorKey(mirrorKey: unknown): proto.IKey | null {
  if (!isRecord(mirrorKey) || typeof mirrorKey.key !== 'string') return null
  const hex = mirrorKey.key.toLowerCase()
  if (!hexText.test(hex)) return null
  const bytes = Buffer.from(hex, 'hex')
  switch (mirrorKey._type) {
    case 'ED25519':
      return { ed25519: bytes }
    case 'ECDSA_SECP256K1':
      return { ECDSASecp256k1: bytes }
    case 'ProtobufEncoded':
      try {
        return proto.Key.decode(bytes)
      } catch {
        return null
      }
    default:
      return null
  }
}

export function simpleKey(key: proto.IKey): PublicKey | null | undefined {
  if (key.ed25519?.length) return fromBytes('ED25519', key.ed25519)
  if (key.ECDSASecp256k1?.length) return fromBytes('ECDSA', key.ECDSASecp256k1)
  return undefined
}

function members(key: proto.IKey): proto.IKey[] {
  return key.keyList?.keys ?? key.thresholdKey?.keys?.keys ?? []
}

function solo(key: proto.IKey, depth: number): PublicKey[] {
  if (depth > MAX_DEPTH) return []
  const simple = simpleKey(key)
  if (simple !== undefined) return simple ? [simple] : []
  const list = members(key)
  if (key.keyList) return list.length === 1 && list[0] ? solo(list[0], depth + 1) : []
  if (key.thresholdKey) {
    const threshold = key.thresholdKey.threshold ?? 0
    return threshold <= 1 ? list.flatMap((member) => solo(member, depth + 1)) : []
  }
  return []
}

function every(key: proto.IKey, depth: number): PublicKey[] {
  if (depth > MAX_DEPTH) return []
  const simple = simpleKey(key)
  if (simple !== undefined) return simple ? [simple] : []
  return members(key).flatMap((member) => every(member, depth + 1))
}

export function isReadableMirrorKey(mirrorKey: unknown): boolean {
  const key = decodeMirrorKey(mirrorKey)
  return key !== null && every(key, 0).length > 0
}

export function soloKeys(mirrorKey: unknown): PublicKey[] {
  const key = decodeMirrorKey(mirrorKey)
  return key ? solo(key, 0) : []
}

export function allKeys(mirrorKey: unknown): PublicKey[] {
  const key = decodeMirrorKey(mirrorKey)
  return key ? every(key, 0) : []
}

export function sameKey(a: PublicKey, b: PublicKey): boolean {
  return a.type === b.type && a.toStringRaw() === b.toStringRaw()
}

function verifies(key: PublicKey, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return key.verify(message, signature)
  } catch {
    return false
  }
}

function signaturePairs(base64: string): proto.ISignaturePair[] {
  if (!base64Text.test(base64)) return []
  try {
    return proto.SignatureMap.decode(Buffer.from(base64, 'base64')).sigPair ?? []
  } catch {
    return []
  }
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array | null | undefined): boolean {
  if (!prefix || prefix.length === 0) return true
  return Buffer.from(bytes.subarray(0, prefix.length)).equals(Buffer.from(prefix))
}

export function walletSigned(text: string, signatureMap: string, keys: PublicKey[]): boolean {
  const message = Buffer.from(prefixMessage(text), 'utf8')
  return signaturePairs(signatureMap).some((pair) => {
    const ed25519 = pair.ed25519?.length ? pair.ed25519 : null
    const ecdsa = pair.ECDSASecp256k1?.length ? pair.ECDSASecp256k1 : null
    const signature = ed25519 ?? ecdsa
    if (!signature) return false
    const type = ed25519 ? 'ED25519' : 'secp256k1'
    return keys.some(
      (key) =>
        key.type === type &&
        startsWith(key.toBytesRaw(), pair.pubKeyPrefix) &&
        verifies(key, message, signature),
    )
  })
}

export function parsePublicKey(text: string): PublicKey | null {
  const hex = text.trim().replace(/^0x/i, '').toLowerCase()
  if (!hexText.test(hex)) return null
  try {
    if (rawEd25519.test(hex)) return PublicKey.fromStringED25519(hex)
    if (rawEcdsa.test(hex)) return PublicKey.fromStringECDSA(hex)
    return PublicKey.fromString(hex)
  } catch {
    return null
  }
}

export function agentSigned(
  value: unknown,
  publicKeyText: string,
  signature: string,
  keys: PublicKey[],
): boolean {
  const presented = parsePublicKey(publicKeyText)
  const hex = signature.trim().replace(/^0x/i, '').toLowerCase()
  if (!presented || !signatureHex.test(hex)) return false
  if (!keys.some((key) => sameKey(key, presented))) return false
  let bytes: Uint8Array
  try {
    bytes = canonicalBytes(value)
  } catch {
    return false
  }
  return verifies(presented, bytes, Buffer.from(hex, 'hex'))
}
