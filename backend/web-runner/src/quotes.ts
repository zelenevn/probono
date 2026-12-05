import { livePrice, type NameResolver, PRICE_PROBE_MAX_TOKENS } from '@probono/tools'
import { exactFields, payloadInvalid } from './errors.ts'

export type QuoteFn = NonNullable<Parameters<typeof livePrice>[2]['quote']>

export type QuoteAnswer = {
  providerName: string
  model: string
  unitPrice: string
  payTo: string
  maxOutputTokens: number
}

export type QuoterDeps = { resolve: NameResolver; quote?: QuoteFn }

const MAX_NAME_LENGTH = 255
const MAX_MODEL_LENGTH = 200

export function textField(body: Record<string, unknown>, field: string, maxLength: number): string {
  const value = body[field]
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw payloadInvalid(`${field} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

export function providerAndModel(body: Record<string, unknown>) {
  return {
    providerName: textField(body, 'providerName', MAX_NAME_LENGTH),
    model: textField(body, 'model', MAX_MODEL_LENGTH),
  }
}

export function createQuoter(deps: QuoterDeps): (body: unknown) => Promise<QuoteAnswer> {
  return async (body) => {
    const { providerName, model } = providerAndModel(exactFields(body, ['providerName', 'model']))
    const price = await livePrice(providerName, model, deps)
    return {
      providerName,
      model,
      unitPrice: price.unitPrice.toString(),
      payTo: price.account,
      maxOutputTokens: PRICE_PROBE_MAX_TOKENS,
    }
  }
}
