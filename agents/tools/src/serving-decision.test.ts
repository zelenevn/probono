import { describe, expect, it } from 'vitest'
import { parseCatalog, parseProviderPolicy, providerPolicyHash } from './provider-policy.ts'
import {
  type CurrentServing,
  decideServing,
  type ModelMarket,
  type NodeCapacity,
  type ServingDecision,
  type ServingMarket,
} from './serving-decision.ts'

const basePolicy = {
  costPerHourUsdc: '0.001',
  feePerCallUsdc: '0',
  minUnitPriceUsdc: '0.0005',
  maxUnitPriceUsdc: '0.01',
  defaultUnitPriceUsdc: '0.001',
  maxModelGb: 8,
}

const catalog = parseCatalog({
  models: [
    { tag: 'big:7b', sizeGb: 4.7, parametersBillions: 7.6, tasks: ['general'] },
    { tag: 'mid:3b', sizeGb: 2, parametersBillions: 3.2, tasks: ['general'] },
    { tag: 'small:1b', sizeGb: 1.3, parametersBillions: 1.2, tasks: ['general'] },
  ],
})

type Tag = 'small:1b' | 'mid:3b' | 'big:7b'

type Scenario = {
  policy?: Record<string, unknown>
  market?: Partial<Record<Tag, Partial<ModelMarket>>>
  speeds?: Partial<Record<Tag, number | null>>
  current?: CurrentServing | null
}

function market(entries: Scenario['market'] = {}): ServingMarket {
  return {
    models: Object.entries(entries).map(([model, figures]) => ({
      model,
      paid: 0,
      avgOut: null,
      open: 0,
      planPrices: [],
      competitors: [],
      hinted: 0,
      ...figures,
    })),
  }
}

function capacity(speeds: Scenario['speeds'] = {}): NodeCapacity {
  const all: Record<Tag, number | null> = {
    'small:1b': 60,
    'mid:3b': 30,
    'big:7b': 12,
    ...speeds,
  }
  return {
    totalMemoryBytes: 34_359_738_368,
    installed: ['small:1b', 'mid:3b'],
    speeds: Object.entries(all)
      .filter((entry): entry is [Tag, number] => entry[1] !== null)
      .map(([model, tokensPerSecond]) => ({
        model,
        tokensPerSecond,
        source: model === 'big:7b' ? ('estimated' as const) : ('measured' as const),
      })),
  }
}

function decide(scenario: Scenario = {}): ServingDecision {
  return decideServing(
    market(scenario.market),
    capacity(scenario.speeds),
    parseProviderPolicy({ ...basePolicy, ...scenario.policy }),
    catalog,
    scenario.current ?? null,
  )
}

function ranked(decision: ServingDecision, model: Tag) {
  const entry = decision.ranking.find((candidate) => candidate.model === model)
  if (!entry) throw new Error(`${model} is not ranked`)
  return entry
}

describe('the most profitable feasible model', () => {
  it('wins, with its prices for every tier up to its top tier', () => {
    const decision = decide({ market: { 'mid:3b': { paid: 48 }, 'small:1b': { paid: 24 } } })
    expect(decision).toMatchObject({
      verdict: 'serve',
      reason: null,
      model: 'mid:3b',
      maxInFlight: 1,
      prices: [
        { max_output_tokens: 256, amount: '500' },
        { max_output_tokens: 512, amount: '1000' },
        { max_output_tokens: 1024, amount: '2000' },
      ],
      expected: { callsPerHour: '2.000', profitPerHour: '1000' },
    })
    expect(decision.ranking.map((entry) => entry.model)).toEqual(['mid:3b', 'small:1b', 'big:7b'])
    expect(ranked(decision, 'mid:3b')).toMatchObject({
      feasible: true,
      infeasibleReason: null,
      topTier: 1024,
      demandPerHour: '2.000',
      share: '1.000',
      unitPrice: '1000',
      expectedPerHour: '2.000',
      profitPerHour: '1000',
    })
  })

  it('is the smaller one when two tie', () => {
    const decision = decide({ market: { 'mid:3b': { paid: 48 }, 'small:1b': { paid: 48 } } })
    expect(decision).toMatchObject({ verdict: 'serve', model: 'small:1b' })
    expect(ranked(decision, 'small:1b').profitPerHour).toBe(
      ranked(decision, 'mid:3b').profitPerHour,
    )
  })
})

