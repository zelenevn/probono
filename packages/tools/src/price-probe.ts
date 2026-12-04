import type { InferenceRequest } from '@probono/shared'
import { ToolsError } from './errors.ts'
import type { NameResolver, ResolvedName } from './names.ts'
import { type Quote, quoteProvider } from './quote.ts'

export const PRICE_PROBE_MAX_TOKENS = 256
export const PRICE_PROBE_TEMPLATE = 'chatml'

export type QuoteFn = (endpoint: string | URL, request: InferenceRequest) => Promise<Quote>

export type LivePriceDeps = { resolve: NameResolver; quote?: QuoteFn }

export type LivePrice = { unitPrice: bigint; account: string; endpoint: string }

export function priceProbe(model: string): InferenceRequest {
  return {
    model,
    template: PRICE_PROBE_TEMPLATE,
    messages: [{ role: 'user', content: 'price' }],
    seed: 0,
    temperature: 0,
    maxTokens: PRICE_PROBE_MAX_TOKENS,
  }
}

export function assertActive(name: string, resolved: ResolvedName): void {
  if (resolved.status !== 'active') {
    throw new ToolsError('provider_not_active', `${name} has status ${resolved.status}`)
  }
}

export async function livePrice(
  provider: string,
  model: string,
  deps: LivePriceDeps,
): Promise<LivePrice> {
  const resolved = await deps.resolve(provider)
  if (!resolved) throw new ToolsError('name_unresolved', `${provider} does not resolve`)
  assertActive(provider, resolved)
  if (!resolved.endpoint) {
    throw new ToolsError('name_unresolved', `${provider} names no endpoint to quote`)
  }
  const quote = await (deps.quote ?? quoteProvider)(resolved.endpoint, priceProbe(model))
  if (quote.payTo !== resolved.account) {
    throw new ToolsError(
      'quote_invalid',
      `${provider} quotes payment to ${quote.payTo}, but resolves to ${resolved.account}`,
    )
  }
  return { unitPrice: quote.amount, account: resolved.account, endpoint: resolved.endpoint }
}
