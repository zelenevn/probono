import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ToolsError } from './errors.ts'
import type { OllamaClient } from './ollama.ts'
import type { GatewayQuote, IndexedReceipt, MarketDeps } from './provider-market.ts'
import { parseCatalog, parseProviderPolicy } from './provider-policy.ts'
import {
  type ProviderDeps,
  proposeServing,
  readDecision,
  servingStatus,
} from './provider-serving.ts'
import { benchmarksPathOf, writeServing } from './provider-store.ts'

const NOW_MS = 1_796_421_000_000

const catalog = parseCatalog({
  models: [
    { tag: 'llama3.2:3b', sizeGb: 2.02, parametersBillions: 3.2, tasks: ['general'] },
    { tag: 'llama3.2:1b', sizeGb: 1.32, parametersBillions: 1.2, tasks: ['general'] },
  ],
})

const policy = parseProviderPolicy({
  costPerHourUsdc: '0.001',
  feePerCallUsdc: '0',
  minUnitPriceUsdc: '0.0005',
  maxUnitPriceUsdc: '0.01',
  defaultUnitPriceUsdc: '0.001',
  maxModelGb: 8,
})

function receipts(count: number): IndexedReceipt[] {
  return Array.from({ length: count }, (_, index) => ({
    state: 'valid' as const,
    postedAt: new Date(NOW_MS - (index + 1) * 60_000).toISOString(),
    message: { model: 'llama3.2:3b', provider: 'other.providers.probono.eth', tokensOut: 100 },
  }))
}

type Gate = { models: string[]; quote: GatewayQuote } | 'down'

async function deps(gate: Gate = 'down', paid = 48): Promise<ProviderDeps> {
  const dir = await mkdtemp(join(tmpdir(), 'provider-serving-'))
  const ollama: OllamaClient = {
    url: 'http://ollama.test',
    tags: async () => ['llama3.2:3b'],
    ps: async () => [],
    generate: async () => ({ evalCount: 128, evalDurationNs: 4e9 }),
    pull: async () => undefined,
  }
  const unreachable = () => new ToolsError('provider_unreachable', 'connection refused')
  const market: MarketDeps = {
    grants: async () => ({ grants: [], indexedAt: 'g' }),
    receipts: async () => ({ receipts: receipts(paid), indexedAt: 'r' }),
    providers: async () => [],
    namesSource: 'the stand-in name directory',
    indexerUrl: 'http://indexer.test',
    models: async () => {
      if (gate === 'down') throw unreachable()
      return gate.models
    },
    quote: async () => {
      if (gate === 'down') throw unreachable()
      return gate.quote
    },
    own: { account: '0.0.100' },
    now: () => NOW_MS,
  }
  return {
    policy,
    catalog,
    dir,
    now: () => NOW_MS,
    gatewayUrl: 'http://gateway.test',
    market,
    capacity: {
      ollama,
      cachePath: benchmarksPathOf(dir),
      now: () => NOW_MS,
      totalMemoryBytes: () => 1,
    },
  }
}

describe('proposeServing', () => {
  it('saves the decision under its ID and marks it the newest', async () => {
    const provider = await deps()
    const proposed = await proposeServing(provider, [])
    expect(proposed.decision).toMatchObject({ verdict: 'serve', model: 'llama3.2:3b' })
    const { decisionId } = proposed.decision
    expect(proposed.path).toBe(join(provider.dir, 'decisions', `${decisionId}.json`))
    const saved = JSON.parse(await readFile(proposed.path, 'utf8'))
    expect(saved).toMatchObject({
      decision: { decisionId },
      decidedAt: new Date(NOW_MS).toISOString(),
      hints: [],
    })
    const latestPath = join(provider.dir, 'decisions', 'latest.json')
    expect(JSON.parse(await readFile(latestPath, 'utf8'))).toEqual({
      decisionId,
      decidedAt: new Date(NOW_MS).toISOString(),
    })
    expect((await readDecision(provider.dir, decisionId)).decision).toEqual(proposed.decision)
  })

  it('gives the same ID to the same readings', async () => {
    const provider = await deps()
    const first = await proposeServing(provider, [])
    const second = await proposeServing(provider, [])
    expect(second.decision.decisionId).toBe(first.decision.decisionId)
  })

  it('refuses to read a decision that was never saved', async () => {
    const provider = await deps()
    await expect(readDecision(provider.dir, 'serve-0000000000000000')).rejects.toMatchObject({
      reason: 'decision_unknown',
    })
  })
})

describe('servingStatus', () => {
  it('says nothing is served and the gateway does not answer', async () => {
    const status = await servingStatus(await deps())
    expect(status).toMatchObject({
      serving: null,
      gateway: { url: 'http://gateway.test', reachable: false, models: null },
    })
    expect(status.gateway.detail).toMatch(/connection refused/)
  })

  it('reads what is served and the price the gateway asks for it', async () => {
    const provider = await deps({
      models: ['llama3.2:3b'],
      quote: { amount: 1_000n, payTo: '0.0.100' },
    })
    await writeServing(provider.dir, {
      model: 'llama3.2:3b',
      prices: [{ max_output_tokens: 512, amount: '1000' }],
      maxInFlight: 1,
      decisionId: 'serve-0123456789abcdef',
      expected: { callsPerHour: '2.000', profitPerHour: '1000' },
      costPerHourUsdc: '0.001',
      appliedAt: new Date(NOW_MS).toISOString(),
    })
    expect(await servingStatus(provider)).toMatchObject({
      serving: { model: 'llama3.2:3b', decisionId: 'serve-0123456789abcdef' },
      gateway: {
        reachable: true,
        models: ['llama3.2:3b'],
        servesModel: true,
        referencePrice: '1000',
        payTo: '0.0.100',
        detail: null,
      },
    })
  })
})
