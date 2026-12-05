import {
  Client,
  PrecheckStatusError,
  PrivateKey,
  ReceiptStatusError,
  Status,
  Transaction,
  TransferTransaction,
} from '@hiero-ledger/sdk'
import { afterAll, describe, expect, it } from 'vitest'
import { USDC } from '../test/support/payments.ts'
import { signedReturn, submissionOfError } from './return-transfer.ts'

const GRANT = '0.0.500'
const OPERATOR = '0.0.700'
const DONOR_A = '0.0.801'
const DONOR_B = '0.0.802'

const client = Client.forTestnet()
const policyKey = PrivateKey.generateED25519()
const refundKey = PrivateKey.generateED25519()

afterAll(() => client.close())

const spec = {
  grantId: 'grant-close-01',
  grantAccountId: GRANT,
  tokenId: USDC,
  operatorAccountId: OPERATOR,
  kind: 'unspent' as const,
  credits: [
    { account: DONOR_A, amount: 3_501n },
    { account: DONOR_B, amount: 3_499n },
  ],
}

async function built() {
  const signed = await signedReturn(spec, client, { policyKey, refundKey })
  const transaction = Transaction.fromBytes(signed.transaction.toBytes())
  if (!(transaction instanceof TransferTransaction)) throw new Error('not a transfer')
  return { ...signed, transaction }
}

function tokenMovements(transaction: TransferTransaction): Record<string, string> {
  const movements: Record<string, string> = {}
  for (const [token, accounts] of transaction.tokenTransfers) {
    for (const [account, amount] of accounts) {
      movements[`${token.toString()} ${account.toString()}`] = amount.toString()
    }
  }
  return movements
}

describe('signedReturn', () => {
  it('debits the grant once and credits every recipient in one transfer', async () => {
    const { transaction } = await built()
    expect(tokenMovements(transaction)).toEqual({
      [`${USDC} ${GRANT}`]: '-7000',
      [`${USDC} ${DONOR_A}`]: '3501',
      [`${USDC} ${DONOR_B}`]: '3499',
    })
    expect(transaction.hbarTransfers.size).toBe(0)
  })

  it('names the kind of step and the grant in the memo', async () => {
    const { transaction } = await built()
    expect(transaction.transactionMemo).toBe('probono:return:unspent:grant-close-01')
  })

  it('is paid for by the operator, valid for 120 seconds, and lapses 135 seconds after', async () => {
    const { transaction, transactionId, lapsesAt } = await built()
    const validStart = transaction.transactionId?.validStart
    expect(transaction.transactionId?.accountId?.toString()).toBe(OPERATOR)
    expect(transaction.transactionValidDuration).toBe(120)
    expect(transactionId).toBe(
      `${OPERATOR}-${validStart?.seconds}-${String(validStart?.nanos).padStart(9, '0')}`,
    )
    const partialSecond = Number(validStart?.nanos) > 0 ? 1 : 0
    expect(lapsesAt).toBe(Number(validStart?.seconds) + 135 + partialSecond)
  })

  it('is frozen and signed by the policy key and the refund key', async () => {
    const { transaction } = await built()
    expect(transaction.isFrozen()).toBe(true)
    expect(policyKey.publicKey.verifyTransaction(transaction)).toBe(true)
    expect(refundKey.publicKey.verifyTransaction(transaction)).toBe(true)
  })

  it.each([
    ['no credits', []],
    ['a credit of zero', [{ account: DONOR_A, amount: 0n }]],
  ])('refuses a step with %s', async (_, credits) => {
    await expect(
      signedReturn({ ...spec, credits }, client, { policyKey, refundKey }),
    ).rejects.toThrow(RangeError)
  })
})

describe('submissionOfError', () => {
  it('reads a failed receipt as a failure, with its status', () => {
    const failed = Object.assign(Object.create(ReceiptStatusError.prototype), {
      status: Status.TokenNotAssociatedToAccount,
    })
    expect(submissionOfError(failed)).toEqual({
      outcome: 'failed',
      detail: 'TOKEN_NOT_ASSOCIATED_TO_ACCOUNT',
    })
  })

  it.each([
    [
      'a precheck refusal',
      Object.assign(Object.create(PrecheckStatusError.prototype), { message: 'BUSY' }),
      'BUSY',
    ],
    ['a timeout', new Error('timed out'), 'timed out'],
    ['anything else', 'boom', 'boom'],
  ])('reads %s as unknown', (_, error, detail) => {
    expect(submissionOfError(error)).toMatchObject({ outcome: 'unknown' })
    expect(submissionOfError(error).detail).toContain(detail)
  })
})
