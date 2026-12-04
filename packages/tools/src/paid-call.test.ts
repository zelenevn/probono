import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config, reqHash, resHash } from '@probono/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  completionBody,
  ENDPOINT,
  PAY_TO,
  PAYER_ID,
  sampleRequest,
} from '../test/support/fixtures.ts'
import { FakeWorld, json, mirrorTransaction, RecordingSigner } from '../test/support/world.ts'
import { ToolsError } from './errors.ts'
import { type PaidCallOptions, paidCall } from './paid-call.ts'
import { type PaymentSigner, singleKeyPaymentSigner } from './payer.ts'

const key = PrivateKey.generateED25519()

let world: FakeWorld
let signer: RecordingSigner
let recordsDir: string

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  world = new FakeWorld()
  signer = new RecordingSigner(singleKeyPaymentSigner({ accountId: PAYER_ID, privateKey: key }))
  recordsDir = await mkdtemp(join(tmpdir(), 'probono-records-'))
})

function options(overrides: Partial<PaidCallOptions> = {}): PaidCallOptions {
  return {
    maxAmount: 50_000n,
    fetch: world.fetch,
    clock: world.clock,
    recordsDir,
    retryDelayMs: 1_000,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

async function failure(promise: Promise<unknown>): Promise<ToolsError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ToolsError) return error
    throw error
  }
  throw new Error('expected a ToolsError')
}

function transactionOf(index: number): string | undefined {
  return world.paid[index]?.payload.payload.transaction as string | undefined
}

describe('paidCall, one paid call', () => {
  it('quotes, pays once and returns the answer with its proof', async () => {
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())

    expect(signer.signed).toHaveLength(1)
    const transactionId = signer.signed[0]?.transactionId ?? ''
    expect(result).toMatchObject({
      answer: '2',
      transactionId,
      hashscanUrl: `https://hashscan.io/testnet/transaction/${transactionId}`,
      amount: 10_000n,
      asset: config.usdc.tokenId,
      payTo: PAY_TO,
      endpoint: ENDPOINT,
      reqHash: reqHash(sampleRequest),
      resHash: resHash('2'),
      usage: { promptTokens: 12, completionTokens: 3 },
    })
  })

  it('sends the payment as an x402 v2 PAYMENT-SIGNATURE for the quoted entry', async () => {
    await paidCall(ENDPOINT, sampleRequest, signer, options())
    const [request] = world.paid
    const bytes = signer.signed[0]?.transactionBytes ?? new Uint8Array()
    expect(request?.payload).toMatchObject({
      x402Version: 2,
      accepted: { scheme: 'exact', network: 'hedera:testnet', asset: config.usdc.tokenId },
      resource: { url: ENDPOINT },
      payload: { transaction: Buffer.from(bytes).toString('base64') },
    })
    expect(request?.body).toBe(world.unpaid[0])
  })

  it('keeps the answer text exactly as returned', async () => {
    const answer = '  two\n'
    world.defaultProviderReply = () => json(completionBody(answer))
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.answer).toBe(answer)
    expect(result.resHash).toBe(resHash(answer))
  })
})

