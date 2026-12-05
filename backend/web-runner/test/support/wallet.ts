import { proto } from '@hiero-ledger/proto'
import { PrivateKey } from '@hiero-ledger/sdk'

export type WalletKey = { key: PrivateKey; kind: 'ED25519' | 'ECDSA_SECP256K1' }

export function ed25519Wallet(): WalletKey {
  return { key: PrivateKey.generateED25519(), kind: 'ED25519' }
}

export function ecdsaWallet(): WalletKey {
  return { key: PrivateKey.generateECDSA(), kind: 'ECDSA_SECP256K1' }
}

export function walletPrefixed(message: string): Buffer {
  return Buffer.from(`\x19Hedera Signed Message:\n${message.length}${message}`)
}

export function signatureMapOf(wallet: WalletKey, bytes: Uint8Array): string {
  const signature = wallet.key.sign(bytes)
  const pubKeyPrefix = wallet.key.publicKey.toBytesRaw()
  const pair =
    wallet.kind === 'ED25519'
      ? { pubKeyPrefix, ed25519: signature }
      : { pubKeyPrefix, ECDSASecp256k1: signature }
  return Buffer.from(proto.SignatureMap.encode({ sigPair: [pair] }).finish()).toString('base64')
}

export function walletSign(wallet: WalletKey, message: string): string {
  return signatureMapOf(wallet, walletPrefixed(message))
}

export function mirrorKeyOf(wallet: WalletKey): { _type: string; key: string } {
  return { _type: wallet.kind, key: wallet.key.publicKey.toStringRaw() }
}

function protoKeyOf(wallet: WalletKey): proto.IKey {
  const raw = wallet.key.publicKey.toBytesRaw()
  return wallet.kind === 'ED25519' ? { ed25519: raw } : { ECDSASecp256k1: raw }
}

export function thresholdMirrorKey(
  threshold: number,
  wallets: WalletKey[],
): { _type: string; key: string } {
  const encoded = proto.Key.encode({
    thresholdKey: { threshold, keys: { keys: wallets.map(protoKeyOf) } },
  }).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') }
}

export function listMirrorKey(wallets: WalletKey[]): { _type: string; key: string } {
  const encoded = proto.Key.encode({ keyList: { keys: wallets.map(protoKeyOf) } }).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(encoded).toString('hex') }
}

export type SignInFields = {
  domain?: string
  accountId: string
  title?: string
  network?: string
  version?: string
  nonce?: string
  issuedAt?: Date
  expiresAt?: Date
}

export function signInMessage(fields: SignInFields): string {
  const issuedAt = fields.issuedAt ?? new Date('2026-12-05T18:00:00.000Z')
  const expiresAt = fields.expiresAt ?? new Date(issuedAt.getTime() + 5 * 60_000)
  return [
    `${fields.domain ?? 'probono.example'} wants you to sign in to Probono with your Hedera account:`,
    fields.accountId,
    '',
    fields.title ?? 'Probono sign-in',
    '',
    `Network: ${fields.network ?? 'hedera:testnet'}`,
    `Version: ${fields.version ?? '1'}`,
    `Nonce: ${fields.nonce ?? '00112233445566778899aabbccddeeff'}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
  ].join('\n')
}
