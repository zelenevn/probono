import { Client, PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk'
import { afterAll, describe, expect, it } from 'vitest'
import { FEE_PAYER, PAYEE, USDC } from '../test/support/payments.ts'
import { transferPreparer } from './payment-transfer.ts'

const GRANT = '0.0.500'

const client = Client.forTestnet()
const policyKey = PrivateKey.generateED25519()
const prepare = transferPreparer(client, policyKey)
const spec = {
  grantAccountId: GRANT,
  payTo: PAYEE,
  amount: 10_000n,
  tokenId: USDC,
  feePayer: FEE_PAYER,
}

afterAll(() => client.close())

function decode(base64: string): TransferTransaction {
  const transaction = Transaction.fromBytes(Buffer.from(base64, 'base64'))
  if (!(transaction instanceof TransferTransaction)) throw new Error('not a transfer')
  return transaction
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

describe('transferPreparer', () => {
  it('builds one USDC debit from the grant and one credit to the payee', async () => {
    const transaction = decode(await prepare(spec).signedBase64())
    expect(tokenMovements(transaction)).toEqual({
      [`${USDC} ${GRANT}`]: '-10000',
      [`${USDC} ${PAYEE}`]: '10000',
    })
    expect(transaction.hbarTransfers.size).toBe(0)
  })

  it('generates the transaction ID for the fee payer with a 120-second validity', async () => {
    const prepared = prepare(spec)
    const transaction = decode(await prepared.signedBase64())
    expect(transaction.transactionId?.accountId?.toString()).toBe(FEE_PAYER)
    expect(transaction.transactionValidDuration).toBe(120)
    expect(prepared.transactionId).toMatch(/^0\.0\.7162784-[0-9]+-[0-9]{9}$/)
    expect(prepared.transactionId).toBe(
      `${FEE_PAYER}-${transaction.transactionId?.validStart?.seconds}-${String(
        transaction.transactionId?.validStart?.nanos,
      ).padStart(9, '0')}`,
    )
  })

  it('lapses 135 seconds after the valid start, rounded up to a whole second', async () => {
    const prepared = prepare(spec)
    const validStart = decode(await prepared.signedBase64()).transactionId?.validStart
    const partialSecond = Number(validStart?.nanos) > 0 ? 1 : 0
    expect(prepared.lapsesAt).toBe(Number(validStart?.seconds) + 135 + partialSecond)
  })

  it('is frozen and signed by the policy key', async () => {
    const transaction = decode(await prepare(spec).signedBase64())
    expect(transaction.isFrozen()).toBe(true)
    expect(policyKey.publicKey.verifyTransaction(transaction)).toBe(true)
  })

  it('can be countersigned by another key without being rebuilt', async () => {
    const labKey = PrivateKey.generateED25519()
    const transaction = decode(await prepare(spec).signedBase64())
    const countersigned = decode(
      Buffer.from((await transaction.sign(labKey)).toBytes()).toString('base64'),
    )
    expect(policyKey.publicKey.verifyTransaction(countersigned)).toBe(true)
    expect(labKey.publicKey.verifyTransaction(countersigned)).toBe(true)
  })

  it('gives each payment its own transaction ID', () => {
    expect(prepare(spec).transactionId).not.toBe(prepare(spec).transactionId)
  })
})