describe('paidCall refusals before signing', () => {
  it('refuses a quote above maxAmount', async () => {
    world.quoteAmount = '50001'
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('over_max_amount')
    expect(signer.signed).toHaveLength(0)
    expect(world.paid).toHaveLength(0)
  })

  it('accepts a quote equal to maxAmount', async () => {
    world.quoteAmount = '50000'
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.amount).toBe(50_000n)
  })

  it.each([
    ['missing', undefined],
    ['a number', 5 as unknown as bigint],
    ['negative', -1n],
  ])('refuses a maxAmount that is %s', async (_label, maxAmount) => {
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAmount: maxAmount as bigint })),
    )
    expect(error.reason).toBe('request_invalid')
    expect(world.unpaid).toHaveLength(0)
  })

  it('refuses a quote in another asset without signing', async () => {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await world.fetch(input, init)
      const header = response.headers.get('PAYMENT-REQUIRED') ?? ''
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
      decoded.accepts[0].asset = '0.0.0'
      return new Response('{}', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(decoded)).toString('base64') },
      })
    }) as typeof fetch
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ fetch: fetchImpl })),
    )
    expect(error.reason).toBe('asset_not_allowed')
    expect(signer.signed).toHaveLength(0)
  })

  it.each([
    ['another payee', { payTo: '0.0.999' }],
    ['another amount', { amount: 20_000n }],
    ['another fee payer', { feePayer: '0.0.999' }],
  ])('refuses a signed payment to %s and sends nothing', async (_label, change) => {
    const honest = singleKeyPaymentSigner({ accountId: PAYER_ID, privateKey: key })
    const skewed: PaymentSigner = {
      signPayment: (quote) => honest.signPayment({ ...quote, ...change }),
    }
    const error = await failure(paidCall(ENDPOINT, sampleRequest, skewed, options()))
    expect(error.reason).toBe('payment_invalid')
    expect(world.paid).toHaveLength(0)
  })

  it('refuses a payment whose reported transaction id is not the one in the bytes', async () => {
    const honest = singleKeyPaymentSigner({ accountId: PAYER_ID, privateKey: key })
    const lying: PaymentSigner = {
      signPayment: async (quote) => ({
        ...(await honest.signPayment(quote)),
        transactionId: `${config.facilitator.feePayer}-1796375000-000000001`,
      }),
    }
    const error = await failure(paidCall(ENDPOINT, sampleRequest, lying, options()))
    expect(error.reason).toBe('payment_invalid')
    expect(world.paid).toHaveLength(0)
  })

  it('refuses a payment with too little of its validity window left', async () => {
    const slow: PaymentSigner = {
      signPayment: async (quote) => {
        const payment = await signer.signPayment(quote)
        world.advance(100_000)
        return payment
      },
    }
    const error = await failure(paidCall(ENDPOINT, sampleRequest, slow, options()))
    expect(error.reason).toBe('payment_invalid')
    expect(world.paid).toHaveLength(0)
  })
})

