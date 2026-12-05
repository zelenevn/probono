import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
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
    expect(error.amount).toBeUndefined()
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

  it.each([202, 408, 425, 429])('retries HTTP %i with the same payment', async (status) => {
    world.providerReplies = [() => json({ error: 'slow down' }, status)]
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.answer).toBe('2')
    expect(transactionOf(1)).toBe(transactionOf(0))
    expect(signer.signed).toHaveLength(1)
    expect(world.mirrorCalls).toHaveLength(0)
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
    expect(error.amount).toBe(10_000n)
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

  it('fails with payment_expired once the window passed unseen, building one payment', async () => {
    world.defaultProviderReply = () => 'drop'
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('payment_expired')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(error.amount).toBe(10_000n)
    expect(signer.signed).toHaveLength(1)
    expect(world.unpaid).toHaveLength(1)
    const validStartMs = Number(error.transactionId?.split('-')[1]) * 1000
    expect(world.nowMs).toBeGreaterThanOrEqual(validStartMs + 120_000 + 15_000)
    expect(world.nowMs).toBeLessThan(validStartMs + 120_000 + 15_000 + 5_000)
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

  it('retries a 409 with the same payment, as the gateway answers one still in flight', async () => {
    world.providerReplies = [
      () =>
        json(
          {
            error: {
              message: 'this payment was already presented',
              type: 'invalid_request_error',
              code: 'payment_replayed',
            },
          },
          409,
        ),
    ]
    const result = await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(result.answer).toBe('2')
    expect(transactionOf(1)).toBe(transactionOf(0))
    expect(signer.signed).toHaveLength(1)
  })

  it('waits for the Mirror Node after a 409 on every attempt instead of failing at once', async () => {
    world.defaultProviderReply = () =>
      json(
        { error: { message: 'this payment was already presented', code: 'payment_replayed' } },
        409,
      )
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('paid_but_no_answer')
    expect(error.detail).toContain('payment_replayed')
    expect(world.paid).toHaveLength(2)
    expect(signer.signed).toHaveLength(1)
  })

  it('ends with payment_expired after a 409 on every attempt when the payment never lands', async () => {
    world.defaultProviderReply = () =>
      json(
        { error: { message: 'this payment was already presented', code: 'payment_replayed' } },
        409,
      )
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('payment_expired')
    expect(error.detail).toContain('payment_replayed')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(signer.signed).toHaveLength(1)
    expect(world.unpaid).toHaveLength(1)
    const validStartMs = Number(error.transactionId?.split('-')[1]) * 1000
    expect(world.nowMs).toBeGreaterThanOrEqual(validStartMs + 120_000 + 15_000)
  })

  it('names the code and message of an OpenAI-shaped error from the provider', async () => {
    world.defaultProviderReply = () =>
      json(
        {
          error: {
            message: 'request body is not valid',
            type: 'invalid_request_error',
            code: 'invalid_request',
          },
        },
        400,
      )
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('payment_failed')
    expect(error.detail).toContain('HTTP 400: invalid_request: request body is not valid')
  })

  it.each([400, 402])(
    'fails at once with payment_failed and the provider reason on HTTP %i unseen by the Mirror Node',
    async (status) => {
      world.defaultProviderReply = () => json({ error: 'invalid_exact_hedera_payload' }, status)
      const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
      expect(error.reason).toBe('payment_failed')
      expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
      expect(error.detail).toContain('invalid_exact_hedera_payload')
      expect(world.paid).toHaveLength(1)
      expect(world.mirrorCalls).toHaveLength(1)
      expect(world.sleeps).toEqual([])
    },
  )

  it('checks the Mirror Node once on a 4xx and reports a settled payment', async () => {
    world.defaultProviderReply = () => json({ error: 'bad request' }, 400)
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('paid_but_no_answer')
    expect(world.paid).toHaveLength(1)
    expect(world.mirrorCalls).toHaveLength(1)
  })

  it('treats a redirect of the paid request as a provider error and does not follow it', async () => {
    world.defaultProviderReply = () =>
      new Response(null, { status: 307, headers: { location: 'http://elsewhere.test/' } })
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('payment_failed')
    expect(error.detail).toContain('307')
    expect(world.paid).toHaveLength(1)
  })

  it('asks fetch to refuse redirects on every request', async () => {
    world.providerReplies = [() => 'drop']
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    await paidCall(ENDPOINT, sampleRequest, signer, options())
    expect(world.redirectModes.length).toBeGreaterThan(2)
    expect(world.redirectModes.every((mode) => mode === 'manual')).toBe(true)
  })

  it('surfaces a caller abort after signing with the transaction id', async () => {
    const controller = new AbortController()
    world.providerReplies = [
      () => {
        controller.abort()
        return 'drop'
      },
    ]
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ signal: controller.signal })),
    )
    expect(error.reason).toBe('aborted')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(signer.signed).toHaveLength(1)
  })

  it.each([
    ['fails', () => 'drop' as const],
    ['returns HTTP 500', () => json({}, 500)],
    ['returns a body that is not JSON', () => new Response('<html>', { status: 200 })],
    ['returns no transactions', () => json({ transactions: [] })],
    ['returns 404 with an empty object', () => json({}, 404)],
    [
      'returns 404 with another message',
      () => json({ _status: { messages: [{ message: 'Gone' }] } }, 404),
    ],
    ['returns 404 that is not JSON', () => new Response('<html>', { status: 404 })],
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
    ['a fractional amount', { account: PAY_TO, amount: 1.5 }],
    ['an amount that is not a number', { account: PAY_TO, amount: 'abc' as unknown as number }],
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

describe('paidCall when the final state is unknown', () => {
  async function onlyRecord() {
    const files = await readdir(recordsDir)
    expect(files).toHaveLength(1)
    return JSON.parse(await readFile(join(recordsDir, files[0] ?? ''), 'utf8'))
  }

  it('keeps polling through Mirror Node errors until the window and grace have passed', async () => {
    world.defaultProviderReply = () => 'drop'
    world.mirrorReply = () => json({ _status: { messages: [{ message: 'busy' }] } }, 503)
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('mirror_error')
    const transactionId = signer.signed[0]?.transactionId
    expect(error.transactionId).toBe(transactionId)
    const validStartMs = Number(transactionId?.split('-')[1]) * 1000
    expect(world.nowMs).toBeGreaterThanOrEqual(validStartMs + 135_000)
    expect(world.mirrorCalls.length).toBeGreaterThan(10)
    const record = await onlyRecord()
    expect(record).toMatchObject({
      transactionId,
      outcome: 'unknown',
      answer: null,
      resHash: null,
      reqHash: reqHash(sampleRequest),
    })
    expect(record.providerReason).toContain('fetch failed')
    expect(record.mirrorError).toContain('503')
  })

  it('reports a payment that shows up after temporary Mirror Node errors', async () => {
    world.defaultProviderReply = () => json({ error: 'model crashed' }, 500)
    let lookups = 0
    world.mirrorReply = (id) => {
      lookups += 1
      return lookups < 3
        ? json({}, 503)
        : json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    }
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('paid_but_no_answer')
    expect(signer.signed).toHaveLength(1)
  })

  it('records unknown when the single Mirror Node check after a refusal fails', async () => {
    world.defaultProviderReply = () => json({ error: 'bad_payload' }, 400)
    world.mirrorReply = () => json({}, 500)
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options()))
    expect(error.reason).toBe('mirror_error')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(world.mirrorCalls).toHaveLength(1)
    const record = await onlyRecord()
    expect(record.outcome).toBe('unknown')
    expect(record.providerReason).toContain('bad_payload')
    expect(record.mirrorError).toContain('500')
  })
})

