import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  newWorld,
  type ProviderWorld,
  paidReceipts,
  worldFetch,
} from '../test/support/provider-world.ts'
import { ollamaClient } from './ollama.ts'
import {
  type ApplyDeps,
  applyServing,
  type ComposeRunner,
  gatewayEnvPathOf,
  pricesPathOf,
} from './provider-apply.ts'
import { gatewayModels, gatewayQuote, indexerClient } from './provider-market.ts'
import { parseCatalog, parseProviderPolicy } from './provider-policy.ts'
import { proposeServing } from './provider-serving.ts'
import { benchmarksPathOf, readServing } from './provider-store.ts'

const ACCOUNT = '0.0.100'
const GATEWAY = 'gateway.test'
const START_MS = 1_796_421_000_000

const catalog = parseCatalog({
  models: [
    { tag: 'llama3.2:3b', sizeGb: 2.02, parametersBillions: 3.2, tasks: ['general'] },
    { tag: 'llama3.2:1b', sizeGb: 1.32, parametersBillions: 1.2, tasks: ['general'] },
  ],
})

const policyDocument = {
  costPerHourUsdc: '0.001',
  feePerCallUsdc: '0',
  minUnitPriceUsdc: '0.0005',
  maxUnitPriceUsdc: '0.01',
  defaultUnitPriceUsdc: '0.001',
  maxModelGb: 8,
}

let world: ProviderWorld
let dir: string
let nodeDir: string
let nowMs: number

type ComposePlan = { failUp?: number[]; payTo?: (call: number) => string }

type PriceFile = { models: Record<string, { max_output_tokens: number; amount: string }[]> }

function fakeCompose(plan: ComposePlan = {}) {
  const calls: string[] = []
  let ups = 0
  const runner: ComposeRunner = {
    async up() {
      ups += 1
      calls.push('up')
      if (plan.failUp?.includes(ups)) return { code: 1, output: 'container failed to start' }
      let prices: PriceFile
      try {
        prices = JSON.parse(await readFile(pricesPathOf(nodeDir), 'utf8'))
      } catch {
        return { code: 1, output: 'no price file' }
      }
      const [model, tiers] = Object.entries(prices.models)[0] ?? ['', []]
      world.gateways[GATEWAY] = {
        models: world.installed.includes(model) ? [model] : [],
        prices: tiers,
        payTo: plan.payTo?.(ups) ?? ACCOUNT,
      }
      return { code: 0, output: '' }
    },
    async stop() {
      calls.push('stop')
      const gate = world.gateways[GATEWAY]
      if (gate) gate.down = true
      return { code: 0, output: '' }
    },
  }
  return { runner, calls }
}

function deps(compose: ComposeRunner, policy = policyDocument): ApplyDeps {
  const fetch = worldFetch(world)
  const indexer = indexerClient('http://indexer.test', { fetch })
  const now = () => nowMs
  return {
    policy: parseProviderPolicy(policy),
    catalog,
    dir,
    now,
    gatewayUrl: `http://${GATEWAY}`,
    market: {
      grants: () => indexer.grants(),
      receipts: () => indexer.receipts(),
      providers: async () => [],
      namesSource: 'nothing',
      indexerUrl: indexer.url,
      models: (endpoint) => gatewayModels(endpoint, { fetch }),
      quote: (endpoint, model, maxTokens) => gatewayQuote(endpoint, model, maxTokens, { fetch }),
      own: { account: ACCOUNT },
      now,
    },
    capacity: {
      ollama: ollamaClient('http://ollama.test', { fetch }),
      cachePath: benchmarksPathOf(dir),
      now,
      totalMemoryBytes: () => 1,
    },
    nodeDir,
    account: ACCOUNT,
    providerName: 'me.providers.probono.eth',
    compose,
    sleep: async () => undefined,
  }
}

