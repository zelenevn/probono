import { config } from '@probono/shared'
import { decodePaymentSignatureHeader } from '@x402/core/http'
import type { PaymentPayload } from '@x402/core/types'
import { vi } from 'vitest'
import { ToolsError } from '../../src/errors.ts'
import type { PaymentSigner, SignedPayment } from '../../src/payer.ts'
import type { Quote } from '../../src/quote.ts'
import {
  completionBody,
  ENDPOINT,
  paymentRequired,
  paymentRequiredResponse,
  usdcRequirements,
} from './fixtures.ts'

export type PaidRequest = { payload: PaymentPayload; body: string }
export type ProviderReply = Response | 'drop'
export type MirrorReply = Response | 'drop'

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function mirrorTransaction(
  transactionId: string,
  result: string,
  credit: { account: string; amount: number; token_id?: string },
) {
  return {
    transactions: [
      {
        transaction_id: transactionId,
        nonce: 0,
        scheduled: false,
        result,
        name: 'CRYPTOTRANSFER',
        consensus_timestamp: '1796375100.549000000',
        token_transfers: [
          {
            token_id: credit.token_id ?? config.usdc.tokenId,
            account: credit.account,
            amount: credit.amount,
            is_approval: false,
          },
          {
            token_id: credit.token_id ?? config.usdc.tokenId,
            account: '0.0.11700642',
            amount: -credit.amount,
            is_approval: false,
          },
        ],
      },
    ],
    links: { next: null },
  }
}

export const notFound = () => json({ _status: { messages: [{ message: 'Not found' }] } }, 404)

export class FakeWorld {
  readonly paid: PaidRequest[] = []
  readonly unpaid: string[] = []
  readonly mirrorCalls: string[] = []
  readonly sleeps: number[] = []
  readonly redirectModes: (RequestRedirect | undefined)[] = []
  quoteAmount = '10000'
  providerReplies: ((request: PaidRequest) => ProviderReply)[] = []
  defaultProviderReply: (request: PaidRequest) => ProviderReply = () => json(completionBody('2'))
  mirrorReply: (transactionId: string) => MirrorReply = () => notFound()

  get nowMs(): number {
    return Date.now()
  }

  advance(ms: number): void {
    vi.setSystemTime(Date.now() + ms)
  }

  readonly clock = {
    now: () => Date.now(),
    sleep: async (ms: number) => {
      this.sleeps.push(ms)
      this.advance(ms)
    },
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    this.redirectModes.push(init?.redirect)
    if (url.startsWith(config.mirrorNodeUrl)) {
      const transactionId = url.split('/').at(-1) ?? ''
      this.mirrorCalls.push(transactionId)
      const reply = this.mirrorReply(transactionId)
      if (reply === 'drop') throw new TypeError('fetch failed')
      return reply
    }
    if (url !== ENDPOINT) throw new Error(`unexpected URL ${url}`)
    const headers = new Headers(init?.headers)
    const signature = headers.get('PAYMENT-SIGNATURE')
    const body = String(init?.body)
    if (!signature) {
      this.unpaid.push(body)
      return paymentRequiredResponse(
        paymentRequired([usdcRequirements({ amount: this.quoteAmount })]),
      )
    }
    const request = { payload: decodePaymentSignatureHeader(signature), body }
    this.paid.push(request)
    const next = this.providerReplies.shift() ?? this.defaultProviderReply
    const reply = next(request)
    if (reply === 'drop') throw new TypeError('fetch failed')
    return reply
  }) as typeof fetch
}

export class RecordingSigner implements PaymentSigner {
  readonly signed: SignedPayment[] = []
  readonly inner: PaymentSigner

  constructor(inner: PaymentSigner) {
    this.inner = inner
  }

  async signPayment(quote: Quote): Promise<SignedPayment> {
    const payment = await this.inner.signPayment(quote)
    this.signed.push(payment)
    return payment
  }
}

export async function failure(promise: Promise<unknown>): Promise<ToolsError> {
  const error = await promise.catch((caught: unknown) => caught)
  if (error instanceof ToolsError) return error
  throw new Error(`expected a ToolsError, got ${String(error)}`)
}
