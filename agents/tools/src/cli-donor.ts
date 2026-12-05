import { parseArgs } from 'node:util'
import {
  assertTestnet,
  type CliContext,
  formatUsdc,
  integerOption,
  parseUsdc,
  required,
  UsageError,
} from './cli-support.ts'
import { ToolsError } from './errors.ts'
import type { ListedRequest } from './list-requests.ts'
import { fundGrantFor, listRequestsFor, verifyRequestFor } from './operations.ts'
import { checkNames, type Verification } from './verify-request.ts'

export const donorUsage = `  probono list-requests  [--after <sequence>]
  probono verify-request --grant <id>
  probono fund-grant     --grant <id> [--amount <usdc>]`

const options = {
  after: { type: 'string' },
  grant: { type: 'string' },
  amount: { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const donorCommands = new Set(['list-requests', 'verify-request', 'fund-grant'])

export function parseDonorArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  return values
}

function describeListed(item: ListedRequest): string[] {
  const { request, view, gap, note } = item
  const budget = formatUsdc(BigInt(request.budget))
  const suffix = note ? ` (${note})` : ''
  return [
    `#${item.sequenceNumber} ${request.grantId} "${request.title}" by ${request.lab} (paid by ${item.payer})`,
    `    account ${request.account}, budget ${budget} USDC, fund by ${request.fundBy}, spend by ${request.spendBy}`,
    `    state ${view ? view.state : 'unknown'}, gap ${formatUsdc(gap)} USDC of ${budget} USDC${suffix}`,
  ]
}

async function runList(values: Values, context: CliContext): Promise<void> {
  const listing = await listRequestsFor(context, integerOption(values.after, 'after', 0))
  for (const item of listing.requests) {
    for (const line of describeListed(item)) context.stdout(line)
  }
  context.stdout(`requests    ${listing.requests.length}`)
  context.stdout(`next        ${listing.nextSequence}`)
}

function printChecks(verification: Verification, context: CliContext): void {
  for (const name of checkNames) {
    const check = verification.checks[name]
    context.stdout(`${name.padEnd(11)} ${check.ok ? 'pass' : 'FAIL'} ${check.reason}`)
  }
  context.stdout(`mandate     allows ${formatUsdc(verification.allowed)} USDC`)
}

async function runVerify(values: Values, context: CliContext): Promise<void> {
  const { listed, verification } = await verifyRequestFor(context, required(values.grant, 'grant'))
  for (const line of describeListed(listed)) context.stdout(line)
  printChecks(verification, context)
  if (!verification.passed) {
    const failed = checkNames.filter((name) => !verification.checks[name].ok)
    throw new ToolsError('verification_required', `checks failed: ${failed.join(', ')}`)
  }
}

async function runFund(values: Values, context: CliContext): Promise<void> {
  const amount = values.amount === undefined ? undefined : parseUsdc(values.amount)
  const funded = await fundGrantFor(context, {
    grantId: required(values.grant, 'grant'),
    ...(amount === undefined ? {} : { amount }),
  })
  const print = context.stdout
  printChecks(funded.verification, context)
  print(`funded      ${formatUsdc(funded.amount)} USDC to ${funded.verification.request.account}`)
  print(`transfer    ${funded.transactionId}`)
  print(`hashscan    ${funded.hashscanUrl}`)
  print(`funding     ${funded.funding.txId} (sequence ${funded.funding.sequenceNumber})`)
  print(`hashscan    ${funded.funding.hashscanUrl}`)
}

export async function runDonorCommand(
  command: string,
  values: Values,
  context: CliContext,
): Promise<void> {
  assertTestnet(context.env)
  if (command === 'list-requests') return runList(values, context)
  if (command === 'verify-request') return runVerify(values, context)
  return runFund(values, context)
}