describe('paidCall errors after signing', () => {
  it('carries the transaction id when the signed bytes are not a transaction', async () => {
    const transactionId = `${config.facilitator.feePayer}-1796375000-000000001`
    const broken: PaymentSigner = {
      signPayment: async () => ({ transactionBytes: new Uint8Array([1, 2, 3]), transactionId }),
    }
    const error = await failure(paidCall(ENDPOINT, sampleRequest, broken, options()))
    expect(error.reason).toBe('payment_invalid')
    expect(error.transactionId).toBe(transactionId)
    expect(world.paid).toHaveLength(0)
  })

  it('wraps an unexpected failure with the transaction id', async () => {
    world.providerReplies = [() => 'drop']
    const clock = {
      now: () => Date.now(),
      sleep: async () => {
        throw new Error('clock broke')
      },
    }
    const error = await failure(paidCall(ENDPOINT, sampleRequest, signer, options({ clock })))
    expect(error.reason).toBe('unexpected_error')
    expect(error.transactionId).toBe(signer.signed[0]?.transactionId)
    expect(error.detail).toContain('clock broke')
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
      reqHash: result.reqHash,
      resHash: result.resHash,
      amount: '10000',
      asset: config.usdc.tokenId,
      payTo: PAY_TO,
    })
    expect(result.reqHash).toBe(reqHash(sampleRequest))
    expect(result.resHash).toBe(resHash('2'))
    expect(record.outcome).toBe('answered')
    expect(new Date(record.paidAt).getTime()).toBe(world.nowMs)
    expect(result.recordPath).toBe(join(recordsDir, files[0] ?? ''))
  })

  it('saves a record when the call ends in paid_but_no_answer', async () => {
    world.defaultProviderReply = () => json({}, 500)
    world.mirrorReply = (id) =>
      json(mirrorTransaction(id, 'SUCCESS', { account: PAY_TO, amount: 10_000 }))
    const error = await failure(
      paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })),
    )
    expect(error.reason).toBe('paid_but_no_answer')
    const files = await readdir(recordsDir)
    expect(files).toEqual([`${error.transactionId}.json`])
    const record = JSON.parse(await readFile(join(recordsDir, files[0] ?? ''), 'utf8'))
    expect(record).toMatchObject({
      transactionId: error.transactionId,
      outcome: 'paid_but_no_answer',
      request: sampleRequest,
      answer: null,
      reqHash: reqHash(sampleRequest),
      resHash: null,
      amount: '10000',
    })
  })

  it('saves nothing when the payment expired unseen', async () => {
    world.defaultProviderReply = () => 'drop'
    await failure(paidCall(ENDPOINT, sampleRequest, signer, options({ maxAttempts: 2 })))
    expect(await readdir(recordsDir)).toEqual([])
  })

  it('returns the answer with a record_failed warning when the record cannot be saved', async () => {
    const blocker = join(recordsDir, 'not-a-directory')
    await writeFile(blocker, 'x')
    const result = await paidCall(
      ENDPOINT,
      sampleRequest,
      signer,
      options({ recordsDir: join(blocker, 'records') }),
    )
    expect(result.answer).toBe('2')
    expect(result.recordPath).toBeUndefined()
    expect(result.warning?.reason).toBe('record_failed')
    expect(result.warning?.transactionId).toBe(result.transactionId)
  })
})
