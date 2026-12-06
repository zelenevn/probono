import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import {
  assertAllowedInCatalog,
  catalogModels,
  defaultCatalogPath,
  loadCatalog,
  loadProviderPolicy,
  parseCatalog,
  parseProviderPolicy,
  providerPolicyHash,
} from './provider-policy.ts'

const minimal = {
  costPerHourUsdc: '0.001',
  feePerCallUsdc: '0',
  minUnitPriceUsdc: '0.0005',
  maxUnitPriceUsdc: '0.01',
  defaultUnitPriceUsdc: '0.001',
  maxModelGb: 8,
}

function without(document: Record<string, unknown>, field: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(document).filter(([name]) => name !== field))
}

function rejects(document: unknown, detail: RegExp) {
  try {
    parseProviderPolicy(document)
  } catch (error) {
    expect(error).toBeInstanceOf(ToolsError)
    expect((error as ToolsError).reason).toBe('config_invalid')
    expect((error as ToolsError).detail).toMatch(detail)
    return
  }
  throw new Error('the policy was accepted')
}

describe('parseProviderPolicy', () => {
  it('fills every default the brief names, and needs the fee per call', () => {
    expect(parseProviderPolicy(minimal)).toEqual({
      costPerHour: 1_000n,
      feePerCall: 0n,
      minUnitPrice: 500n,
      maxUnitPrice: 10_000n,
      defaultUnitPrice: 1_000n,
      undercutBps: 500,
      minMarginBps: 1_000,
      lookbackHours: 24,
      referenceTierTokens: 512,
      maxModelGb: 8,
      maxAnswerSeconds: 60,
      maxInFlight: 1,
      settleSeconds: 4.5,
      substitutionWeight: 0.2,
      minSwitchGainBps: 2_000,
      maxDecisionAgeSeconds: 600,
      allowedModels: null,
    })
  })

  it('reads every field when given', () => {
    const policy = parseProviderPolicy({
      ...minimal,
      feePerCallUsdc: '0.0001',
      undercutBps: 0,
      minMarginBps: 0,
      lookbackHours: 6,
      referenceTierTokens: 1024,
      maxAnswerSeconds: 30,
      maxInFlight: 2,
      settleSeconds: 3,
      substitutionWeight: 0.5,
      minSwitchGainBps: 0,
      maxDecisionAgeSeconds: 60,
      allowedModels: ['llama3.2:3b'],
    })
    expect(policy).toMatchObject({
      feePerCall: 100n,
      lookbackHours: 6,
      referenceTierTokens: 1024,
      settleSeconds: 3,
      substitutionWeight: 0.5,
      allowedModels: ['llama3.2:3b'],
    })
  })

  it.each<[string, unknown, RegExp]>([
    ['not an object', [], /JSON object/],
    ['an unknown field', { ...minimal, colour: 'red' }, /unknown fields: colour/],
    ['a missing field', without(minimal, 'costPerHourUsdc'), /missing costPerHourUsdc/],
    ['no fee per call', without(minimal, 'feePerCallUsdc'), /missing feePerCallUsdc/],
    ['an amount as a number', { ...minimal, costPerHourUsdc: 1 }, /costPerHourUsdc/],
    ['seven decimals', { ...minimal, minUnitPriceUsdc: '0.0000001' }, /minUnitPriceUsdc/],
    ['min above max', { ...minimal, minUnitPriceUsdc: '0.02' }, /minUnitPriceUsdc/],
    ['default outside', { ...minimal, defaultUnitPriceUsdc: '0.1' }, /defaultUnitPriceUsdc/],
    ['a tier that is none', { ...minimal, referenceTierTokens: 500 }, /referenceTierTokens/],
    ['an answer time at 75 s', { ...minimal, maxAnswerSeconds: 75 }, /maxAnswerSeconds/],
    ['no calls in flight', { ...minimal, maxInFlight: 0 }, /maxInFlight/],
    ['a weight above 0.5', { ...minimal, substitutionWeight: 0.6 }, /substitutionWeight/],
    ['a negative settle time', { ...minimal, settleSeconds: -1 }, /settleSeconds/],
    ['a zero model size', { ...minimal, maxModelGb: 0 }, /maxModelGb/],
    ['a fractional bps', { ...minimal, undercutBps: 1.5 }, /undercutBps/],
    ['an empty allow list', { ...minimal, allowedModels: [] }, /allowedModels/],
    ['a repeated model', { ...minimal, allowedModels: ['a', 'a'] }, /allowedModels/],
    ['zero lookback', { ...minimal, lookbackHours: 0 }, /lookbackHours/],
  ])('refuses %s', (_name, document, detail) => {
    rejects(document, detail)
  })
})

