import { PrivateKey, PublicKey, Transaction } from '@hiero-ledger/sdk'
import { canonicalBytes, toMirrorTxId } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { GRANT_ACCOUNT, signerMadePayment } from '../test/support/grant-payments.ts'
import { sampleQuote } from '../test/support/quotes.ts'
import { ToolsError } from './errors.ts'
import { type GrantPayerDeps, grantPaymentSigner } from './grant-payer.ts'
import {
  type PaymentDecision,
  type PaymentRequestBody,
  SignerAnswerError,
  type SignerClient,
} from './signer-client.ts'

const policy = PrivateKey.generateED25519()
const lab = PrivateKey.generateED25519()
const GRANT_ID = 'grant-0011223344556677'
const PROVIDER = 'node-1.probono.eth'
const quote = sampleQuote()

type Sent = { body: PaymentRequestBody; signature: string }

let sent: Sent[]
let replies: (() => Promise<PaymentDecision>)[]

beforeEach(() => {
  sent = []
  replies = []
})

async function approval(overrides: Partial<Parameters<typeof signerMadePayment>[0]> = {}) {
  const bytes = await signerMadePayment({
    payTo: quote.payTo,
    amount: quote.amount,
    signers: [policy],
    ...overrides,
  })
  const transactionId = toMirrorTxId(String(Transaction.fromBytes(bytes).transactionId))
  return {
    approved: true as const,
    transactionId,
    transaction: Buffer.from(bytes).toString('base64'),
    lapsesAt: Math.floor(Date.now() / 1000) + 135,
  }
}

const fakeSigner: Pick<SignerClient, 'requestPayment'> = {
  async requestPayment(body, signature) {
    sent.push({ body: structuredClone(body), signature })
    const next = replies.shift()
    if (!next) throw new Error('no reply prepared')
    return next()
  },
}

function deps(overrides: Partial<GrantPayerDeps> = {}): GrantPayerDeps {
  return {
    signer: fakeSigner,
    grant: { grantId: GRANT_ID, accountId: GRANT_ACCOUNT, privateKey: lab },
    provider: PROVIDER,
    providerAccount: quote.payTo,
    model: 'stub-model',
    policyKey: policy.publicKey,
    sleep: async () => {},
    ...overrides,
  }
}

async function failure(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}

describe('grantPaymentSigner', () => {
  it('asks the signer with a signed request built from the quote', async () => {
    replies.push(() => approval())
    await grantPaymentSigner(deps()).signPayment(quote)
    const [request] = sent
    expect(request?.body).toMatchObject({
      grantId: GRANT_ID,
      provider: PROVIDER,
      model: 'stub-model',
      amount: '10000',
      asset: quote.asset,
      payTo: quote.payTo,
      feePayer: quote.feePayer,
    })
    expect(request?.body.requestId).toMatch(/^[a-z0-9-]{4,40}$/)
    expect(Math.abs((request?.body.requestedAt ?? 0) - Date.now() / 1000)).toBeLessThan(5)
    const signature = Buffer.from(request?.signature ?? '', 'hex')
    expect(lab.publicKey.verify(canonicalBytes(request?.body), signature)).toBe(true)
  })

  it('returns the transfer countersigned by the lab key', async () => {
    const reply = await approval()
    replies.push(async () => reply)
    const payment = await grantPaymentSigner(deps()).signPayment(quote)
    expect(payment.transactionId).toBe(reply.transactionId)
    const transaction = Transaction.fromBytes(payment.transactionBytes)
    expect(lab.publicKey.verifyTransaction(transaction)).toBe(true)
    expect(policy.publicKey.verifyTransaction(transaction)).toBe(true)
  })

  it('uses a fresh request ID for every call', async () => {
    replies.push(
      () => approval(),
      () => approval(),
    )
    const payer = grantPaymentSigner(deps())
    await payer.signPayment(quote)
    await payer.signPayment(quote)
    expect(sent[0]?.body.requestId).not.toBe(sent[1]?.body.requestId)
  })

  it('retries an unreachable signer with the same request ID, body and signature', async () => {
    replies.push(
      async () => {
        throw new ToolsError('signer_unreachable', 'connection reset')
      },
      async () => {
        throw new SignerAnswerError(502, 'POST /payments answered 502 decision_not_published')
      },
      () => approval(),
    )
    await grantPaymentSigner(deps()).signPayment(quote)
    expect(sent).toHaveLength(3)
    expect(sent[1]).toEqual(sent[0])
    expect(sent[2]).toEqual(sent[0])
  })

  it('ends with signer_unreachable when every attempt fails to reach the signer', async () => {
    for (let index = 0; index < 3; index += 1) {
      replies.push(async () => {
        throw new ToolsError('signer_unreachable', 'connection refused')
      })
    }
    expect((await failure(grantPaymentSigner(deps()).signPayment(quote))).reason).toBe(
      'signer_unreachable',
    )
    expect(sent).toHaveLength(3)
  })

  it('does not retry a 4xx answer', async () => {
    replies.push(async () => {
      throw new SignerAnswerError(401, 'POST /payments answered 401 unauthorized')
    })
    expect((await failure(grantPaymentSigner(deps()).signPayment(quote))).reason).toBe(
      'signer_error',
    )
    expect(sent).toHaveLength(1)
  })

  it('ends with signer_refused carrying the signer reason', async () => {
    replies.push(async () => ({ approved: false, reason: 'over_budget' }))
    const error = await failure(grantPaymentSigner(deps()).signPayment(quote))
    expect(error.reason).toBe('signer_refused')
    expect(error.detail).toBe('over_budget')
  })

  it('refuses to countersign an approval that fails the checks', async () => {
    replies.push(() => approval({ payTo: '0.0.9999999' }))
    expect((await failure(grantPaymentSigner(deps()).signPayment(quote))).reason).toBe(
      'transfer_mismatch',
    )
  })

  it('refuses an approval whose transaction ID is not the one in the bytes', async () => {
    const reply = await approval()
    replies.push(async () => ({ ...reply, transactionId: '0.0.7162784-1796375473-285836711' }))
    expect((await failure(grantPaymentSigner(deps()).signPayment(quote))).reason).toBe(
      'payment_invalid',
    )
  })

  it('checks against the configured policy key, not any key that signed', async () => {
    const other = PublicKey.fromStringED25519(PrivateKey.generateED25519().publicKey.toStringRaw())
    replies.push(() => approval())
    expect(
      (await failure(grantPaymentSigner(deps({ policyKey: other })).signPayment(quote))).reason,
    ).toBe('policy_signature_missing')
  })

  it('refuses a quote that is not USDC on Hedera testnet before asking the signer', async () => {
    const error = await failure(
      grantPaymentSigner(deps()).signPayment(sampleQuote({ asset: '0.0.1234' })),
    )
    expect(error.reason).toBe('quote_invalid')
    expect(sent).toEqual([])
  })

  it('refuses a quote whose payee is not the account the provider name resolves to', async () => {
    const error = await failure(
      grantPaymentSigner(deps({ providerAccount: '0.0.11718399' })).signPayment(quote),
    )
    expect(error.reason).toBe('quote_invalid')
    expect(sent).toEqual([])
  })

  it('stops when cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    replies.push(() => approval())
    await expect(
      grantPaymentSigner(deps({ signal: controller.signal })).signPayment(quote),
    ).rejects.toThrow()
    expect(sent).toEqual([])
  })
})
