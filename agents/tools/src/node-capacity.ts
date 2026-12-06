import { ToolsError } from './errors.ts'
import type { LoadedModel, OllamaClient } from './ollama.ts'
import { isRecord } from './patterns.ts'
import type { CatalogModel } from './provider-policy.ts'
import { readJsonFile, writeJsonAtomic } from './provider-store.ts'
import type { ModelSpeed, NodeCapacity } from './serving-decision.ts'

export const BENCHMARK_PROMPT =
  'Explain in plain words how rain forms, from the sea to the clouds and back.'
export const BENCHMARK_TOKENS = 128
export const BENCHMARK_RUNS = 2
export const WARM_UP_TOKENS = 8
export const BENCHMARK_MAX_AGE_MS = 86_400_000

export type CapacityDeps = {
  ollama: OllamaClient
  cachePath: string
  now: () => number
  totalMemoryBytes: () => number
}

export type Benchmark = {
  model: string
  tokensPerSecond: number
  measuredAt: string
  cached: boolean
}

export type NodeCapacityReport = NodeCapacity & {
  ollamaUrl: string
  installedCatalog: string[]
  loaded: LoadedModel[]
  benchmarks: Benchmark[]
  estimatedFrom: string | null
}

type CacheEntry = { tokensPerSecond: number; measuredAt: string }

function rounded(value: number): number {
  return Math.round(value * 1_000) / 1_000
}

async function readCache(path: string): Promise<Record<string, CacheEntry>> {
  const document = await readJsonFile(path)
  if (!isRecord(document) || !isRecord(document.models)) return {}
  const entries: Record<string, CacheEntry> = {}
  for (const [tag, entry] of Object.entries(document.models)) {
    if (
      isRecord(entry) &&
      typeof entry.tokensPerSecond === 'number' &&
      entry.tokensPerSecond > 0 &&
      typeof entry.measuredAt === 'string' &&
      !Number.isNaN(Date.parse(entry.measuredAt))
    ) {
      entries[tag] = { tokensPerSecond: entry.tokensPerSecond, measuredAt: entry.measuredAt }
    }
  }
  return entries
}

async function remember(path: string, tag: string, entry: CacheEntry): Promise<void> {
  const models = await readCache(path)
  models[tag] = entry
  await writeJsonAtomic(path, { models })
}

async function measure(tag: string, ollama: OllamaClient): Promise<number> {
  await ollama.generate(tag, BENCHMARK_PROMPT, WARM_UP_TOKENS)
  const speeds: number[] = []
  for (let run = 0; run < BENCHMARK_RUNS; run += 1) {
    const { evalCount, evalDurationNs } = await ollama.generate(
      tag,
      BENCHMARK_PROMPT,
      BENCHMARK_TOKENS,
    )
    if (evalCount <= 0 || evalDurationNs <= 0) {
      throw new ToolsError(
        'model_server_error',
        `the benchmark of ${tag} returned no output count or duration`,
      )
    }
    speeds.push(evalCount / (evalDurationNs / 1e9))
  }
  return rounded(Math.min(...speeds))
}

export async function benchmarkModel(tag: string, deps: CapacityDeps): Promise<number> {
  const tokensPerSecond = await measure(tag, deps.ollama)
  await remember(deps.cachePath, tag, {
    tokensPerSecond,
    measuredAt: new Date(deps.now()).toISOString(),
  })
  return tokensPerSecond
}

async function measured(tag: string, deps: CapacityDeps): Promise<Benchmark> {
  const cache = await readCache(deps.cachePath)
  const entry = cache[tag]
  if (entry && deps.now() - Date.parse(entry.measuredAt) < BENCHMARK_MAX_AGE_MS) {
    return { model: tag, ...entry, cached: true }
  }
  const tokensPerSecond = await benchmarkModel(tag, deps)
  return {
    model: tag,
    tokensPerSecond,
    measuredAt: new Date(deps.now()).toISOString(),
    cached: false,
  }
}

export async function nodeCapacity(
  catalog: CatalogModel[],
  deps: CapacityDeps,
): Promise<NodeCapacityReport> {
  const installed = await deps.ollama.tags()
  const loaded = await deps.ollama.ps()
  const installedCatalog = catalog
    .map((model) => model.tag)
    .filter((tag) => installed.includes(tag))
  const benchmarks: Benchmark[] = []
  for (const tag of installedCatalog) benchmarks.push(await measured(tag, deps))
  const speeds: ModelSpeed[] = benchmarks.map((entry) => ({
    model: entry.model,
    tokensPerSecond: entry.tokensPerSecond,
    source: 'measured',
  }))
  const fastest = [...benchmarks].sort((a, b) => b.tokensPerSecond - a.tokensPerSecond)[0]
  const base = fastest ? catalog.find((model) => model.tag === fastest.model) : undefined
  if (fastest && base) {
    for (const model of catalog) {
      if (installedCatalog.includes(model.tag)) continue
      speeds.push({
        model: model.tag,
        tokensPerSecond: rounded(
          (fastest.tokensPerSecond * base.parametersBillions) / model.parametersBillions,
        ),
        source: 'estimated',
      })
    }
  }
  return {
    ollamaUrl: deps.ollama.url,
    totalMemoryBytes: deps.totalMemoryBytes(),
    installed,
    installedCatalog,
    loaded,
    benchmarks,
    speeds,
    estimatedFrom: fastest?.model ?? null,
  }
}
