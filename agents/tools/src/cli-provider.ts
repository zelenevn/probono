import { parseArgs } from 'node:util'
import {
  assertTestnet,
  type CliContext,
  formatUsdc,
  integerOption,
  required,
  UsageError,
} from './cli-support.ts'
import { applyServingFor, providerEarningsFor, providerPlanFor } from './operations.ts'
import type { AppliedServing } from './provider-apply.ts'
import type { ProviderEarnings } from './provider-earnings.ts'
import type { ServingPlan } from './provider-serving.ts'
import type { RankedModel, ServingDecision, TierPrice } from './serving-decision.ts'
import { formatHbar } from './treasury-policy.ts'

export const providerUsage = `  probono provider-plan     [--json]
  probono provider-apply    --decision <id>
  probono provider-earnings [--hours <n>]`

const options = {
  json: { type: 'boolean' },
  decision: { type: 'string' },
  hours: { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const providerCommands = new Set(['provider-plan', 'provider-apply', 'provider-earnings'])

export function parseProviderArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  if (positionals[0] === 'provider-apply') required(values.decision, 'decision')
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

function tiersText(prices: TierPrice[]): string {
  return `${prices.map((tier) => `${tier.max_output_tokens}: ${formatUsdc(BigInt(tier.amount))}`).join(', ')} USDC`
}

export function printApplied(applied: AppliedServing, context: CliContext): void {
  const print = context.stdout
  const { gateway } = applied
  print(`applied     ${applied.decisionId}`)
  print(`model       ${applied.model} (was ${applied.previousModel ?? 'nothing'})`)
  print(`prices      ${tiersText(applied.prices)}`)
  print(`in flight   ${applied.maxInFlight}`)
  print(`speed       ${applied.measuredTokensPerSecond} tokens per second, measured`)
  const price = gateway.referencePrice === null ? '-' : formatUsdc(BigInt(gateway.referencePrice))
  print(
    `gateway     ${gateway.url} lists ${applied.model}; its 402 asks ${price} USDC to ${gateway.payTo}`,
  )
  print(`price file  ${applied.pricesPath}`)
  for (const todo of applied.ownerTodo) print(`owner todo  ${todo}`)
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

export function printEarnings(earnings: ProviderEarnings, context: CliContext): void {
  const print = context.stdout
  print(`window      ${earnings.sinceHours} h, from ${earnings.from} to ${earnings.until}`)
  print(`account     ${earnings.account}`)
  const part = earnings.sinceDecision
  const serving = earnings.serving
  if (!part || !serving) {
    print(`profit      none: ${earnings.sinceDecisionNote}`)
  } else {
    print(
      `since       ${part.from}, ${part.hours} h of ${serving.model} under ${serving.decisionId}`,
    )
    print(
      `revenue     ${formatUsdc(part.revenue.units)} USDC in ${plural(part.revenue.credits, 'credit')} (${part.revenue.source})`,
    )
    print(
      `fees        ${formatHbar(part.fees.tinybar)} HBAR in ${plural(part.fees.transactions, 'transaction')} paid by the account (ledger fact), ${formatUsdc(part.fees.usdcUnits)} USDC at the rate below`,
    )
    if (part.feePerCreditUnits !== null) {
      print(`per credit  ${formatUsdc(part.feePerCreditUnits)} USDC of fees for each credit`)
    }
    print(
      `cost        ${formatUsdc(part.cost.units)} USDC (owner’s figure: ${part.cost.costPerHourUsdc} USDC/h)`,
    )
    print(
      `profit      ${signedUsdc(part.profit.units.toString())} USDC (revenue less fees less the owner’s cost)`,
    )
    print(
      `expected    ${signedUsdc(part.expected.profitUnits.toString())} USDC profit, ${part.expected.calls} calls (decision ${part.expected.decisionId})`,
    )
  }
  for (const warning of earnings.warnings) context.stderr(`warning     ${warning}`)
  const before = earnings.beforeDecision
  const rate = earnings.exchangeRate
  print(
    `rate        ${rate.centEquivalent} US cents per ${rate.hbarEquivalent} HBAR, read ${rate.readAt} (${rate.source})`,
  )
  print(
    `before      ${formatUsdc(before.revenue.units)} USDC in ${plural(before.revenue.credits, 'credit')} and ${formatHbar(before.fees.tinybar)} HBAR in ${plural(before.fees.transactions, 'transaction')}, ${before.from} to ${before.until}: ${before.note}`,
  )
}

export async function runProviderCommand(
  command: string,
  values: Values,
  context: CliContext,
): Promise<void> {
  assertTestnet(context.env)
  if (command === 'provider-apply') {
    printApplied(await applyServingFor(context, required(values.decision, 'decision')), context)
    return
  }
  if (command === 'provider-earnings') {
    const hours = integerOption(values.hours, 'hours', 24)
    if (hours < 1 || hours > 720) throw new UsageError('--hours must be from 1 to 720')
    printEarnings(await providerEarningsFor(context, hours), context)
    return
  }
  return runPlan(values, context)
}
