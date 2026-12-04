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
import { json } from './world.ts'

export const GRANT_ACCOUNT = '0.0.5005'
export const GRANT_ID = 'grant-0011223344556677'
export const LAB_ACCOUNT = '0.0.4004'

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

export function editEntries(
  bytes: Uint8Array,
  edit: (entries: proto.ITransaction[]) => void,
): Uint8Array {
  const list = proto.TransactionList.decode(bytes)
  edit(list.transactionList)
  return proto.TransactionList.encode(list).finish()
}

export function resignEvery(
  bytes: Uint8Array,
  pairsFor: (bodyBytes: Uint8Array) => proto.ISignaturePair[],
): Uint8Array {
  return editEntries(bytes, (entries) => {
    for (const entry of entries) {
      const signed = proto.SignedTransaction.decode(
        entry.signedTransactionBytes ?? new Uint8Array(),
      )
      entry.signedTransactionBytes = proto.SignedTransaction.encode({
        bodyBytes: signed.bodyBytes,
        sigMap: { sigPair: pairsFor(signed.bodyBytes) },
      }).finish()
    }
  })
}

export function nodeAccountField(accountNum: number): Uint8Array {
  const nodeAccountID = AccountId.fromString(`0.0.${accountNum}`)._toProtobuf()
  return proto.TransactionBody.encode({ nodeAccountID }).finish()
}

export function withoutNodeAccount(bodyBytes: Uint8Array): Uint8Array {
  const body = proto.TransactionBody.decode(bodyBytes)
  body.nodeAccountID = null
  return proto.TransactionBody.encode(body).finish()
}

export function grantAccountAnswer(keys: { policy: PublicKey; lab: PublicKey; refund: PublicKey }) {
  return json({ key: mirrorKeyOf(grantKeyList(keys)) })
}
