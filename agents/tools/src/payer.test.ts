import { PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk'
import { config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import { PAY_TO, PAYER_ID } from '../test/support/fixtures.ts'
import { sampleQuote } from '../test/support/quotes.ts'
import { ToolsError } from './errors.ts'
import { describePayment, PAYMENT_VALID_SECONDS, singleKeyPaymentSigner } from './payer.ts'

const key = PrivateKey.generateED25519()

describe('singleKeyPaymentSigner', () => {
  it('builds, freezes and signs a USDC transfer for the facilitator fee payer', async () => {
    const signer = singleKeyPaymentSigner({ accountId: PAYER_ID, privateKey: key })
    const payment = await signer.signPayment(sampleQuote())

    const transaction = Transaction.fromBytes(payment.transactionBytes)
    expect(transaction).toBeInstanceOf(TransferTransaction)
    expect(key.publicKey.verifyTransaction(transaction)).toBe(true)
    expect(payment.transactionId).toMatch(
      new RegExp(`^${config.facilitator.feePayer.replaceAll('.', '\\.')}-[0-9]+-[0-9]{9}$`),
    )
    expect(describePayment(payment.transactionBytes)).toMatchObject({
      transactionId: payment.transactionId,
      feePayer: config.facilitator.feePayer,
      validSeconds: PAYMENT_VALID_SECONDS,
      hbarTransfers: [],
      tokenTransfers: [
        { tokenId: config.usdc.tokenId, accountId: PAYER_ID, amount: -10_000n },
        { tokenId: config.usdc.tokenId, accountId: PAY_TO, amount: 10_000n },
      ],
    })
  })

  it('gives every payment a fresh transaction id', async () => {
    const signer = singleKeyPaymentSigner({ accountId: PAYER_ID, privateKey: key })
    const first = await signer.signPayment(sampleQuote())
    const second = await signer.signPayment(sampleQuote())
    expect(second.transactionId).not.toBe(first.transactionId)
  })

  it('refuses a malformed payer account id', () => {
    expect(() => singleKeyPaymentSigner({ accountId: 'alice', privateKey: key })).toThrow(
      ToolsError,
    )
  })
})

describe('describePayment', () => {
  it('refuses bytes that are not a transaction', () => {
    expect(() => describePayment(new Uint8Array([1, 2, 3]))).toThrowError(
      expect.objectContaining({ reason: 'payment_invalid' }),
    )
  })
})
