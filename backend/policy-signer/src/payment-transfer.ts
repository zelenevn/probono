import type { Client, PrivateKey } from '@hiero-ledger/sdk'
import { toMirrorTxId } from '@probono/shared'
import { lapseOf } from './reservations.ts'
import { frozenTokenTransfer } from './token-transfer.ts'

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

function frozenTransfer(spec: TransferSpec, client: Client) {
  return frozenTokenTransfer(
    {
      tokenId: spec.tokenId,
      from: spec.grantAccountId,
      credits: [{ account: spec.payTo, amount: spec.amount }],
      feePayer: spec.feePayer,
    },
    client,
  )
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
