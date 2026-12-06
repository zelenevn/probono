import { join } from 'node:path'
import { ToolsError } from './errors.ts'
import { type CapacityDeps, type NodeCapacityReport, nodeCapacity } from './node-capacity.ts'
import { isRecord } from './patterns.ts'
import {
  type MarketDeps,
  type MarketSnapshot,
  marketSnapshot,
  type ServingHint,
  servingMarketOf,
} from './provider-market.ts'
import {
  assertAllowedInCatalog,
  type CatalogModel,
  catalogModels,
  type ProviderPolicy,
} from './provider-policy.ts'
import {
  decisionsDirOf,
  readJsonFile,
  readServing,
  type ServingRecord,
  writeJsonAtomic,
} from './provider-store.ts'
import { decideServing, type ServingDecision } from './serving-decision.ts'

export type ProviderDeps = {
  policy: ProviderPolicy
  catalog: CatalogModel[]
  market: MarketDeps
  capacity: CapacityDeps
  dir: string
  now: () => number
  gatewayUrl: string
}

export type ServingPlan = {
  snapshot: MarketSnapshot
  capacity: NodeCapacityReport
  current: ServingRecord | null
  decision: ServingDecision
}

export async function readMarket(
  deps: ProviderDeps,
  hints: ServingHint[] = [],
): Promise<MarketSnapshot> {
  assertAllowedInCatalog(deps.policy, deps.catalog)
  return marketSnapshot(
    {
      catalog: catalogModels(deps.policy, deps.catalog),
      lookbackHours: deps.policy.lookbackHours,
      referenceTierTokens: deps.policy.referenceTierTokens,
      hints,
    },
    deps.market,
  )
}

export async function readCapacity(deps: ProviderDeps): Promise<NodeCapacityReport> {
  assertAllowedInCatalog(deps.policy, deps.catalog)
  return nodeCapacity(catalogModels(deps.policy, deps.catalog), deps.capacity)
}

export async function planServing(
  deps: ProviderDeps,
  hints: ServingHint[] = [],
): Promise<ServingPlan> {
  const snapshot = await readMarket(deps, hints)
  const capacity = await readCapacity(deps)
  const current = await readServing(deps.dir)
  const decision = decideServing(
    servingMarketOf(snapshot),
    capacity,
    deps.policy,
    deps.catalog,
    current ? { model: current.model } : null,
  )
  return { snapshot, capacity, current, decision }
}

export type SavedDecision = {
  decision: ServingDecision
  decidedAt: string
  hints: ServingHint[]
  snapshot: MarketSnapshot
  capacity: NodeCapacityReport
  current: ServingRecord | null
}

export type ProposedServing = SavedDecision & { path: string }

export type LatestDecision = { decisionId: string; decidedAt: string }

const decisionIdPattern = /^serve-[0-9a-f]{16}$/

export const latestPathOf = (dir: string): string => join(decisionsDirOf(dir), 'latest.json')

export const decisionPathOf = (dir: string, decisionId: string): string =>
  join(decisionsDirOf(dir), `${decisionId}.json`)

export async function proposeServing(
  deps: ProviderDeps,
  hints: ServingHint[] = [],
): Promise<ProposedServing> {
  const plan = await planServing(deps, hints)
  const decidedAt = new Date(deps.now()).toISOString()
  const saved: SavedDecision = {
    decision: plan.decision,
    decidedAt,
    hints: hints.map((hint) => ({ ...hint, reason: hint.reason.trim() })),
    snapshot: plan.snapshot,
    capacity: plan.capacity,
    current: plan.current,
  }
  const path = decisionPathOf(deps.dir, plan.decision.decisionId)
  await writeJsonAtomic(path, saved)
  await writeJsonAtomic(latestPathOf(deps.dir), {
    decisionId: plan.decision.decisionId,
    decidedAt,
  } satisfies LatestDecision)
  return { ...saved, path }
}

function unknownDecision(decisionId: string): never {
  throw new ToolsError('decision_unknown', `no saved decision ${decisionId}`)
}

export async function readDecision(dir: string, decisionId: string): Promise<SavedDecision> {
  if (!decisionIdPattern.test(decisionId)) unknownDecision(decisionId)
  const saved = await readJsonFile(decisionPathOf(dir, decisionId))
  if (saved === null) unknownDecision(decisionId)
  if (
    !isRecord(saved) ||
    !isRecord(saved.decision) ||
    saved.decision.decisionId !== decisionId ||
    typeof saved.decidedAt !== 'string'
  ) {
    throw new ToolsError('record_failed', `the saved decision ${decisionId} is malformed`)
  }
  return saved as SavedDecision
}

export async function readLatest(dir: string): Promise<LatestDecision | null> {
  const latest = await readJsonFile(latestPathOf(dir))
  if (latest === null) return null
  if (!isRecord(latest) || typeof latest.decisionId !== 'string') {
    throw new ToolsError('record_failed', `${latestPathOf(dir)} is malformed`)
  }
  return { decisionId: latest.decisionId, decidedAt: String(latest.decidedAt) }
}

export type GatewayCheck = {
  url: string
  reachable: boolean
  models: string[] | null
  servesModel: boolean | null
  referencePrice: string | null
  payTo: string | null
  detail: string | null
}

export type ServingStatus = { serving: ServingRecord | null; gateway: GatewayCheck }

export const chatEndpointOf = (gatewayUrl: string): string =>
  `${gatewayUrl.replace(/\/+$/, '')}/v1/chat/completions`

function detailOf(error: unknown): string {
  return error instanceof ToolsError ? `${error.reason}: ${error.detail}` : String(error)
}

export async function checkGateway(
  deps: Pick<ProviderDeps, 'market' | 'gatewayUrl'>,
  model: string | null,
  referenceTier: number,
): Promise<GatewayCheck> {
  const url = deps.gatewayUrl
  const endpoint = chatEndpointOf(url)
  const check: GatewayCheck = {
    url,
    reachable: false,
    models: null,
    servesModel: null,
    referencePrice: null,
    payTo: null,
    detail: null,
  }
  try {
    check.models = await deps.market.models(endpoint)
    check.reachable = true
  } catch (error) {
    check.detail = detailOf(error)
    return check
  }
  if (model === null) return check
  check.servesModel = check.models.includes(model)
  if (!check.servesModel) {
    check.detail = `the gateway does not list ${model}`
    return check
  }
  try {
    const quote = await deps.market.quote(endpoint, model, referenceTier)
    check.referencePrice = quote.amount.toString()
    check.payTo = quote.payTo
  } catch (error) {
    check.detail = detailOf(error)
  }
  return check
}

export async function servingStatus(deps: ProviderDeps): Promise<ServingStatus> {
  const serving = await readServing(deps.dir)
  const gateway = await checkGateway(deps, serving?.model ?? null, deps.policy.referenceTierTokens)
  return { serving, gateway }
}
