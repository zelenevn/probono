import { parseArgs } from 'node:util'
import { assertTestnet, type CliContext, formatUsdc, required, UsageError } from './cli-support.ts'
import { ToolsError } from './errors.ts'
import { executeSwapFor, proposeSwapFor, treasuryQuoteFor } from './operations.ts'
import type { TreasuryQuote } from './treasury.ts'
import { formatHbar, hbarUnits, type SwapAction, swapActions } from './treasury-policy.ts'

export const treasuryUsage = `  probono swap-quote     [--hbar <amount>]
  probono swap-propose   --action full|partial|wait|skip --hbar <amount> --reason <text>
  probono swap-execute   --decision <id>`

const options = {
  hbar: { type: 'string' },
  action: { type: 'string' },
  reason: { type: 'string' },
  decision: { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const treasuryCommands = new Set(['swap-quote', 'swap-propose', 'swap-execute'])

export function parseTreasuryArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  return values
}

function parseHbar(text: string): bigint {
  const units = hbarUnits(text)
  if (units === null) throw new UsageError(`not an HBAR amount: ${JSON.stringify(text)}`)
  return units
}

function parseAction(text: string): SwapAction {
  if (!(swapActions as readonly string[]).includes(text)) {
    throw new UsageError(`--action must be one of ${swapActions.join(', ')}`)
  }
  return text as SwapAction
}

function printQuote(quote: TreasuryQuote, context: CliContext): void {
  const { inputs } = quote
  const print = context.stdout
  print(`hbar        ${formatHbar(inputs.hbarBalance)} HBAR`)
  print(`usdc        ${formatUsdc(inputs.usdcBalance)} USDC`)
  for (const request of inputs.requests) {
    const status = request.passed ? 'verified' : 'NOT verified'
    print(
      `request     ${request.grantId} ${status}, gap ${formatUsdc(request.gap)} USDC, mandate allows ${formatUsdc(request.allowed)} USDC, fund by ${request.fundBy}`,
    )
  }
  print(`needed      ${formatUsdc(quote.usdcNeeded)} USDC`)
  if (quote.hbarForNeed !== null) print(`for need    ${formatHbar(quote.hbarForNeed)} HBAR`)
  print(
    `quote       ${formatHbar(inputs.quote.hbarIn)} HBAR -> ${formatUsdc(inputs.quote.usdcOut)} USDC at ${inputs.quote.at}`,
  )
  print(
    `reference   ${formatUsdc(quote.referenceUsdcOut)} USDC at Hedera's rate (${inputs.reference.centEquivalent} cents per ${inputs.reference.hbarEquivalent} HBAR), ${quote.deviationBps} bps away`,
  )
  print(
    `swapped     ${formatHbar(inputs.swapped24h)} HBAR in 24 h (ledger ${formatHbar(quote.swapped.ledger)}, published ${formatHbar(quote.swapped.published)}, pending ${formatHbar(quote.swapped.pending)})`,
  )
}

async function runQuote(values: Values, context: CliContext): Promise<void> {
  const amount = values.hbar === undefined ? null : parseHbar(values.hbar)
  printQuote(await treasuryQuoteFor(context, amount), context)
}

async function runPropose(values: Values, context: CliContext): Promise<void> {
  const proposed = await proposeSwapFor(context, {
    action: parseAction(required(values.action, 'action')),
    amount: parseHbar(required(values.hbar, 'hbar')),
    reason: required(values.reason, 'reason'),
  })
  const print = context.stdout
  print(`decision    ${proposed.decisionId}`)
  print(`verdict     ${proposed.verdict.verdict}`)
  if (proposed.verdict.verdict === 'rejected') {
    print(`failed rule ${proposed.verdict.failedRule}: ${proposed.verdict.detail}`)
  } else if (proposed.verdict.minOut > 0n) {
    print(`minimum     ${formatUsdc(proposed.verdict.minOut)} USDC`)
  }
  print(`published   ${proposed.decision.txId} (sequence ${proposed.decision.sequenceNumber})`)
  print(`hashscan    ${proposed.decision.hashscanUrl}`)
  if (proposed.verdict.verdict === 'rejected') {
    throw new ToolsError(
      'decision_rejected',
      `the policy rejected the proposal: ${proposed.verdict.failedRule}`,
    )
  }
}

async function runExecute(values: Values, context: CliContext): Promise<void> {
  const executed = await executeSwapFor(context, required(values.decision, 'decision'))
  const print = context.stdout
  print(
    `swapped     ${formatHbar(executed.hbarIn)} HBAR -> ${formatUsdc(executed.usdcOut)} USDC (minimum ${formatUsdc(executed.minOut)})`,
  )
  print(`transaction ${executed.transactionId}`)
  print(`hashscan    ${executed.hashscanUrl}`)
  print(`published   ${executed.swap.txId} (sequence ${executed.swap.sequenceNumber})`)
}

export async function runTreasuryCommand(
  command: string,
  values: Values,
  context: CliContext,
): Promise<void> {
  assertTestnet(context.env)
  if (command === 'swap-quote') return runQuote(values, context)
  if (command === 'swap-propose') return runPropose(values, context)
  return runExecute(values, context)
}
