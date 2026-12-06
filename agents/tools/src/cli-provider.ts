import { parseArgs } from 'node:util'
import { assertTestnet, type CliContext, formatUsdc, UsageError } from './cli-support.ts'
import { providerPlanFor } from './operations.ts'
import type { ServingPlan } from './provider-serving.ts'
import type { RankedModel, ServingDecision } from './serving-decision.ts'

export const providerUsage = `  probono provider-plan  [--json]`

const options = {
  json: { type: 'boolean' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const providerCommands = new Set(['provider-plan'])

export function parseProviderArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  return values
}

export function signedUsdc(text: string): string {
  const units = BigInt(text)
  return units < 0n ? `-${formatUsdc(-units)}` : formatUsdc(units)
}

const columns: [string, number][] = [
  ['model', 18],
  ['size', 9],
  ['speed tok/s', 20],
  ['top', 6],
  ['demand/h', 10],
  ['share', 7],
  ['price', 10],
  ['cap/h', 10],
  ['exp/h', 9],
  ['profit/h', 10],
]

function row(cells: string[]): string {
  return cells
    .map((cell, index) => cell.padEnd((columns[index] as [string, number])[1]))
    .join(' ')
    .trimEnd()
}

function rankingRow(entry: RankedModel): string {
  const speed = entry.speed ? `${entry.speed.tokensPerSecond} ${entry.speed.source}` : '-'
  return row([
    entry.model,
    `${entry.sizeGb} GB`,
    speed,
    entry.topTier === null ? '-' : String(entry.topTier),
    entry.demandPerHour,
    entry.share,
    formatUsdc(BigInt(entry.unitPrice)),
    entry.capacityPerHour ?? '-',
    entry.expectedPerHour ?? '-',
    entry.profitPerHour === null
      ? (entry.infeasibleReason ?? '-')
      : signedUsdc(entry.profitPerHour),
  ])
}

function verdictText(decision: ServingDecision): string {
  if (decision.verdict === 'serve') return `serve ${decision.model}`
  if (decision.verdict === 'keep') return `keep ${decision.model} (${decision.reason})`
  return `idle (${decision.reason})`
}

export function printPlan(plan: ServingPlan, context: CliContext): void {
  const print = context.stdout
  const { decision, snapshot } = plan
  print(row(columns.map(([name]) => name)))
  for (const entry of decision.ranking) print(rankingRow(entry))
  print('')
  print('prices are USDC for the reference tier; profit is USDC per hour')
  print(`serving     ${plan.current ? plan.current.model : 'nothing'}`)
  print(`verdict     ${verdictText(decision)}`)
  if (decision.prices) {
    const tiers = decision.prices.map(
      (tier) => `${tier.max_output_tokens}: ${formatUsdc(BigInt(tier.amount))}`,
    )
    print(`prices      ${tiers.join(', ')} USDC`)
  }
  if (decision.expected) {
    print(
      `expected    ${decision.expected.callsPerHour} calls/h, profit ${signedUsdc(decision.expected.profitPerHour)} USDC/h`,
    )
  }
  print(`decision    ${decision.decisionId}`)
  print(`policy      ${decision.policyHash}`)
  print(`inputs      ${decision.inputsHash}`)
  for (const entry of snapshot.unreachable) {
    print(`unreachable ${entry.provider} (${entry.endpoint}): ${entry.detail}`)
  }
  for (const entry of snapshot.skipped) {
    print(`skipped     ${entry.provider} (${entry.reason}): ${entry.detail}`)
  }
}

async function runPlan(values: Values, context: CliContext): Promise<void> {
  const plan = await providerPlanFor(context)
  if (values.json) {
    context.stdout(JSON.stringify(plan, null, 2))
    return
  }
  printPlan(plan, context)
}

export async function runProviderCommand(
  _command: string,
  values: Values,
  context: CliContext,
): Promise<void> {
  assertTestnet(context.env)
  return runPlan(values, context)
}