async function readPrices(): Promise<PriceFile> {
  return JSON.parse(await readFile(pricesPathOf(nodeDir), 'utf8'))
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

const earlier: PriceFile = {
  models: { 'llama3.2:3b': [{ max_output_tokens: 512, amount: '7000' }] },
}

async function writeEarlierPrices(): Promise<void> {
  await mkdir(join(nodeDir, 'state'), { recursive: true })
  await writeFile(pricesPathOf(nodeDir), JSON.stringify(earlier))
}

beforeEach(async () => {
  nowMs = START_MS
  dir = await mkdtemp(join(tmpdir(), 'provider-apply-'))
  nodeDir = await mkdtemp(join(tmpdir(), 'provider-node-'))
  world = newWorld({
    installed: ['llama3.2:3b'],
    generateSeconds: { 'llama3.2:3b': 4, 'llama3.2:1b': 2 },
    receipts: paidReceipts('llama3.2:1b', 48, START_MS),
  })
})

async function proposed(compose: ComposeRunner = fakeCompose().runner) {
  return (await proposeServing(deps(compose), [])).decision
}

describe('applyServing', () => {
  it('pulls the model, measures it, writes the prices, restarts the gateway and checks it', async () => {
    const decision = await proposed()
    expect(decision).toMatchObject({ verdict: 'serve', model: 'llama3.2:1b' })
    const { runner, calls } = fakeCompose()
    const applied = await applyServing(decision.decisionId, deps(runner))
    expect(world.pulled).toEqual(['llama3.2:1b'])
    expect(calls).toEqual(['up'])
    expect(applied).toMatchObject({
      decisionId: decision.decisionId,
      model: 'llama3.2:1b',
      previousModel: null,
      changed: true,
      measuredTokensPerSecond: 64,
      gateway: { reachable: true, servesModel: true, referencePrice: '1000', payTo: ACCOUNT },
    })
    expect(applied.ownerTodo.join(' ')).toMatch(/models record/)
    expect(await readPrices()).toEqual({ models: { 'llama3.2:1b': applied.prices } })
    expect(applied.prices).toContainEqual({ max_output_tokens: 512, amount: '1000' })
    expect(await readFile(gatewayEnvPathOf(nodeDir), 'utf8')).toBe(
      'PROVIDER_GATEWAY_MAX_IN_FLIGHT=1\n',
    )
    expect(await readServing(dir)).toMatchObject({
      model: 'llama3.2:1b',
      decisionId: decision.decisionId,
      costPerHourUsdc: '0.001',
      appliedAt: new Date(START_MS).toISOString(),
    })
  })

  it('keeps the previous price file beside the new one', async () => {
    await writeEarlierPrices()
    const decision = await proposed()
    await applyServing(decision.decisionId, deps(fakeCompose().runner))
    const previousPath = join(nodeDir, 'state', 'prices.previous.json')
    expect(JSON.parse(await readFile(previousPath, 'utf8'))).toEqual(earlier)
  })

  it.each<[string, () => Promise<string>, string]>([
    ['a decision never saved', async () => 'serve-0000000000000000', 'decision_unknown'],
    [
      'a decision that is not the newest',
      async () => {
        const first = await proposed()
        world.receipts = paidReceipts('llama3.2:1b', 49, START_MS)
        await proposed()
        return first.decisionId
      },
      'decision_superseded',
    ],
    [
      'an idle decision',
      async () => {
        world.receipts = []
        return (await proposed()).decisionId
      },
      'decision_not_serve',
    ],
    [
      'a stale decision',
      async () => {
        const decision = await proposed()
        nowMs = START_MS + 601_000
        return decision.decisionId
      },
      'decision_stale',
    ],
  ])('refuses %s and touches nothing', async (_name, prepare, reason) => {
    const decisionId = await prepare()
    const { runner, calls } = fakeCompose()
    await expect(applyServing(decisionId, deps(runner))).rejects.toMatchObject({ reason })
    expect(calls).toEqual([])
    expect(world.pulled).toEqual([])
    expect(await exists(pricesPathOf(nodeDir))).toBe(false)
  })

  it('refuses a keep decision', async () => {
    const first = await proposed()
    await applyServing(first.decisionId, deps(fakeCompose().runner))
    const again = await proposed()
    expect(again).toMatchObject({ verdict: 'keep', reason: 'current_is_best' })
    const { runner, calls } = fakeCompose()
    await expect(applyServing(again.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'decision_not_serve',
    })
    expect(calls).toEqual([])
  })

  it('refuses a decision made under another policy', async () => {
    const decision = await proposed()
    const changed = { ...policyDocument, costPerHourUsdc: '0.002' }
    const { runner, calls } = fakeCompose()
    await expect(applyServing(decision.decisionId, deps(runner, changed))).rejects.toMatchObject({
      reason: 'policy_changed',
    })
    expect(calls).toEqual([])
  })

  it('stops with model_unavailable when the model cannot be pulled', async () => {
    world.pullFails = ['llama3.2:1b']
    const decision = await proposed()
    const { runner, calls } = fakeCompose()
    await expect(applyServing(decision.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'model_unavailable',
    })
    expect(calls).toEqual([])
    expect(await exists(pricesPathOf(nodeDir))).toBe(false)
  })

  it('stops with decision_changed when the real speed overturns the choice', async () => {
    world.generateSeconds['llama3.2:1b'] = 30
    const decision = await proposed()
    const { runner, calls } = fakeCompose()
    await expect(applyServing(decision.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'decision_changed',
    })
    expect(calls).toEqual([])
    expect(await exists(pricesPathOf(nodeDir))).toBe(false)
    expect(await readServing(dir)).toBeNull()
  })

  it('puts the previous prices back when the check after the restart fails', async () => {
    await writeEarlierPrices()
    const decision = await proposed()
    const { runner, calls } = fakeCompose({ payTo: (call) => (call === 1 ? '0.0.999' : ACCOUNT) })
    await expect(applyServing(decision.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'apply_failed',
      detail: expect.stringMatching(/0\.0\.999.*rolled back/s),
    })
    expect(calls).toEqual(['up', 'up'])
    expect(await readPrices()).toEqual(earlier)
    expect(await readServing(dir)).toBeNull()
    expect(world.gateways[GATEWAY]).toMatchObject({ models: ['llama3.2:3b'], payTo: ACCOUNT })
  })

  it('puts the previous prices back when the restart fails', async () => {
    await writeEarlierPrices()
    const decision = await proposed()
    const { runner, calls } = fakeCompose({ failUp: [1] })
    await expect(applyServing(decision.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'apply_failed',
      detail: expect.stringMatching(/container failed to start.*rolled back/s),
    })
    expect(calls).toEqual(['up', 'up'])
    expect(await readPrices()).toEqual(earlier)
  })

  it('says when the rollback did not work either', async () => {
    await writeEarlierPrices()
    const decision = await proposed()
    const { runner } = fakeCompose({ failUp: [1, 2] })
    await expect(applyServing(decision.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'apply_failed',
      detail: expect.stringMatching(/rollback failed/),
    })
  })

  it('on a first application that fails, removes the new prices and stops the gateway', async () => {
    const decision = await proposed()
    const { runner, calls } = fakeCompose({ payTo: () => '0.0.999' })
    await expect(applyServing(decision.decisionId, deps(runner))).rejects.toMatchObject({
      reason: 'apply_failed',
    })
    expect(calls).toEqual(['up', 'stop'])
    expect(await exists(pricesPathOf(nodeDir))).toBe(false)
    expect(await exists(gatewayEnvPathOf(nodeDir))).toBe(false)
  })
})
