import { proto, Reader } from '@hiero-ledger/proto'
import {
  AccountId,
  Client,
  type PrivateKey,
  type PublicKey,
  Timestamp,
  TokenId,
  Transaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { toMirrorTxId } from '@probono/shared'
import { ToolsError, type ToolsReasonCode } from './errors.ts'
import { PAYMENT_VALID_SECONDS, type SignedPayment } from './payer.ts'

export const MAX_VALID_START_AHEAD_MS = 10_000
export const MIN_VALIDITY_LEFT_MS = 30_000

const NODE_ACCOUNT_ID_FIELD = 2

export type ExpectedPayment = {
  grantAccountId: string
  payTo: string
  tokenId: string
  amount: bigint
  feePayer: string
}

type NodeCopy = {
  nodeAccountId: string
  bodyBytes: Uint8Array
  sigPairs: proto.ISignaturePair[]
}

type Frame = {
  feePayer: string
  validStart: Timestamp
  validSeconds: number
}

function refuse(reason: ToolsReasonCode, detail: string): never {
  throw new ToolsError(reason, detail)
}

function accountText(id: proto.IAccountID | null | undefined): string {
  return `${id?.shardNum ?? 0}.${id?.realmNum ?? 0}.${id?.accountNum ?? 0}`
}

function decodeList(bytes: Uint8Array): proto.ITransaction[] {
  try {
    return proto.TransactionList.decode(bytes).transactionList
  } catch {
    return refuse('payment_invalid', 'the bytes are not a serialised transaction list')
  }
}

function readCopy(entry: proto.ITransaction, index: number): NodeCopy {
  if (!entry.signedTransactionBytes?.length || entry.bodyBytes?.length || entry.sigMap) {
    refuse('payment_invalid', `copy ${index} does not use signedTransactionBytes only`)
  }
  let signed: proto.SignedTransaction
  let body: proto.TransactionBody
  try {
    signed = proto.SignedTransaction.decode(entry.signedTransactionBytes)
    body = proto.TransactionBody.decode(signed.bodyBytes)
  } catch {
    return refuse('payment_invalid', `copy ${index} cannot be decoded`)
  }
  if (!signed.bodyBytes.length || !body.nodeAccountID) {
    refuse('payment_invalid', `copy ${index} has no body or names no node`)
  }
  return {
    nodeAccountId: accountText(body.nodeAccountID),
    bodyBytes: signed.bodyBytes,
    sigPairs: signed.sigMap?.sigPair ?? [],
  }
}

function readNodeCopies(bytes: Uint8Array): NodeCopy[] {
  const entries = decodeList(bytes)
  if (entries.length === 0) refuse('payment_invalid', 'the transaction list is empty')
  return entries.map(readCopy)
}

function withoutNodeAccount(bodyBytes: Uint8Array): { rest: Buffer; nodeFields: number } {
  const reader = Reader.create(bodyBytes)
  const kept: Uint8Array[] = []
  let nodeFields = 0
  while (reader.pos < reader.len) {
    const start = reader.pos
    const tag = reader.uint32()
    reader.skipType(tag & 7)
    if (tag >>> 3 === NODE_ACCOUNT_ID_FIELD) nodeFields += 1
    else kept.push(bodyBytes.subarray(start, reader.pos))
  }
  return { rest: Buffer.concat(kept), nodeFields }
}

function assertIdenticalCopies(copies: NodeCopy[]): void {
  const nodes = new Set<string>()
  let reference: Buffer | undefined
  copies.forEach((copy, index) => {
    if (nodes.has(copy.nodeAccountId)) {
      refuse('node_copies_differ', `copy ${index} repeats node ${copy.nodeAccountId}`)
    }
    nodes.add(copy.nodeAccountId)
    const { rest, nodeFields } = withoutNodeAccount(copy.bodyBytes)
    if (nodeFields !== 1) {
      refuse('node_copies_differ', `copy ${index} sets the node ${nodeFields} times`)
    }
    reference ??= rest
    if (!rest.equals(reference)) {
      refuse(
        'node_copies_differ',
        `copy ${index} for node ${copy.nodeAccountId} differs from copy 0 in more than the node`,
      )
    }
  })
}

function readFrame(copy: NodeCopy): Frame {
  const body = proto.TransactionBody.decode(copy.bodyBytes)
  const id = body.transactionID
  const start = id?.transactionValidStart
  if (!id?.accountID || !start) refuse('payment_invalid', 'the payment has no transaction ID')
  return {
    feePayer: accountText(id.accountID),
    validStart: new Timestamp(start.seconds ?? 0, start.nanos ?? 0),
    validSeconds: Number(body.transactionValidDuration?.seconds ?? 0),
  }
}

function rebuiltCopies(
  expected: ExpectedPayment,
  frame: Frame,
  nodeAccountIds: string[],
): NodeCopy[] {
  const token = TokenId.fromString(expected.tokenId)
  const client = Client.forTestnet()
  try {
    const transfer = new TransferTransaction()
      .addTokenTransfer(token, AccountId.fromString(expected.grantAccountId), -expected.amount)
      .addTokenTransfer(token, AccountId.fromString(expected.payTo), expected.amount)
      .setTransactionId(
        TransactionId.withValidStart(AccountId.fromString(frame.feePayer), frame.validStart),
      )
      .setNodeAccountIds(nodeAccountIds.map((node) => AccountId.fromString(node)))
      .setTransactionValidDuration(PAYMENT_VALID_SECONDS)
      .freezeWith(client)
    return readNodeCopies(transfer.toBytes())
  } finally {
    client.close()
  }
}

function assertTransferMatches(copies: NodeCopy[], expected: ExpectedPayment, frame: Frame) {
  const rebuilt = rebuiltCopies(
    expected,
    frame,
    copies.map((copy) => copy.nodeAccountId),
  )
  copies.forEach((copy, index) => {
    const mine = rebuilt[index]
    if (!mine || !Buffer.from(mine.bodyBytes).equals(Buffer.from(copy.bodyBytes))) {
      refuse(
        'transfer_mismatch',
        `copy ${index} is not ${expected.amount} of ${expected.tokenId} from ${expected.grantAccountId} to ${expected.payTo}`,
      )
    }
  })
}

function assertValidity(frame: Frame, nowMs: number): void {
  const startMs = frame.validStart.toDate().getTime()
  if (startMs > nowMs + MAX_VALID_START_AHEAD_MS) {
    refuse('valid_start_in_future', `valid start is ${startMs - nowMs} ms ahead of this clock`)
  }
  const leftMs = startMs + frame.validSeconds * 1_000 - nowMs
  if (leftMs < MIN_VALIDITY_LEFT_MS) {
    refuse('validity_too_short', `only ${Math.floor(leftMs / 1_000)} s of validity left`)
  }
}

function signatureOf(pair: proto.ISignaturePair): Uint8Array | null | undefined {
  return pair.ed25519 ?? pair.ECDSASecp256k1
}

function isPolicyPair(pair: proto.ISignaturePair, policyKey: PublicKey): boolean {
  const prefix = pair.pubKeyPrefix
  return (
    prefix !== null && prefix !== undefined && Buffer.from(prefix).equals(policyKey.toBytesRaw())
  )
}

function assertSigners(copies: NodeCopy[], policyKey: PublicKey): void {
  copies.forEach((copy, index) => {
    const policyPairs = copy.sigPairs.filter((pair) => isPolicyPair(pair, policyKey))
    const signature = policyPairs.length === 1 ? signatureOf(policyPairs[0] ?? {}) : undefined
    if (!signature || !policyKey.verify(copy.bodyBytes, signature)) {
      refuse('policy_signature_missing', `copy ${index} lacks one valid policy signature`)
    }
  })
  copies.forEach((copy, index) => {
    if (copy.sigPairs.length !== 1) {
      refuse('unexpected_signature', `copy ${index} carries ${copy.sigPairs.length} signatures`)
    }
  })
}

export function checkPolicySignedPayment(
  bytes: Uint8Array,
  expected: ExpectedPayment,
  policyKey: PublicKey,
  nowMs: number,
): string {
  const copies = readNodeCopies(bytes)
  assertIdenticalCopies(copies)
  const [first] = copies
  if (!first) return refuse('payment_invalid', 'the transaction list is empty')
  const frame = readFrame(first)
  if (frame.feePayer !== expected.feePayer) {
    refuse('fee_payer_mismatch', `fee payer ${frame.feePayer} is not ${expected.feePayer}`)
  }
  assertTransferMatches(copies, expected, frame)
  assertValidity(frame, nowMs)
  assertSigners(copies, policyKey)
  return toMirrorTxId(
    TransactionId.withValidStart(AccountId.fromString(frame.feePayer), frame.validStart).toString(),
  )
}

export async function countersignPayment(
  bytes: Uint8Array,
  expected: ExpectedPayment,
  policyKey: PublicKey,
  labKey: PrivateKey,
  nowMs: number,
): Promise<SignedPayment> {
  const transactionId = checkPolicySignedPayment(bytes, expected, policyKey, nowMs)
  const signed = await Transaction.fromBytes(bytes).sign(labKey)
  return { transactionBytes: signed.toBytes(), transactionId }
}