describe('providerPolicyHash', () => {
  it('is the same for the same policy written differently', () => {
    const first = parseProviderPolicy(minimal)
    const second = parseProviderPolicy({ ...minimal, undercutBps: 500, costPerHourUsdc: '0.0010' })
    expect(providerPolicyHash(second)).toBe(providerPolicyHash(first))
  })

  it('changes when the policy changes', () => {
    const first = parseProviderPolicy(minimal)
    const second = parseProviderPolicy({ ...minimal, costPerHourUsdc: '0.002' })
    expect(providerPolicyHash(second)).not.toBe(providerPolicyHash(first))
    expect(providerPolicyHash(first)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('loadProviderPolicy', () => {
  it('refuses when no file is configured', async () => {
    await expect(loadProviderPolicy(undefined)).rejects.toMatchObject({
      reason: 'config_invalid',
      detail: expect.stringMatching(/PROBONO_PROVIDER_POLICY/),
    })
  })

  it('reads and checks a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'provider-policy-'))
    const path = join(dir, 'policy.json')
    await writeFile(path, JSON.stringify(minimal))
    expect((await loadProviderPolicy(path)).costPerHour).toBe(1_000n)
    await writeFile(path, '{')
    await expect(loadProviderPolicy(path)).rejects.toMatchObject({ reason: 'config_invalid' })
    await expect(loadProviderPolicy(join(dir, 'missing.json'))).rejects.toMatchObject({
      reason: 'config_invalid',
    })
  })
})

const entry = { tag: 'm:1b', sizeGb: 1.3, parametersBillions: 1.2, tasks: ['general'] }

describe('parseCatalog', () => {
  it('reads models', () => {
    expect(parseCatalog({ models: [entry] })).toEqual([entry])
  })

  it.each<[string, unknown]>([
    ['not an object', null],
    ['no models', { models: [] }],
    ['an unknown task', { models: [{ ...entry, tasks: ['dance'] }] }],
    ['no task', { models: [{ ...entry, tasks: [] }] }],
    ['a repeated tag', { models: [entry, entry] }],
    ['a zero size', { models: [{ ...entry, sizeGb: 0 }] }],
    ['no parameter count', { models: [without(entry, 'parametersBillions')] }],
    ['an extra field', { models: [{ ...entry, colour: 'red' }] }],
  ])('refuses %s', (_name, document) => {
    expect(() => parseCatalog(document)).toThrow(ToolsError)
  })
})

describe('the shipped catalog', () => {
  it('holds six to eight laptop models from about 1 to 8 GB, llama3.2:3b among them', async () => {
    const catalog = await loadCatalog(defaultCatalogPath())
    expect(catalog.length).toBeGreaterThanOrEqual(6)
    expect(catalog.length).toBeLessThanOrEqual(8)
    expect(catalog.map((model) => model.tag)).toContain('llama3.2:3b')
    for (const model of catalog) {
      expect(model.sizeGb).toBeGreaterThanOrEqual(1)
      expect(model.sizeGb).toBeLessThanOrEqual(8)
    }
  })
})

describe('allowed models', () => {
  const catalog = parseCatalog({
    models: [entry, { ...entry, tag: 'm:3b', parametersBillions: 3 }],
  })

  it('keeps every catalog model when the policy names none', () => {
    const policy = parseProviderPolicy(minimal)
    expect(catalogModels(policy, catalog).map((model) => model.tag)).toEqual(['m:1b', 'm:3b'])
  })

  it('keeps only the allowed ones', () => {
    const policy = parseProviderPolicy({ ...minimal, allowedModels: ['m:3b'] })
    expect(catalogModels(policy, catalog).map((model) => model.tag)).toEqual(['m:3b'])
  })

  it('refuses a policy that allows a model outside the catalog', () => {
    const policy = parseProviderPolicy({ ...minimal, allowedModels: ['other:7b'] })
    expect(() => assertAllowedInCatalog(policy, catalog)).toThrow(/other:7b/)
  })
})
