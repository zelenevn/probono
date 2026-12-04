import {
  AccountId,
  type Client,
  type PrivateKey,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { toMirrorTxId } from '@probono/shared'
import { lapseOf, SETTLEMENT_WINDOW_SECONDS } from './reservations.ts'

export type TransferSpec = {
  grantAccountId: string
  payTo: string
  amount: bigint
  tokenId: string
  feePayer: string
}

export type PreparedTransfer = {
  transactionId: string
  lapsesAt: number
  signedBase64: () => Promise<string>
}

export type PrepareTransfer = (spec: TransferSpec) => PreparedTransfer

function frozenTransfer(spec: TransferSpec, client: Client): TransferTransaction {
  const token = TokenId.fromString(spec.tokenId)
  return new TransferTransaction()
    .addTokenTransfer(token, AccountId.fromString(spec.grantAccountId), -spec.amount)
    .addTokenTransfer(token, AccountId.fromString(spec.payTo), spec.amount)
    .setTransactionId(TransactionId.generate(AccountId.fromString(spec.feePayer)))
    .setTransactionValidDuration(SETTLEMENT_WINDOW_SECONDS)
    .freezeWith(client)
}

export function transferPreparer(client: Client, policyKey: PrivateKey): PrepareTransfer {
  return (spec) => {
    const transfer = frozenTransfer(spec, client)
    const transactionId = toMirrorTxId(String(transfer.transactionId))
    return {
      transactionId,
      lapsesAt: lapseOf(transactionId),
      signedBase64: async () => {
        const signed = await transfer.sign(policyKey)
        return Buffer.from(signed.toBytes()).toString('base64')
      },
    }
  }
}
