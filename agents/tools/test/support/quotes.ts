import { config } from '@probono/shared'
import type { Quote } from '../../src/quote.ts'
import { ENDPOINT, PAY_TO, paymentRequired, usdcRequirements } from './fixtures.ts'

export function sampleQuote(overrides: Partial<Quote> = {}): Quote {
  const requirements = usdcRequirements()
  return {
    endpoint: ENDPOINT,
    network: 'hedera:testnet',
    asset: config.usdc.tokenId,
    amount: 10_000n,
    payTo: PAY_TO,
    feePayer: config.facilitator.feePayer,
    maxTimeoutSeconds: 60,
    paymentRequired: paymentRequired([requirements]),
    requirements,
    ...overrides,
  }
}
