import {
  formatHbar,
  formatUsdc,
  type MarketSnapshot,
  type NodeCapacityReport,
  type RankedModel,
  type ServingDecision,
  taskClasses,
} from '@probono/tools'
import { z } from 'zod'
import { applicationTools } from './application-tools.ts'
import { grantId, model, noInput, REFUSALS_ARE_RESULTS } from './fields.ts'
import { defineTool, type ToolSpec } from './tools.ts'

function signedUsdc(text: string | null): string | null {
  if (text === null) return null
  const units = BigInt(text)
  return units < 0n ? `-${formatUsdc(-units)}` : formatUsdc(units)
}

function snapshotData(snapshot: MarketSnapshot) {
  return {
    readAt: snapshot.readAt,
    lookbackHours: snapshot.lookbackHours,
    referenceTierTokens: snapshot.referenceTierTokens,
    models: snapshot.models.map((entry) => ({
      model: entry.model,
      paidCalls: entry.paid,
      avgOutTokens: entry.avgOut,
      openCalls: entry.open,
      planPricesUsdc: entry.planPrices.map((price) => formatUsdc(BigInt(price))),
      competitors: entry.competitors.map((competitor) => ({
        provider: competitor.provider,
        unitPriceUsdc: formatUsdc(BigInt(competitor.unitPrice)),
        readAt: competitor.readAt,
      })),
      hintedCalls: entry.hinted,
      hints: entry.hints,
    })),
    unreachable: snapshot.unreachable,
    skipped: snapshot.skipped,
    sources: snapshot.sources,
  }
}

function capacityData(capacity: NodeCapacityReport) {
  return {
    ollamaUrl: capacity.ollamaUrl,
    totalMemoryGb: (capacity.totalMemoryBytes / 1e9).toFixed(2),
    installed: capacity.installed,
    installedCatalog: capacity.installedCatalog,
    loaded: capacity.loaded,
    benchmarks: capacity.benchmarks,
    speeds: capacity.speeds,
    estimatedFrom: capacity.estimatedFrom,
  }
}

function rankingData(entry: RankedModel) {
  return {
    model: entry.model,
    sizeGb: entry.sizeGb,
    speed: entry.speed,
    feasible: entry.feasible,
    infeasibleReason: entry.infeasibleReason,
    topTier: entry.topTier,
    demandPerHour: entry.demandPerHour,
    share: entry.share,
    unitPriceUsdc: formatUsdc(BigInt(entry.unitPrice)),
    capacityPerHour: entry.capacityPerHour,
    expectedPerHour: entry.expectedPerHour,
    profitPerHourUsdc: signedUsdc(entry.profitPerHour),
  }
}

function nextStep(decision: ServingDecision): string {
  if (decision.verdict === 'serve') {
    return `Call apply_serving with decision_id ${decision.decisionId} to serve ${decision.model} at these prices.`
  }
  if (decision.verdict === 'keep') {
    return 'Nothing to change: the node keeps the model it serves. Report the ranking and the reason.'
  }
  return 'Nothing would pay now; idle is a correct result. Report the ranking and the reason; do not apply anything.'
}

export function decisionData(decision: ServingDecision) {
  return {
    decisionId: decision.decisionId,
    verdict: decision.verdict,
    reason: decision.reason,
    model: decision.model,
    pricesUsdc:
      decision.prices?.map((tier) => ({
        maxOutputTokens: tier.max_output_tokens,
        usdc: formatUsdc(BigInt(tier.amount)),
      })) ?? null,
    maxInFlight: decision.maxInFlight,
    referenceTierTokens: decision.referenceTierTokens,
    expected: decision.expected
      ? {
          callsPerHour: decision.expected.callsPerHour,
          profitPerHourUsdc: signedUsdc(decision.expected.profitPerHour),
        }
      : null,
    ranking: decision.ranking.map(rankingData),
    policyHash: decision.policyHash,
    inputsHash: decision.inputsHash,
  }
}

