import { config, type InferenceRequest } from '@probono/shared'
import { encodePaymentRequiredHeader } from '@x402/core/http'
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types'

export const ENDPOINT = 'http://provider.test/v1/inference'
export const PAY_TO = '0.0.11718303'
export const PAYER_ID = '0.0.11700642'

export function standInNames(path: string): Record<string, string> {
  return {
    PROBONO_NAME_SOURCE: 'file',
    PROBONO_NAME_DIRECTORY: path,
    REQUEST_FEED_TOPIC_ID: '0.0.9001',
    RECEIPT_LOG_TOPIC_ID: '0.0.9002',
  }
}

export const sampleRequest: InferenceRequest = {
  model: 'stub-model',
  template: 'chatml',
  messages: [{ role: 'user', content: 'Name one prime number.' }],
  seed: 7,
  temperature: 0,
  maxTokens: 64,
}

export function usdcRequirements(
  overrides: Partial<PaymentRequirements> = {},
): PaymentRequirements {
  return {
    scheme: 'exact',
    network: 'hedera:testnet',
    asset: config.usdc.tokenId,
    amount: '10000',
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: { feePayer: config.facilitator.feePayer },
    ...overrides,
  }
}

export function paymentRequired(accepts: PaymentRequirements[]): PaymentRequired {
  return {
    x402Version: 2,
    resource: { url: ENDPOINT, description: 'inference', mimeType: 'application/json' },
    accepts,
  }
}

export function paymentRequiredResponse(body: PaymentRequired): Response {
  return new Response(JSON.stringify({}), {
    status: 402,
    headers: {
      'content-type': 'application/json',
      'PAYMENT-REQUIRED': encodePaymentRequiredHeader(body),
    },
  })
}

export function completionBody(content: string) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    model: sampleRequest.model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
  }
}
