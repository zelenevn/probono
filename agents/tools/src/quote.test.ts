import { canonicalRequest, config } from '@probono/shared'
import { describe, expect, it } from 'vitest'
import {
  ENDPOINT,
  PAY_TO,
  paymentRequired,
  paymentRequiredResponse,
  sampleRequest,
  usdcRequirements,
} from '../test/support/fixtures.ts'
import { ToolsError } from './errors.ts'
import { quoteProvider } from './quote.ts'

function respondWith(response: Response) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return response
  }
  return { fetchImpl: fetchImpl as typeof fetch, calls }
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ToolsError) return error.reason
    throw error
  }
  throw new Error('expected a ToolsError')
}

describe('quoteProvider', () => {
  it('posts the canonical request and returns the USDC testnet quote', async () => {
    const { fetchImpl, calls } = respondWith(
      paymentRequiredResponse(paymentRequired([usdcRequirements()])),
    )
    const quote = await quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(ENDPOINT)
    expect(calls[0]?.init?.method).toBe('POST')
    expect(calls[0]?.init?.body).toBe(canonicalRequest(sampleRequest))
    expect(quote).toMatchObject({
      endpoint: ENDPOINT,
      network: 'hedera:testnet',
      asset: config.usdc.tokenId,
      amount: 10_000n,
      payTo: PAY_TO,
      feePayer: config.facilitator.feePayer,
      maxTimeoutSeconds: 60,
    })
  })

  it('picks the exact USDC testnet entry among several', async () => {
    const accepts = [
      usdcRequirements({ scheme: 'upto', amount: '1' }),
      usdcRequirements({ asset: '0.0.0', amount: '2' }),
      usdcRequirements({ network: 'hedera:mainnet', amount: '3' }),
      usdcRequirements({ amount: '25000' }),
    ]
    const { fetchImpl } = respondWith(paymentRequiredResponse(paymentRequired(accepts)))
    const quote = await quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl })
    expect(quote.amount).toBe(25_000n)
  })

  it('refuses a quote that is only on another network', async () => {
    const { fetchImpl } = respondWith(
      paymentRequiredResponse(paymentRequired([usdcRequirements({ network: 'hedera:mainnet' })])),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'network_not_allowed',
    )
  })

  it('refuses a quote that is only in another asset', async () => {
    const { fetchImpl } = respondWith(
      paymentRequiredResponse(paymentRequired([usdcRequirements({ asset: '0.0.0' })])),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'asset_not_allowed',
    )
  })

  it('refuses a quote with no exact scheme', async () => {
    const { fetchImpl } = respondWith(
      paymentRequiredResponse(paymentRequired([usdcRequirements({ scheme: 'upto' })])),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'quote_invalid',
    )
  })

  it.each([
    ['a zero amount', { amount: '0' }],
    ['a negative amount', { amount: '-5' }],
    ['a fractional amount', { amount: '1.5' }],
    ['an amount with a leading zero', { amount: '010' }],
    ['a malformed payTo', { payTo: 'alice' }],
    ['a missing fee payer', { extra: {} }],
    ['a fee payer that is not the facilitator', { extra: { feePayer: '0.0.999' } }],
    ['a zero time limit', { maxTimeoutSeconds: 0 }],
    [
      'the transferExecutor method',
      { extra: { feePayer: config.facilitator.feePayer, assetTransferMethod: 'transferExecutor' } },
    ],
    ['a fractional time limit', { maxTimeoutSeconds: 1.5 }],
  ])('refuses %s', async (_label, overrides) => {
    const { fetchImpl } = respondWith(
      paymentRequiredResponse(paymentRequired([usdcRequirements(overrides)])),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'quote_invalid',
    )
  })

  it('accepts the cryptoTransfer method when it is named', async () => {
    const extra = { feePayer: config.facilitator.feePayer, assetTransferMethod: 'cryptoTransfer' }
    const { fetchImpl } = respondWith(
      paymentRequiredResponse(paymentRequired([usdcRequirements({ extra })])),
    )
    const quote = await quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl })
    expect(quote.amount).toBe(10_000n)
  })

  it('refuses x402 version 1', async () => {
    const { fetchImpl } = respondWith(
      paymentRequiredResponse({ ...paymentRequired([usdcRequirements()]), x402Version: 1 }),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'quote_invalid',
    )
  })

  it('refuses a 402 without a PAYMENT-REQUIRED header', async () => {
    const { fetchImpl } = respondWith(new Response('{}', { status: 402 }))
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'quote_invalid',
    )
  })

  it('refuses a PAYMENT-REQUIRED header that is not Base64 JSON', async () => {
    const { fetchImpl } = respondWith(
      new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': '%%%' } }),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'quote_invalid',
    )
  })

  it('reports a provider that answers without asking for payment', async () => {
    const { fetchImpl } = respondWith(new Response('{}', { status: 200 }))
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'provider_error',
    )
  })

  it('reports a redirect as a provider error', async () => {
    const { fetchImpl, calls } = respondWith(
      new Response(null, { status: 302, headers: { location: 'http://elsewhere.test/' } }),
    )
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'provider_error',
    )
    expect(calls[0]?.init?.redirect).toBe('manual')
  })

  it('reports a provider error status', async () => {
    const { fetchImpl } = respondWith(new Response('boom', { status: 503 }))
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'provider_error',
    )
  })

  it('reports a provider that cannot be reached', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    expect(await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl }))).toBe(
      'provider_unreachable',
    )
  })

  it('times out a provider that does not answer', async () => {
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })) as typeof fetch
    expect(
      await reasonOf(quoteProvider(ENDPOINT, sampleRequest, { fetch: fetchImpl, timeoutMs: 20 })),
    ).toBe('provider_unreachable')
  })

  it('refuses an invalid request before calling the provider', async () => {
    const { fetchImpl, calls } = respondWith(new Response('{}', { status: 402 }))
    const invalid = { ...sampleRequest, temperature: 0.7 } as unknown as typeof sampleRequest
    expect(await reasonOf(quoteProvider(ENDPOINT, invalid, { fetch: fetchImpl }))).toBe(
      'request_invalid',
    )
    expect(calls).toHaveLength(0)
  })

  it.each(['ftp://provider.test/x', 'not a url', 'http://user:pw@provider.test/x'])(
    'refuses the endpoint %s',
    async (endpoint) => {
      const { fetchImpl, calls } = respondWith(new Response('{}', { status: 402 }))
      expect(await reasonOf(quoteProvider(endpoint, sampleRequest, { fetch: fetchImpl }))).toBe(
        'endpoint_invalid',
      )
      expect(calls).toHaveLength(0)
    },
  )
})