describe('idle', () => {
  it.each<[string, Scenario, string]>([
    [
      'no model fits',
      { policy: { maxModelGb: 1 }, market: { 'mid:3b': { paid: 48 } } },
      'no_feasible_model',
    ],
    ['nobody asks for anything', {}, 'no_demand'],
    ['the demand does not cover the cost', { market: { 'mid:3b': { paid: 12 } } }, 'unprofitable'],
  ])('when %s', (_name, scenario, reason) => {
    expect(decide(scenario)).toMatchObject({
      verdict: 'idle',
      reason,
      model: null,
      prices: null,
      expected: null,
    })
  })

  it('names no_benchmark on every candidate when no speed is known', () => {
    const decision = decide({
      speeds: { 'small:1b': null, 'mid:3b': null, 'big:7b': null },
      market: { 'mid:3b': { paid: 48 } },
    })
    expect(decision).toMatchObject({ verdict: 'idle', reason: 'no_feasible_model' })
    expect(decision.ranking.map((entry) => entry.infeasibleReason)).toEqual([
      'no_benchmark',
      'no_benchmark',
      'no_benchmark',
    ])
  })
})

describe('switching', () => {
  const close = {
    'small:1b': { paid: 48 },
    'mid:3b': { paid: 48, planPrices: [1_100n] },
  }

  it('keeps the current model when the best is not better by the switch threshold', () => {
    const decision = decide({ market: close, current: { model: 'small:1b' } })
    expect(ranked(decision, 'mid:3b').profitPerHour).toBe('1200')
    expect(ranked(decision, 'small:1b').profitPerHour).toBe('1000')
    expect(decision).toMatchObject({
      verdict: 'keep',
      reason: 'below_switch_gain',
      model: 'small:1b',
      prices: null,
    })
  })

  it('serves the better model when it clears the threshold', () => {
    const decision = decide({
      market: { ...close, 'mid:3b': { paid: 48, planPrices: [1_150n] } },
      current: { model: 'small:1b' },
    })
    expect(decision).toMatchObject({ verdict: 'serve', model: 'mid:3b' })
  })

  it('keeps the current model when it is the best', () => {
    const decision = decide({ market: { 'mid:3b': { paid: 48 } }, current: { model: 'mid:3b' } })
    expect(decision).toMatchObject({ verdict: 'keep', reason: 'current_is_best', model: 'mid:3b' })
  })

  it('switches freely away from a model that is no longer feasible', () => {
    const decision = decide({
      policy: { maxModelGb: 4 },
      market: { 'mid:3b': { paid: 48 } },
      current: { model: 'big:7b' },
    })
    expect(decision).toMatchObject({ verdict: 'serve', model: 'mid:3b' })
  })
})

describe('the unit price', () => {
  it.each<[string, Scenario, string]>([
    [
      'follows the cheapest competitor less the undercut',
      { market: { 'mid:3b': { competitors: [3_000n, 2_000n] } } },
      '1900',
    ],
    [
      'is the median plan price without competitors',
      { market: { 'mid:3b': { planPrices: [3_000n, 1_000n, 2_000n] } } },
      '2000',
    ],
    [
      'averages the two middle plan prices',
      { market: { 'mid:3b': { planPrices: [1_000n, 2_000n] } } },
      '1500',
    ],
    ['is the default with neither', {}, '1000'],
    ['is raised to the lowest price', { market: { 'mid:3b': { competitors: [400n] } } }, '500'],
    ['is cut to the highest price', { market: { 'mid:3b': { planPrices: [20_000n] } } }, '10000'],
    [
      'keeps the least margin over the fee per call',
      { policy: { feePerCallUsdc: '0.001' } },
      '1100',
    ],
  ])('%s', (_name, scenario, price) => {
    expect(ranked(decide(scenario), 'mid:3b').unitPrice).toBe(price)
  })
})

