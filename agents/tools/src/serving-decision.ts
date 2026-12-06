import { canonicalize, sha256Hex } from '@probono/shared'
import { smallest } from './amounts.ts'
import {
  type CatalogModel,
  catalogModels,
  OUTPUT_TIERS,
  type ProviderPolicy,
  providerPolicyHash,
} from './provider-policy.ts'

const BPS = 10_000n
const MS_PER_HOUR = 3_600_000n
const MILLI = 1_000n
const SHOWN_PLACES = 3

export type ModelMarket = {
  model: string
  paid: number
  avgOut: number | null
  open: number
  planPrices: bigint[]
  competitors: bigint[]
  hinted: number
}

export type ServingMarket = { models: ModelMarket[] }

export type SpeedSource = 'measured' | 'estimated'

export type ModelSpeed = { model: string; tokensPerSecond: number; source: SpeedSource }

export type NodeCapacity = {
  totalMemoryBytes: number
  installed: string[]
  speeds: ModelSpeed[]
}

export type CurrentServing = { model: string }

export type InfeasibleReason = 'too_large' | 'no_benchmark' | 'too_slow'

export type ServingVerdict = 'serve' | 'keep' | 'idle'

export type VerdictReason =
  | 'no_demand'
  | 'no_feasible_model'
  | 'unprofitable'
  | 'below_switch_gain'
  | 'current_is_best'

export type TierPrice = { max_output_tokens: number; amount: string }

export type RankedModel = {
  model: string
  sizeGb: number
  speed: { tokensPerSecond: number; source: SpeedSource } | null
  feasible: boolean
  infeasibleReason: InfeasibleReason | null
  topTier: number | null
  demandPerHour: string
  share: string
  unitPrice: string
  capacityPerHour: string | null
  expectedPerHour: string | null
  profitPerHour: string | null
}

export type ServingDecision = {
  decisionId: string
  verdict: ServingVerdict
  reason: VerdictReason | null
  model: string | null
  prices: TierPrice[] | null
  maxInFlight: number
  referenceTierTokens: number
  expected: { callsPerHour: string; profitPerHour: string } | null
  ranking: RankedModel[]
  policyHash: string
  inputsHash: string
}

type Ratio = { num: bigint; den: bigint }

type Evaluated = {
  entry: RankedModel
  candidate: CatalogModel
  demand: Ratio
  unitPrice: bigint
  expected: Ratio | null
  profit: bigint | null
}

const emptyMarket = (model: string): ModelMarket => ({
  model,
  paid: 0,
  avgOut: null,
  open: 0,
  planPrices: [],
  competitors: [],
  hinted: 0,
})

function ratioText({ num, den }: Ratio): string {
  const scale = 10n ** BigInt(SHOWN_PLACES)
  const scaled = (num * scale) / den
  const whole = scaled / scale
  const fraction = (scaled % scale).toString().padStart(SHOWN_PLACES, '0')
  return `${whole}.${fraction}`
}

function lesser(first: Ratio, second: Ratio): Ratio {
  return first.num * second.den <= second.num * first.den ? first : second
}

function scaledInt(value: number, scale: number): bigint {
  return BigInt(Math.round(value * scale))
}