describe('paidCall retries', () => {
  it('retries a dropped connection with the same payment', async () => {
    world.providerReplies = [() => 'drop']
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.answer).toBe('2')
    expect(world.paid).toHaveLength(2)
    expect(transactionOf(1)).toBe(transactionOf(0))
    expect(signer.signed).toHaveLength(1)
  })

  it.each([500, 502, 503])('retries HTTP %i with the same payment', async (status) => {
    world.providerReplies = [() => json({ error: 'busy' }, status)]
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(transactionOf(1)).toBe(transactionOf(0))
    expect(signer.signed).toHaveLength(1)
  })

  it('retries a 200 whose body is not a chat completion', async () => {
    world.providerReplies = [() => json({ choices: [] })]
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.answer).toBe('2')
    expect(signer.signed).toHaveLength(1)
  })

  it('ends with paid_but_no_answer when the payment settled but no answer came', async () => {
    world.defaultProviderReply = () => json({ error: 'model crashed' }, 500)
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 3 })),
    )
    expect(error.reason).toBe('paid_but_no_answer')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(world.paid).toHaveLength(3)
    expect(signer.signed).toHaveLength(1)
  })

  it('waits for the Mirror Node to show a settled payment before giving up', async () => {
    world.defaultProviderReply = () => json({ error: 'model crashed' }, 500)
    let lookups = 0
    world.mirrorReply = (id) => {
      lookups += 1
      return lookups < 3
        ? json({ _status: { messages: [{ message: 'Not found' }] } }, 404)
        : json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    }
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('paid_but_no_answer')
    expect(signer.signed).toHaveLength(1)
  })

  it('builds a new payment only after the first one is proven dead', async () => {
    world.providerReplies = [() => 'drop', () => 'drop']
    const result = await paidCall(
      ENDPOINT,
      sampleRequest,
      signer,
      options({ maxAttempts: 2, maxPayments: 2 }),
    )
    expect(signer.signed).toHaveLength(2)
    const [first, second] = signer.signed
    expect(second?.transactionId).not.toBe(first?.transactionId)
    expect(result.transactionId).toBe(second?.transactionId)
    expect(world.mirrorCalls.every((id) => id === first?.transactionId)).toBe(true)
    const firstWindowEnd = Number(first?.transactionId.split('-')[1]) * 1000 + 120_000
    const signedSecondAt = Number(second?.transactionId.split('-')[1]) * 1000
    expect(signedSecondAt).toBeGreaterThan(firstWindowEnd)
    expect(world.unpaid).toHaveLength(2)
  })

  it('ends with payment_expired when every payment died', async () => {
    world.defaultProviderReply = () => 'drop'
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2, maxPayments: 2 })),
    )
    expect(error.reason).toBe('payment_expired')
    expect(error.transactionId).toBe(signer.signed[1]?.transactionId)
    expect(signer.signed).toHaveLength(2)
  })

  it('ends with payment_failed when the payment reached consensus but failed', async () => {
    world.defaultProviderReply = () => json({ error: 'settle failed' }, 402)
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'INSUFFICIENT_TOKEN_BALANCE', { account: PAY_TO, amount: 10_000 }))
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('payment_failed')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(world.paid).toHaveLength(1)
    expect(signer.signed).toHaveLength(1)
  })

  it('does not retry a 4xx answer to a paid request', async () => {
    world.defaultProviderReply = () => json({ error: 'bad request' }, 400)
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('paid_but_no_answer')
    expect(world.paid).toHaveLength(1)
  })

  it.each([
    ['fails', () => 'drop' as const],
    ['returns HTTP 500', () => json({}, 500)],
    ['returns a body that is not JSON', () => new Response('<html>', { status: 200 })],
    ['returns no transactions', () => json({ transactions: [] })],
    [
      'returns another transaction',
      () =>
        json(
          mirrorTransaction(`${config.facilitator.feePayer}-1-000000001`, 'SUCCESS', {
            account: PAY_TO,
            amount: 10_000,
          }),
        ),
    ],
  ])('treats a Mirror Node that %s as an error, never as not found', async (_label, reply) => {
    world.defaultProviderReply = () => 'drop'
    world.mirrorReply = reply
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('mirror_error')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(signer.signed).toHaveLength(1)
  })

  it.each([
    ['another payee', { account: '0.0.999', amount: 10_000 }],
    ['another amount', { account: PAY_TO, amount: 1 }],
    ['another token', { account: PAY_TO, amount: 10_000, token_id: '0.0.123' }],
  ])('treats a SUCCESS that credits %s as a Mirror Node mismatch', async (_label, credit) => {
    world.defaultProviderReply = () => 'drop'
    world.mirrorReply = (id) => json(mirrorTransaction(id, 'SUCCESS', credit))
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('mirror_error')
    expect(signer.signed).toHaveLength(1)
  })
})

describe('paidCall records', () => {
  it('saves one record per paid call whose hashes match the shared functions', async () => {
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    const files = await readdir(recordsDir)
    expect(files).toEqual([`${result.transactionId}.json`])
    const record = JSON.parse(await readFile(join(recordsDir, files[0] ?? ''), 'utf8'))
    expect(record).toMatchObject({
      transactionId: result.transactionId,
      endpoint: ENDPOINT,
      request: sampleRequest,
      answer: '2',
      reqHash: reqHash(record.request),
      resHash: resHash(record.answer),
      amount: '10000',
      asset: config.usdc.tokenId,
      payTo: PAY_TO,
    })
    expect(new Date(record.paidAt).getTime()).toBe(world.nowMs)
    expect(result.recordPath).toBe(join(recordsDir, files[0] ?? ''))
  })

  it('saves nothing when no answer came', async () => {
    world.defaultProviderReply = () => json({}, 500)
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    await failure(paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })))
    expect(await readdir(recordsDir)).toEqual([])
  })
})
