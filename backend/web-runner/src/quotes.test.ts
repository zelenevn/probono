import type { ToolsError } from '@probono/tools'
import { describe, expect, it } from 'vitest'
import type { HttpError } from './errors.ts'
import { createQuoter } from './quotes.ts'

const provider = { account: '0.0.800', status: 'active' as const, endpoint: 'https://gw.example' }

function quoter(payTo = provider.account) {
  const asked: unknown[] = []
  const quote = createQuoter({
    resolve: async (name, namespace) =>
      name === 'gw.providers.probono.eth' && namespace === 'providers' ? provider : null,
    quote: async (endpoint, request) => {
      asked.push({ endpoint: String(endpoint), request })
      return { amount: 12_345n, payTo } as never
    },
  })
  return { quote, asked }
}

describe('createQuoter', () => {
  it('prices one call as the tools do, with the probe request', async () => {
    const { quote, asked } = quoter()
    expect(await quote({ providerName: 'gw.providers.probono.eth', model: 'm-1' })).toEqual({
      providerName: 'gw.providers.probono.eth',
      model: 'm-1',
      unitPrice: '12345',
      payTo: '0.0.800',
      maxOutputTokens: 256,
    })
    expect(asked).toEqual([
      {
        endpoint: 'https://gw.example',
        request: expect.objectContaining({ model: 'm-1', maxTokens: 256 }),
      },
    ])
  })

  it('refuses a malformed body', async () => {
    const { quote } = quoter()
    for (const body of [
      null,
      {},
      { providerName: 'x', model: '' },
      { providerName: 'x', model: 'm', more: 1 },
    ]) {
      const error = await quote(body).catch((caught: unknown) => caught)
      expect((error as HttpError).code).toBe('payload_invalid')
    }
  })

  it('passes the tools refusal through unchanged', async () => {
    const unknown = await quoter()
      .quote({ providerName: 'nobody.providers.probono.eth', model: 'm' })
      .catch((caught: unknown) => caught)
    expect((unknown as ToolsError).reason).toBe('name_unresolved')
    const elsewhere = await quoter('0.0.999')
      .quote({ providerName: 'gw.providers.probono.eth', model: 'm' })
      .catch((caught: unknown) => caught)
    expect((elsewhere as ToolsError).reason).toBe('quote_invalid')
  })
})
