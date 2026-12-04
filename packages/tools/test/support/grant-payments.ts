import { proto } from '@hiero-ledger/proto'
import {
  AccountId,
  Client,
  type Key,
  KeyList,
  type PrivateKey,
  type PublicKey,
  Timestamp,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { config } from '@probono/shared'

export const GRANT_ACCOUNT = '0.0.11728634'

export type MadePayment = {
  grantAccountId?: string
  payTo: string
  amount: bigint
  tokenId?: string
  feePayer?: string
  validStart?: Date
  validSeconds?: number
  signers: PrivateKey[]
}

export async function signerMadePayment(payment: MadePayment): Promise<Uint8Array> {
  const token = TokenId.fromString(payment.tokenId ?? config.usdc.tokenId)
  const feePayer = AccountId.fromString(payment.feePayer ?? config.facilitator.feePayer)
  const transactionId = payment.validStart
    ? TransactionId.withValidStart(feePayer, Timestamp.fromDate(payment.validStart))
    : TransactionId.generate(feePayer)
  const client = Client.forTestnet()
  let transfer: TransferTransaction
  try {
    transfer = new TransferTransaction()
      .addTokenTransfer(
        token,
        AccountId.fromString(payment.grantAccountId ?? GRANT_ACCOUNT),
        -payment.amount,
      )
      .addTokenTransfer(token, AccountId.fromString(payment.payTo), payment.amount)
      .setTransactionId(transactionId)
      .setTransactionValidDuration(payment.validSeconds ?? 120)
      .freezeWith(client)
  } finally {
    client.close()
  }
  for (const key of payment.signers) await transfer.sign(key)
  return transfer.toBytes()
}

export type BodyRewrite = (bodyBytes: Uint8Array) => Uint8Array

export const appendUnknownField: BodyRewrite = (bodyBytes) =>
  Buffer.concat([bodyBytes, Uint8Array.from([0xc0, 0x3e, 0x01])])

export function rewriteCopy(
  bytes: Uint8Array,
  copyIndex: number,
  rewrite: BodyRewrite,
  signer: PrivateKey,
): Uint8Array {
  const list = proto.TransactionList.decode(bytes)
  const entry = list.transactionList[copyIndex]
  if (!entry?.signedTransactionBytes) throw new Error(`no copy ${copyIndex}`)
  const signed = proto.SignedTransaction.decode(entry.signedTransactionBytes)
  const bodyBytes = rewrite(signed.bodyBytes ?? new Uint8Array())
  entry.signedTransactionBytes = proto.SignedTransaction.encode({
    bodyBytes,
    sigMap: {
      sigPair: [{ pubKeyPrefix: signer.publicKey.toBytesRaw(), ed25519: signer.sign(bodyBytes) }],
    },
  }).finish()
  return proto.TransactionList.encode(list).finish()
}

export function mirrorKeyOf(key: Key) {
  const bytes = proto.Key.encode(key._toProtobufKey()).finish()
  return { _type: 'ProtobufEncoded', key: Buffer.from(bytes).toString('hex') }
}

export function grantKeyList(keys: { policy: PublicKey; lab: PublicKey; refund: PublicKey }) {
  return new KeyList([keys.policy, new KeyList([keys.lab, keys.refund], 1)])
}