const marketSnapshotTool = defineTool({
  name: 'market_snapshot',
  title: 'Read the market for open models',
  description: `Read what labs pay for and who already sells it, for every open model in the catalog the owner allows: calls paid in the lookback window and their mean output, calls live grants still plan and at what unit prices (from the indexer), and every other active provider that serves the model with its price for the reference tier (from each gateway's own 402). Providers that did not answer within 5 s are named as unreachable and are not counted as competitors. Every figure carries its source and the time it was read. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: noInput,
  run: async (_input, { backend }) => ({ data: snapshotData(await backend.marketSnapshot()) }),
})

const nodeCapacityTool = defineTool({
  name: 'node_capacity',
  title: 'Measure what this machine can run',
  description: `Read this node's model server: total memory, the models installed, the models loaded with the memory the server reports, and for each installed catalog model its speed in output tokens per second from a fixed benchmark run twice (the slower kept; cached for a day). A catalog model that is not installed gets a speed estimated from the fastest measured one by parameter count, marked estimated; with no catalog model installed nothing can be estimated. Free; it may take a minute the first time. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: noInput,
  run: async (_input, { backend }) => ({ data: capacityData(await backend.nodeCapacity()) }),
})

const hint = z.object({
  grant_id: grantId,
  model: model.describe('A catalog model that could serve the task, like qwen2.5-coder:7b'),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('One sentence: why this open model suits the grant’s task'),
})

const proposeServingTool = defineTool({
  name: 'propose_serving',
  title: 'Propose which open model this node serves, decided by the owner’s fixed function',
  description: `Read the market and the node, then run the owner’s fixed decision function on them and save the decision. Optional hints say that a live grant whose plan names another model has a task an open catalog model could do (task classes: ${taskClasses.join(', ')}), with one sentence why; a hint counts only at the policy’s substitution weight, and a hint for a grant that is not live or a model outside the catalog is refused. The function, not you, chooses: serve (with the model, the price for every tier and the expected profit), keep (the node already serves the best model, or the better one is not better by the switch threshold) or idle (nothing feasible, no demand or no profit), with the full ranking. Returns the decision ID that apply_serving needs. Changes nothing on the node. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({
    hints: z.array(hint).max(20).default([]).describe('Optional: tasks an open model could serve'),
  }),
  run: async (input, { backend }) => {
    const proposed = await backend.proposeServing(
      input.hints.map((entry) => ({
        grantId: entry.grant_id,
        model: entry.model,
        reason: entry.reason,
      })),
    )
    return {
      data: {
        ...decisionData(proposed.decision),
        decidedAt: proposed.decidedAt,
        hints: proposed.hints,
        unreachable: proposed.snapshot.unreachable,
        servingNow: proposed.current?.model ?? null,
        next: nextStep(proposed.decision),
      },
    }
  },
})

const servingStatusTool = defineTool({
  name: 'serving_status',
  title: 'What this node serves now',
  description: `Read what this node serves according to its last applied decision (the model, its tier prices, the decision and when it was applied), and ask the node’s own gateway whether it answers, which models it lists and, for the served model, the price and payee of its 402 for the reference tier. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: noInput,
  run: async (_input, { backend }) => {
    const status = await backend.servingStatus()
    return {
      data: {
        serving: status.serving,
        gateway: {
          ...status.gateway,
          referencePriceUsdc:
            status.gateway.referencePrice === null
              ? null
              : formatUsdc(BigInt(status.gateway.referencePrice)),
        },
      },
    }
  },
})

const servingDecisionId = z
  .string()
  .regex(/^serve-[0-9a-f]{16}$/)
  .describe('The decision ID propose_serving returned, like serve-0123456789abcdef')