function sorted(amounts: bigint[]): bigint[] {
  return [...amounts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function median(amounts: bigint[]): bigint {
  const ordered = sorted(amounts)
  const middle = Math.floor(ordered.length / 2)
  const upper = ordered[middle] as bigint
  if (ordered.length % 2 === 1) return upper
  return ((ordered[middle - 1] as bigint) + upper) / 2n
}

function ceilDiv(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den
}

export function unitPriceFor(figures: ModelMarket, policy: ProviderPolicy): bigint {
  let price: bigint
  if (figures.competitors.length > 0) {
    const lowest = smallest(...(figures.competitors as [bigint, ...bigint[]]))
    price = (lowest * (BPS - BigInt(policy.undercutBps))) / BPS
  } else if (figures.planPrices.length > 0) {
    price = median(figures.planPrices)
  } else {
    price = policy.defaultUnitPrice
  }
  if (price < policy.minUnitPrice) price = policy.minUnitPrice
  if (price > policy.maxUnitPrice) price = policy.maxUnitPrice
  const floor = ceilDiv(policy.feePerCall * (BPS + BigInt(policy.minMarginBps)), BPS)
  return price < floor ? floor : price
}

function topTierFor(speedMilli: bigint, policy: ProviderPolicy): number | null {
  const fits = OUTPUT_TIERS.filter(
    (tier) => BigInt(tier) * MILLI <= BigInt(policy.maxAnswerSeconds) * speedMilli,
  )
  return fits.length > 0 ? (fits[fits.length - 1] as number) : null
}

export function tierPrices(unitPrice: bigint, topTier: number, referenceTier: number): TierPrice[] {
  return OUTPUT_TIERS.filter((tier) => tier <= topTier).map((tier) => ({
    max_output_tokens: tier,
    amount: ceilDiv(unitPrice * BigInt(tier), BigInt(referenceTier)).toString(),
  }))
}

function evaluate(
  candidate: CatalogModel,
  figures: ModelMarket,
  speed: ModelSpeed | undefined,
  policy: ProviderPolicy,
): Evaluated {
  const weightBps = scaledInt(policy.substitutionWeight, 10_000)
  const demand: Ratio = {
    num: BigInt(figures.paid + figures.open) * BPS + weightBps * BigInt(figures.hinted),
    den: BigInt(policy.lookbackHours) * BPS,
  }
  const sellers = BigInt(figures.competitors.length + 1)
  const share: Ratio = { num: 1n, den: sellers }
  const unitPrice = unitPriceFor(figures, policy)
  const speedMilli = speed ? scaledInt(speed.tokensPerSecond, 1_000) : 0n
  const tooLarge = Math.round(candidate.sizeGb * 100) > Math.round(policy.maxModelGb * 100)
  const topTier = speedMilli > 0n ? topTierFor(speedMilli, policy) : null
  let infeasibleReason: InfeasibleReason | null = null
  if (tooLarge) infeasibleReason = 'too_large'
  else if (speedMilli <= 0n) infeasibleReason = 'no_benchmark'
  else if (topTier === null || topTier < policy.referenceTierTokens) infeasibleReason = 'too_slow'
  const entry: RankedModel = {
    model: candidate.tag,
    sizeGb: candidate.sizeGb,
    speed: speed ? { tokensPerSecond: speed.tokensPerSecond, source: speed.source } : null,
    feasible: infeasibleReason === null,
    infeasibleReason,
    topTier: infeasibleReason === null ? topTier : null,
    demandPerHour: ratioText(demand),
    share: ratioText(share),
    unitPrice: unitPrice.toString(),
    capacityPerHour: null,
    expectedPerHour: null,
    profitPerHour: null,
  }
  if (infeasibleReason !== null) {
    return { entry, candidate, demand, unitPrice, expected: null, profit: null }
  }
  const avgOut = BigInt(Math.max(figures.avgOut ?? Math.floor(policy.referenceTierTokens / 2), 1))
  const settleMs = scaledInt(policy.settleSeconds, 1_000)
  const capacity: Ratio = {
    num: BigInt(policy.maxInFlight) * MS_PER_HOUR * speedMilli,
    den: avgOut * 1_000_000n + settleMs * speedMilli,
  }
  const reachable: Ratio = { num: demand.num, den: demand.den * sellers }
  const expected = lesser(capacity, reachable)
  const margin = unitPrice - policy.feePerCall
  const profit = (expected.num * margin) / expected.den - policy.costPerHour
  entry.capacityPerHour = ratioText(capacity)
  entry.expectedPerHour = ratioText(expected)
  entry.profitPerHour = profit.toString()
  return { entry, candidate, demand, unitPrice, expected, profit }
}

function byRank(first: Evaluated, second: Evaluated): number {
  if (first.profit !== null && second.profit !== null && first.profit !== second.profit) {
    return first.profit > second.profit ? -1 : 1
  }
  if ((first.profit === null) !== (second.profit === null)) return first.profit === null ? 1 : -1
  if (first.candidate.sizeGb !== second.candidate.sizeGb) {
    return first.candidate.sizeGb - second.candidate.sizeGb
  }
  return first.candidate.tag < second.candidate.tag ? -1 : 1
}

function figuresOf(market: ServingMarket, tag: string): ModelMarket {
  return market.models.find((figures) => figures.model === tag) ?? emptyMarket(tag)
}

function inputsDocument(
  market: ServingMarket,
  capacity: NodeCapacity,
  policy: ProviderPolicy,
  candidates: CatalogModel[],
  current: CurrentServing | null,
) {
  return {
    policyHash: providerPolicyHash(policy),
    ...(current ? { current: current.model } : {}),
    models: [...candidates]
      .sort((a, b) => (a.tag < b.tag ? -1 : 1))
      .map((candidate) => {
        const figures = figuresOf(market, candidate.tag)
        const speed = capacity.speeds.find((entry) => entry.model === candidate.tag)
        return {
          tag: candidate.tag,
          sizeGb: String(candidate.sizeGb),
          parametersBillions: String(candidate.parametersBillions),
          market: {
            paid: figures.paid,
            ...(figures.avgOut === null ? {} : { avgOut: figures.avgOut }),
            open: figures.open,
            planPrices: sorted(figures.planPrices).map(String),
            competitors: sorted(figures.competitors).map(String),
            hinted: figures.hinted,
          },
          ...(speed
            ? {
                speed: {
                  milliTokensPerSecond: Number(scaledInt(speed.tokensPerSecond, 1_000)),
                  source: speed.source,
                },
              }
            : {}),
        }
      }),
  }
}

export function servingInputsHash(
  market: ServingMarket,
  capacity: NodeCapacity,
  policy: ProviderPolicy,
  catalog: CatalogModel[],
  current: CurrentServing | null,
): string {
  const candidates = catalogModels(policy, catalog)
  return sha256Hex(canonicalize(inputsDocument(market, capacity, policy, candidates, current)))
}

function idleReason(feasible: Evaluated[]): VerdictReason {
  if (feasible.length === 0) return 'no_feasible_model'
  return feasible.every((item) => item.demand.num === 0n) ? 'no_demand' : 'unprofitable'
}

function clearsSwitchGain(best: bigint, current: bigint, gainBps: number): boolean {
  const magnitude = current < 0n ? -current : current
  return best * BPS > current * BPS + magnitude * BigInt(gainBps)
}

export function decideServing(
  market: ServingMarket,
  capacity: NodeCapacity,
  policy: ProviderPolicy,
  catalog: CatalogModel[],
  current: CurrentServing | null,
): ServingDecision {
  const candidates = catalogModels(policy, catalog)
  const inputsHash = servingInputsHash(market, capacity, policy, catalog, current)
  const evaluated = candidates
    .map((candidate) =>
      evaluate(
        candidate,
        figuresOf(market, candidate.tag),
        capacity.speeds.find((entry) => entry.model === candidate.tag),
        policy,
      ),
    )
    .sort(byRank)
  const base = {
    decisionId: `serve-${inputsHash.slice(0, 16)}`,
    maxInFlight: policy.maxInFlight,
    referenceTierTokens: policy.referenceTierTokens,
    ranking: evaluated.map((item) => item.entry),
    policyHash: providerPolicyHash(policy),
    inputsHash,
  }
  const withoutChange = (
    verdict: 'idle' | 'keep',
    reason: VerdictReason,
    model: string | null,
  ) => ({
    ...base,
    verdict,
    reason,
    model,
    prices: null,
    expected: null,
  })
  const feasible = evaluated.filter((item) => item.profit !== null)
  const best = feasible[0]
  if (!best || best.profit === null || best.profit <= 0n) {
    return withoutChange('idle', idleReason(feasible), null)
  }
  if (current?.model === best.candidate.tag) {
    return withoutChange('keep', 'current_is_best', current.model)
  }
  const serving = feasible.find((item) => item.candidate.tag === current?.model)
  if (current && serving && serving.profit !== null) {
    if (!clearsSwitchGain(best.profit, serving.profit, policy.minSwitchGainBps)) {
      return withoutChange('keep', 'below_switch_gain', current.model)
    }
  }
  return {
    ...base,
    verdict: 'serve',
    reason: null,
    model: best.candidate.tag,
    prices: tierPrices(best.unitPrice, best.entry.topTier as number, policy.referenceTierTokens),
    expected: {
      callsPerHour: ratioText(best.expected as Ratio),
      profitPerHour: best.profit.toString(),
    },
  }
}
