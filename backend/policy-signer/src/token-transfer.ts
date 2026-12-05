import {
  AccountId,
  type Client,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import type { UsdcMovement } from './grant-state.ts'
import { SETTLEMENT_WINDOW_SECONDS } from './reservations.ts'

export type TokenTransferSpec = {
  tokenId: string
  from: string
  credits: readonly UsdcMovement[]
  feePayer: string
  memo?: string
}

export function frozenTokenTransfer(spec: TokenTransferSpec, client: Client): TransferTransaction {
  const token = TokenId.fromString(spec.tokenId)
  const total = spec.credits.reduce((sum, credit) => sum + credit.amount, 0n)
  const transfer = new TransferTransaction().addTokenTransfer(
    token,
    AccountId.fromString(spec.from),
    -total,
  )
  for (const credit of spec.credits) {
    transfer.addTokenTransfer(token, AccountId.fromString(credit.account), credit.amount)
  }
  if (spec.memo !== undefined) transfer.setTransactionMemo(spec.memo)
  return transfer
    .setTransactionId(TransactionId.generate(AccountId.fromString(spec.feePayer)))
    .setTransactionValidDuration(SETTLEMENT_WINDOW_SECONDS)
    .freezeWith(client)
}
