import {
  type Client,
  type PrivateKey,
  ReceiptStatusError,
  type TransferTransaction,
} from '@hiero-ledger/sdk'
import { toMirrorTxId } from '@probono/shared'
import type { TransferStep } from './closing.ts'
import { errorMessage } from './errors.ts'
import type { GrantRecord } from './registry.ts'
import { lapseOf } from './reservations.ts'
import { returnMemo } from './returns.ts'
import { frozenTokenTransfer } from './token-transfer.ts'

export type ReturnSpec = Pick<TransferStep, 'kind' | 'credits'> & {
  grantId: string
  grantAccountId: string
  tokenId: string
  operatorAccountId: string
}

export type ReturnKeys = { policyKey: PrivateKey; refundKey: PrivateKey }

export type ReturnOutcome = 'succeeded' | 'failed' | 'unknown'

export type Submission = { outcome: ReturnOutcome; detail: string }

export type SubmittedReturn = Submission & { transactionId: string; lapsesAt: number }

export type SubmitReturn = (record: GrantRecord, step: TransferStep) => Promise<SubmittedReturn>

export type SignedReturn = {
  transaction: TransferTransaction
  transactionId: string
  lapsesAt: number
}

function checkCredits(spec: ReturnSpec): void {
  if (spec.credits.length === 0 || spec.credits.some((credit) => credit.amount <= 0n)) {
    throw new RangeError('a return needs at least one credit, each above zero')
  }
}

export async function signedReturn(
  spec: ReturnSpec,
  client: Client,
  keys: ReturnKeys,
): Promise<SignedReturn> {
  checkCredits(spec)
  const transfer = frozenTokenTransfer(
    {
      tokenId: spec.tokenId,
      from: spec.grantAccountId,
      credits: spec.credits,
      feePayer: spec.operatorAccountId,
      memo: returnMemo(spec.kind, spec.grantId),
    },
    client,
  )
  await transfer.sign(keys.policyKey)
  await transfer.sign(keys.refundKey)
  const transactionId = toMirrorTxId(String(transfer.transactionId))
  return { transaction: transfer, transactionId, lapsesAt: lapseOf(transactionId) }
}

export function submissionOfError(error: unknown): Submission {
  if (error instanceof ReceiptStatusError) {
    return { outcome: 'failed', detail: error.status.toString() }
  }
  return { outcome: 'unknown', detail: errorMessage(error) }
}

async function submit(transaction: TransferTransaction, client: Client): Promise<Submission> {
  try {
    const response = await transaction.execute(client)
    const receipt = await response.getReceipt(client)
    return { outcome: 'succeeded', detail: receipt.status.toString() }
  } catch (error) {
    return submissionOfError(error)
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
        ...step,
        grantId: record.grantId,
        grantAccountId: record.accountId,
        tokenId: args.tokenId,
        operatorAccountId: args.operatorAccountId,
      },
      args.client,
      args.keys,
    )
    const submission = await submit(signed.transaction, args.client)
    return { transactionId: signed.transactionId, lapsesAt: signed.lapsesAt, ...submission }
  }
}
