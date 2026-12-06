import { type CapacityDeps, type NodeCapacityReport, nodeCapacity } from './node-capacity.ts'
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
import { readServing, type ServingRecord } from './provider-store.ts'
import { decideServing, type ServingDecision } from './serving-decision.ts'

export type ProviderDeps = {
  policy: ProviderPolicy
  catalog: CatalogModel[]
  market: MarketDeps
  capacity: CapacityDeps
  dir: string
  now: () => number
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