describe('feasibility', () => {
  it('rules out a model too large for the machine', () => {
    expect(ranked(decide({ policy: { maxModelGb: 4 } }), 'big:7b')).toMatchObject({
      feasible: false,
      infeasibleReason: 'too_large',
      topTier: null,
      profitPerHour: null,
    })
  })

  it('rules out a model too slow for the reference tier', () => {
    expect(ranked(decide({ speeds: { 'big:7b': 5 } }), 'big:7b')).toMatchObject({
      feasible: false,
      infeasibleReason: 'too_slow',
    })
  })

  it('sets the top tier by the speed', () => {
    const decision = decide()
    expect(ranked(decision, 'small:1b').topTier).toBe(2048)
    expect(ranked(decision, 'mid:3b').topTier).toBe(1024)
    expect(ranked(decision, 'big:7b').topTier).toBe(512)
    expect(ranked(decide({ speeds: { 'small:1b': 80 } }), 'small:1b').topTier).toBe(4096)
  })
})

describe('share and capacity', () => {
  it('lowers the share with more competitors', () => {
    const decision = decide({ market: { 'mid:3b': { paid: 72, competitors: [2_000n, 2_000n] } } })
    expect(ranked(decision, 'mid:3b')).toMatchObject({
      demandPerHour: '3.000',
      share: '0.333',
      expectedPerHour: '1.000',
    })
  })

  it('caps the expected calls at what the machine can serve', () => {
    const decision = decide({ market: { 'mid:3b': { paid: 24_000 } } })
    expect(ranked(decision, 'mid:3b')).toMatchObject({
      demandPerHour: '1000.000',
      capacityPerHour: '276.214',
      expectedPerHour: '276.214',
    })
  })

  it('uses the mean output of paid calls when the receipts give it', () => {
    const decision = decide({ market: { 'mid:3b': { paid: 24_000, avgOut: 512 } } })
    expect(ranked(decision, 'mid:3b').capacityPerHour).toBe('166.924')
  })
})

describe('hints', () => {
  it('count only at the substitution weight', () => {
    const decision = decide({ market: { 'mid:3b': { hinted: 120 } } })
    expect(ranked(decision, 'mid:3b').demandPerHour).toBe('1.000')
    const heavier = decide({
      policy: { substitutionWeight: 0.5 },
      market: { 'mid:3b': { hinted: 120 } },
    })
    expect(ranked(heavier, 'mid:3b').demandPerHour).toBe('2.500')
  })
})

describe('the decision ID', () => {
  it('is the same for the same inputs', () => {
    const scenario: Scenario = { market: { 'mid:3b': { paid: 48 } } }
    const first = decide(scenario)
    const second = decide(scenario)
    expect(second.decisionId).toBe(first.decisionId)
    expect(second.inputsHash).toBe(first.inputsHash)
    expect(first.decisionId).toMatch(/^serve-[0-9a-f]{16}$/)
    expect(first.decisionId).toBe(`serve-${first.inputsHash.slice(0, 16)}`)
  })

  it('does not depend on the order the figures arrive in', () => {
    const one = decide({
      market: { 'mid:3b': { paid: 48, competitors: [3_000n, 2_000n] }, 'small:1b': { paid: 1 } },
    })
    const other = decide({
      market: { 'small:1b': { paid: 1 }, 'mid:3b': { paid: 48, competitors: [2_000n, 3_000n] } },
    })
    expect(other.decisionId).toBe(one.decisionId)
  })

  it('changes, with the policy hash, when the policy changes', () => {
    const scenario: Scenario = { market: { 'mid:3b': { paid: 48 } } }
    const first = decide(scenario)
    const second = decide({ ...scenario, policy: { costPerHourUsdc: '0.0011' } })
    expect(first.policyHash).toBe(providerPolicyHash(parseProviderPolicy(basePolicy)))
    expect(second.policyHash).not.toBe(first.policyHash)
    expect(second.decisionId).not.toBe(first.decisionId)
  })

  it('changes when the readings change', () => {
    expect(decide({ market: { 'mid:3b': { paid: 49 } } }).decisionId).not.toBe(
      decide({ market: { 'mid:3b': { paid: 48 } } }).decisionId,
    )
  })
})

describe('allowed models', () => {
  it('ranks only what the policy allows', () => {
    const decision = decide({
      policy: { allowedModels: ['big:7b'] },
      market: { 'mid:3b': { paid: 480 } },
    })
    expect(decision.ranking.map((entry) => entry.model)).toEqual(['big:7b'])
    expect(decision.verdict).toBe('idle')
  })
})
