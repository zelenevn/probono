import {
  AccountId,
  type Client,
  type PrivateKey,
  ReceiptStatusError,
  TokenId,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { toMirrorTxId } from '@probono/shared'
import type { ReturnCredit, TransferStep } from './closing.ts'
import { errorMessage } from './errors.ts'
import type { GrantRecord } from './registry.ts'
import { lapseOf, SETTLEMENT_WINDOW_SECONDS } from './reservations.ts'
import { type ReturnKind, returnMemo } from './returns.ts'

export type ReturnSpec = {
  grantId: string
  grantAccountId: string
  tokenId: string
  operatorAccountId: string
  kind: ReturnKind
  credits: ReturnCredit[]
  total: bigint
}

export type ReturnKeys = { policyKey: PrivateKey; refundKey: PrivateKey }

export type ReturnOutcome = 'succeeded' | 'failed' | 'unknown'

export type SubmittedReturn = {
  transactionId: string
  lapsesAt: number
  outcome: ReturnOutcome
  detail: string
}

export type SubmitReturn = (record: GrantRecord, step: TransferStep) => Promise<SubmittedReturn>

export type SignedReturn = {
  transaction: TransferTransaction
  transactionId: string
  lapsesAt: number
}

function checkTotal(spec: ReturnSpec): void {
  const sum = spec.credits.reduce((total, credit) => total + credit.amount, 0n)
  if (spec.total <= 0n || sum !== spec.total) {
    throw new RangeError(`the credits of a return add up to ${sum}, not ${spec.total}`)
  }
}

export async function signedReturn(
  spec: ReturnSpec,
  client: Client,
  keys: ReturnKeys,
): Promise<SignedReturn> {
  checkTotal(spec)
  const token = TokenId.fromString(spec.tokenId)
  const transfer = new TransferTransaction().addTokenTransfer(
    token,
    AccountId.fromString(spec.grantAccountId),
    -spec.total,
  )
  for (const credit of spec.credits) {
    transfer.addTokenTransfer(token, AccountId.fromString(credit.account), credit.amount)
  }
  transfer
    .setTransactionMemo(returnMemo(spec.kind, spec.grantId))
    .setTransactionId(TransactionId.generate(AccountId.fromString(spec.operatorAccountId)))
    .setTransactionValidDuration(SETTLEMENT_WINDOW_SECONDS)
    .freezeWith(client)
  await transfer.sign(keys.policyKey)
  await transfer.sign(keys.refundKey)
  const transactionId = toMirrorTxId(String(transfer.transactionId))
  return { transaction: transfer, transactionId, lapsesAt: lapseOf(transactionId) }
}

export function outcomeOfError(error: unknown): ReturnOutcome {
  return error instanceof ReceiptStatusError ? 'failed' : 'unknown'
}

export function detailOfError(error: unknown): string {
  return error instanceof ReceiptStatusError ? error.status.toString() : errorMessage(error)
}

type Submission = { outcome: ReturnOutcome; detail: string }

async function submit(transaction: TransferTransaction, client: Client): Promise<Submission> {
  try {
    const response = await transaction.execute(client)
    const receipt = await response.getReceipt(client)
    return { outcome: 'succeeded', detail: receipt.status.toString() }
  } catch (error) {
    return { outcome: outcomeOfError(error), detail: detailOfError(error) }
  }
}

export function returnSubmitter(args: {
  client: Client
  keys: ReturnKeys
  operatorAccountId: string
  tokenId: string
}): SubmitReturn {
  return async (record, step) => {
    const signed = await signedReturn(
      {
        grantId: record.grantId,
        grantAccountId: record.accountId,
        tokenId: args.tokenId,
        operatorAccountId: args.operatorAccountId,
        kind: step.kind,
        credits: step.credits,
        total: step.total,
      },
      args.client,
      args.keys,
    )
    const submission = await submit(signed.transaction, args.client)
    return { transactionId: signed.transactionId, lapsesAt: signed.lapsesAt, ...submission }
  }
}
