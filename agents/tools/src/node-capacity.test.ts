import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { benchmarkModel, type CapacityDeps, nodeCapacity } from './node-capacity.ts'
import type { OllamaClient } from './ollama.ts'
import { parseCatalog } from './provider-policy.ts'

const NOW_MS = 1_796_421_000_000
const HOUR_MS = 3_600_000

const catalog = parseCatalog({
  models: [
    { tag: 'llama3.2:3b', sizeGb: 2.02, parametersBillions: 3.2, tasks: ['general'] },
    { tag: 'llama3.2:1b', sizeGb: 1.32, parametersBillions: 1.2, tasks: ['general'] },
    { tag: 'qwen2.5-coder:7b', sizeGb: 4.68, parametersBillions: 7.6, tasks: ['code'] },
  ],
})

function fakeOllama(installed: string[], runs: Record<string, number[]>) {
  const generated: string[] = []
  const warmed: string[] = []
  const left = Object.fromEntries(Object.entries(runs).map(([tag, list]) => [tag, [...list]]))
  const ollama: OllamaClient = {
    url: 'http://ollama.test',
    tags: async () => installed,
    ps: async () => [{ model: 'llama3.2:3b', sizeBytes: 3_000_000_000, vramBytes: 3_000_000_000 }],
    generate: async (model, _prompt, numPredict) => {
      if (numPredict < 128) {
        warmed.push(model)
        return { evalCount: numPredict, evalDurationNs: 1e9 }
      }
      generated.push(model)
      const seconds = left[model]?.shift() ?? 1
      return { evalCount: 128, evalDurationNs: Math.round(seconds * 1e9) }
    },
    pull: async () => undefined,
  }
  return { ollama, generated, warmed }
}

async function cachePath() {
  return join(await mkdtemp(join(tmpdir(), 'capacity-')), 'benchmarks.json')
}

function deps(ollama: OllamaClient, path: string, now = NOW_MS): CapacityDeps {
  return { ollama, cachePath: path, now: () => now, totalMemoryBytes: () => 34_359_738_368 }
}

describe('nodeCapacity', () => {
  it('runs the benchmark twice on every installed catalog model and keeps the slower', async () => {
    const { ollama, generated } = fakeOllama(['llama3.2:3b', 'other:latest'], {
      'llama3.2:3b': [2, 3.2],
    })
    const capacity = await nodeCapacity(catalog, deps(ollama, await cachePath()))
    expect(generated).toEqual(['llama3.2:3b', 'llama3.2:3b'])
    expect(capacity).toMatchObject({
      totalMemoryBytes: 34_359_738_368,
      installed: ['llama3.2:3b', 'other:latest'],
      installedCatalog: ['llama3.2:3b'],
      loaded: [{ model: 'llama3.2:3b', vramBytes: 3_000_000_000 }],
    })
    expect(capacity.speeds).toContainEqual({
      model: 'llama3.2:3b',
      tokensPerSecond: 40,
      source: 'measured',
    })
  })

  it('estimates a missing model from the fastest measured one, by parameter count', async () => {
    const { ollama } = fakeOllama(['llama3.2:3b', 'llama3.2:1b'], {
      'llama3.2:3b': [3.2, 3.2],
      'llama3.2:1b': [2, 2],
    })
    const capacity = await nodeCapacity(catalog, deps(ollama, await cachePath()))
    expect(capacity.estimatedFrom).toBe('llama3.2:1b')
    expect(capacity.speeds).toContainEqual({
      model: 'qwen2.5-coder:7b',
      tokensPerSecond: 10.105,
      source: 'estimated',
    })
  })

  it('estimates nothing when no catalog model is installed', async () => {
    const { ollama, generated } = fakeOllama(['other:latest'], {})
    const capacity = await nodeCapacity(catalog, deps(ollama, await cachePath()))
    expect(generated).toEqual([])
    expect(capacity.speeds).toEqual([])
    expect(capacity.estimatedFrom).toBeNull()
  })

  it('takes a measurement from the cache for a day, then measures again', async () => {
    const path = await cachePath()
    const first = fakeOllama(['llama3.2:3b'], { 'llama3.2:3b': [2, 2] })
    await nodeCapacity(catalog, deps(first.ollama, path))
    const again = fakeOllama(['llama3.2:3b'], { 'llama3.2:3b': [4, 4] })
    const cached = await nodeCapacity(catalog, deps(again.ollama, path, NOW_MS + 23 * HOUR_MS))
    expect(again.generated).toEqual([])
    expect(cached.benchmarks).toEqual([
      expect.objectContaining({ model: 'llama3.2:3b', tokensPerSecond: 64, cached: true }),
    ])
    const later = await nodeCapacity(catalog, deps(again.ollama, path, NOW_MS + 25 * HOUR_MS))
    expect(again.generated).toHaveLength(2)
    expect(later.speeds).toContainEqual({
      model: 'llama3.2:3b',
      tokensPerSecond: 32,
      source: 'measured',
    })
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      models: { 'llama3.2:3b': { tokensPerSecond: 32 } },
    })
  })
})

describe('benchmarkModel', () => {
  it('warms the model up with a short answer that is not counted, then measures twice', async () => {
    const { ollama, generated, warmed } = fakeOllama(['llama3.2:3b'], {
      'llama3.2:3b': [2, 4],
    })
    const speed = await benchmarkModel('llama3.2:3b', deps(ollama, await cachePath()))
    expect(warmed).toEqual(['llama3.2:3b'])
    expect(generated).toEqual(['llama3.2:3b', 'llama3.2:3b'])
    expect(speed).toBe(32)
  })

  it('measures again even with a fresh cache entry, and keeps the result', async () => {
    const path = await cachePath()
    const first = fakeOllama(['llama3.2:3b'], { 'llama3.2:3b': [2, 2, 1, 1] })
    await nodeCapacity(catalog, deps(first.ollama, path))
    const speed = await benchmarkModel('llama3.2:3b', deps(first.ollama, path))
    expect(speed).toBe(128)
    expect(first.generated).toHaveLength(4)
  })

  it('refuses a model whose answer gives no timing', async () => {
    const { ollama } = fakeOllama(['llama3.2:3b'], {})
    ollama.generate = async () => ({ evalCount: 0, evalDurationNs: 0 })
    await expect(
      benchmarkModel('llama3.2:3b', deps(ollama, await cachePath())),
    ).rejects.toMatchObject({ reason: 'model_server_error' })
  })
})
