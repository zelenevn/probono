import { proto } from '@hiero-ledger/proto'
import { PrivateKey, type PublicKey } from '@hiero-ledger/sdk'
import { canonicalBytes } from '@probono/shared'

export function walletPrefixed(text: string): Uint8Array {
  return Buffer.from(`\x19Hedera Signed Message:\n${text.length}${text}`)
}

export function walletSignatureMap(key: PrivateKey, text: string): string {
  const signature = key.sign(walletPrefixed(text))
  const pair =
    key.type === 'ED25519'
      ? { pubKeyPrefix: key.publicKey.toBytesRaw(), ed25519: signature }
      : { pubKeyPrefix: key.publicKey.toBytesRaw(), ECDSASecp256k1: signature }
  return Buffer.from(proto.SignatureMap.encode({ sigPair: [pair] }).finish()).toString('base64')
}

export function agentSignature(key: PrivateKey, value: unknown): string {
  return Buffer.from(key.sign(canonicalBytes(value))).toString('hex')
}

export function mirrorKeyOf(key: PublicKey): { _type: string; key: string } {
  return { _type: key.type === 'ED25519' ? 'ED25519' : 'ECDSA_SECP256K1', key: key.toStringRaw() }
}

function protoKey(key: PublicKey): proto.IKey {
  return key.type === 'ED25519'
    ? { ed25519: key.toBytesRaw() }
    : { ECDSASecp256k1: key.toBytesRaw() }
}

export function mirrorListKey(
  keys: PublicKey[],
  threshold: number | null,
): { _type: string; key: string } {
  const list = { keys: keys.map(protoKey) }
  const encoded = proto.Key.encode(
    threshold === null ? { keyList: list } : { thresholdKey: { threshold, keys: list } },
  ).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') }
}

export const ed25519Key = (): PrivateKey => PrivateKey.generateED25519()
export const ecdsaKey = (): PrivateKey => PrivateKey.generateECDSA()
