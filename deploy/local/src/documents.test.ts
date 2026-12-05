import { describe, expect, it } from 'vitest'
import { mandateDocument, namesDocument, pricesDocument } from './documents.ts'
import { gatewayBaseUrl, gatewayEndpoint, NAMES } from './plan.ts'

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
    lab: { name: NAMES.lab, account: '0.0.11' },
    donor: { name: NAMES.donor, account: '0.0.12' },
    provider: { name: NAMES.provider, account: '0.0.13' },
    openaiBase: gatewayBaseUrl(),
  }

  it('names every party inside its real namespace', () => {
    expect(NAMES).toEqual({
      lab: 'lab.labs.probono.eth',
      donor: 'donor.donors.probono.eth',
      provider: 'provider.providers.probono.eth',
    })
  })

  it('gives the gateway as an openai base URL, which the tools call at /chat/completions', () => {
    expect(gatewayBaseUrl()).toBe('http://127.0.0.1:8083/v1')
    expect(gatewayEndpoint()).toBe('http://127.0.0.1:8083/v1/chat/completions')
  })

  it('lists the lab, the donor and the provider, the provider with the gateway as its openai endpoint', () => {
    expect(namesDocument(parties)).toEqual({
      block: 0,
      providers: {
        'lab.labs.probono.eth': { account: '0.0.11', status: 'active' },
        'donor.donors.probono.eth': { account: '0.0.12', status: 'active' },
        'provider.providers.probono.eth': {
          account: '0.0.13',
          status: 'active',
          endpoints: { openai: 'http://127.0.0.1:8083/v1' },
        },
      },
    })
  })

  it('refuses a name the shared schema would refuse', () => {
    expect(() =>
      namesDocument({ ...parties, lab: { name: 'Lab.local', account: '0.0.11' } }),
    ).toThrow(/Lab\.local/)
  })

  it.each([
    [
      'lab',
      { lab: { name: 'lab.local.probono.eth', account: '0.0.11' } },
      /lab\.local\.probono\.eth is not under labs\.probono\.eth/,
    ],
    [
      'donor',
      { donor: { name: 'donor.labs.probono.eth', account: '0.0.12' } },
      /donor\.labs\.probono\.eth is not under donors\.probono\.eth/,
    ],
    [
      'provider',
      { provider: { name: 'provider.probono.eth', account: '0.0.13' } },
      /provider\.probono\.eth is not under providers\.probono\.eth/,
    ],
  ])('refuses a %s name outside its namespace', (_party, override, reason) => {
    expect(() => namesDocument({ ...parties, ...override })).toThrow(reason)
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
