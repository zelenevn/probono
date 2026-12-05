import { describe, expect, it } from 'vitest'
import { mandateDocument, namesDocument, pricesDocument } from './documents.ts'

describe('pricesDocument', () => {
  it('gives the model one USDC price, as one tier, as the gateway reads its price file', () => {
    expect(pricesDocument({ model: 'llama3.2:3b', units: 1000n, maxOutputTokens: 256 })).toEqual({
      models: { 'llama3.2:3b': [{ max_output_tokens: 256, amount: '1000' }] },
    })
  })

  it('refuses a price of zero', () => {
    expect(() => pricesDocument({ model: 'm', units: 0n, maxOutputTokens: 256 })).toThrow(/price/)
  })
})

describe('namesDocument', () => {
  const parties = {
    lab: { name: 'lab.local.probono.eth', account: '0.0.11' },
    donor: { name: 'donor.local.probono.eth', account: '0.0.12' },
    provider: { name: 'provider.local.probono.eth', account: '0.0.13' },
    endpoint: 'http://127.0.0.1:8083/v1/chat/completions',
  }

  it('lists the lab, the donor and the provider, the provider with the gateway address', () => {
    expect(namesDocument(parties)).toEqual({
      block: 0,
      providers: {
        'lab.local.probono.eth': { account: '0.0.11', status: 'active' },
        'donor.local.probono.eth': { account: '0.0.12', status: 'active' },
        'provider.local.probono.eth': {
          account: '0.0.13',
          status: 'active',
          endpoint: 'http://127.0.0.1:8083/v1/chat/completions',
        },
      },
    })
  })

  it('refuses a name the shared schema would refuse', () => {
    expect(() =>
      namesDocument({ ...parties, lab: { name: 'Lab.local', account: '0.0.11' } }),
    ).toThrow(/Lab\.local/)
  })
})

describe('mandateDocument', () => {
  it('lets the donor give exactly a whole budget, and no more than the given total', () => {
    expect(mandateDocument({ perGrantUnits: 2000n, totalUnits: 3000n })).toEqual({
      maxPerGrantUsdc: '0.002',
      maxSharePercent: 100,
      totalBudgetUsdc: '0.003',
    })
  })
})