const applyServingTool = defineTool({
  name: 'apply_serving',
  title: 'Serve the model a decision chose, at its prices',
  description: `Apply one serve decision by its ID; the only tool that changes the node. Refused unless the decision is the newest, its verdict is serve, it is younger than the policy allows and the policy file has not changed since. It pulls the model if it is missing (model_unavailable, nothing else touched, if that fails), measures the model’s real speed and runs the decision function again (decision_changed, nothing touched, if the answer is no longer serve for this model), writes the gateway’s price file, keeping the previous one, recreates the gateway’s container and checks that the gateway lists the model and that its 402 for the reference tier asks the decided price for this provider’s account. If the restart or the check fails, the previous prices are put back and the gateway restarted, and apply_failed says whether that worked. Refused while the agent is paused; counts as one call of the session; logged before and after. ${REFUSALS_ARE_RESULTS}`,
  kind: 'post',
  countsCall: true,
  input: z.object({ decision_id: servingDecisionId }),
  run: async (input, { backend }) => {
    const applied = await backend.applyServing(input.decision_id)
    const { gateway } = applied
    return {
      data: {
        decisionId: applied.decisionId,
        model: applied.model,
        previousModel: applied.previousModel,
        changed: applied.changed,
        pricesUsdc: applied.prices.map((tier) => ({
          maxOutputTokens: tier.max_output_tokens,
          usdc: formatUsdc(BigInt(tier.amount)),
        })),
        maxInFlight: applied.maxInFlight,
        measuredTokensPerSecond: applied.measuredTokensPerSecond,
        gateway: {
          url: gateway.url,
          reachable: gateway.reachable,
          models: gateway.models,
          referencePriceUsdc:
            gateway.referencePrice === null ? null : formatUsdc(BigInt(gateway.referencePrice)),
          payTo: gateway.payTo,
        },
        ownerTodo: applied.ownerTodo,
        marketSees:
          'The market finds the model under this provider’s name only after the registry admin updates its models record.',
      },
    }
  },
})

const providerEarningsTool = defineTool({
  name: 'provider_earnings',
  title: 'What this provider earned, from the ledger',
  description: `Report what this provider earned in the last since_hours (default 24): the USDC the Mirror Node shows credited to the provider’s account and how many credits, and the HBAR fees the account paid, which are ledger facts; beside them the owner’s declared cost for the hours the node served under the applied decision, which is the owner’s own figure, the profit (USDC revenue less that cost; HBAR fees not included) and what the applied decision expected for the same hours. Free and read-only. ${REFUSALS_ARE_RESULTS}`,
  kind: 'read',
  input: z.object({
    since_hours: z
      .number()
      .int()
      .min(1)
      .max(720)
      .default(24)
      .describe('The window in hours, 1 to 720; default 24'),
  }),
  run: async (input, { backend }) => {
    const earnings = await backend.providerEarnings(input.since_hours)
    const part = earnings.sinceDecision
    const before = earnings.beforeDecision
    return {
      data: {
        account: earnings.account,
        sinceHours: earnings.sinceHours,
        from: earnings.from,
        until: earnings.until,
        serving: earnings.serving,
        sinceDecision: part
          ? {
              from: part.from,
              hours: part.hours,
              revenue: {
                usdc: formatUsdc(part.revenue.units),
                credits: part.revenue.credits,
                kind: 'ledger fact',
                source: part.revenue.source,
              },
              fees: {
                hbar: formatHbar(part.fees.tinybar),
                usdc: formatUsdc(part.fees.usdcUnits),
                transactions: part.fees.transactions,
                kind: 'ledger fact, converted at the exchange rate below',
                source: part.fees.source,
              },
              feePerCreditUsdc:
                part.feePerCreditUnits === null ? null : formatUsdc(part.feePerCreditUnits),
              cost: {
                usdc: formatUsdc(part.cost.units),
                costPerHourUsdc: part.cost.costPerHourUsdc,
                kind: 'owner’s figure',
                source: part.cost.source,
              },
              profitUsdc: signedUsdc(part.profit.units.toString()),
              profitIs: 'revenue less fees less the owner’s declared cost',
              expected: {
                profitUsdc: signedUsdc(part.expected.profitUnits.toString()),
                calls: part.expected.calls,
                decisionId: part.expected.decisionId,
              },
            }
          : null,
        sinceDecisionNote: earnings.sinceDecisionNote,
        exchangeRate: earnings.exchangeRate,
        warnings: earnings.warnings,
        beforeDecision: {
          from: before.from,
          until: before.until,
          revenueUsdc: formatUsdc(before.revenue.units),
          credits: before.revenue.credits,
          feesHbar: formatHbar(before.fees.tinybar),
          feesUsdc: formatUsdc(before.fees.usdcUnits),
          feeTransactions: before.fees.transactions,
          feePerCreditUsdc:
            before.feePerCreditUnits === null ? null : formatUsdc(before.feePerCreditUnits),
          note: before.note,
        },
      },
    }
  },
})

export const providerTools: readonly ToolSpec[] = [
  marketSnapshotTool,
  nodeCapacityTool,
  proposeServingTool,
  servingStatusTool,
  applyServingTool,
  providerEarningsTool,
  ...applicationTools,
]
