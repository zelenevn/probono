import { parseArgs } from 'node:util'
import { loadPayerAccount } from './account.ts'
import { applyCommands, applyUsage, parseApplyArgs, runApplyCommand } from './cli-apply.ts'
import {
  type ConnectContext,
  connectCommands,
  connectUsage,
  parseConnectArgs,
  runConnectCommand,
} from './cli-connect.ts'
import { donorCommands, donorUsage, parseDonorArgs, runDonorCommand } from './cli-donor.ts'
import { grantUsage, labCommands, parseLabArgs, runLabCommand } from './cli-grants.ts'
import {
  type OwnerContext,
  ownerCommands,
  ownerUsage,
  parseOwnerArgs,
  runOwnerCommand,
  withConnectionOwner,
} from './cli-owner.ts'
import {
  parseProviderArgs,
  providerCommands,
  providerUsage,
  runProviderCommand,
} from './cli-provider.ts'
import {
  assertTestnet,
  buildRequest,
  type CliContext,
  checkRequestSource,
  formatUsdc,
  parseUsdc,
  reportFailure,
  UsageError,
} from './cli-support.ts'
import {
  parseTreasuryArgs,
  runTreasuryCommand,
  treasuryCommands,
  treasuryUsage,
} from './cli-treasury.ts'
import { type ConnectionPlace, connectedEnv } from './connection.ts'
import { paidCall } from './paid-call.ts'
import { singleKeyPaymentSigner } from './payer.ts'
import { quoteProvider } from './quote.ts'
import { RECORDS_DIR_ENV } from './records.ts'

export { type CliContext, formatUsdc, parseUsdc } from './cli-support.ts'

const usage = `usage:
  probono quote --provider <url> (--prompt <text> --model <id> --template <id> | --request <file>)
  probono call  --provider <url> (--prompt <text> --model <id> --template <id> | --request <file>) --max-usdc <amount>
${grantUsage}
${donorUsage}
${treasuryUsage}
${providerUsage}
${ownerUsage}
${applyUsage}
${connectUsage}

options for --prompt: --seed <int> (default 0), --max-tokens <int> (default 256)`

type Parsed = ReturnType<typeof parseCommand>

function parseCommand(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      provider: { type: 'string' },
      prompt: { type: 'string' },
      request: { type: 'string' },
      model: { type: 'string' },
      template: { type: 'string' },
      seed: { type: 'string' },
      'max-tokens': { type: 'string' },
      'max-usdc': { type: 'string' },
    },
  })
  const [command, ...rest] = positionals
  if (command !== 'quote' && command !== 'call') throw new UsageError('unknown command')
  if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`)
  if (!values.provider) throw new UsageError('--provider is required')
  checkRequestSource(values)
  if (command === 'call' && values['max-usdc'] === undefined) {
    throw new UsageError('--max-usdc is required: the most this call may pay')
  }
  return { command, values }
}

async function execute(parsed: Parsed, context: CliContext): Promise<void> {
  const { command, values } = parsed
  const print = context.stdout
  assertTestnet(context.env)
  const request = await buildRequest(values)
  const provider = values.provider ?? ''
  if (command === 'quote') {
    const quote = await quoteProvider(provider, request, { fetch: context.fetch })
    print(`provider   ${quote.endpoint}`)
    print(`amount     ${formatUsdc(quote.amount)} USDC (${quote.amount} units of ${quote.asset})`)
    print(`pay to     ${quote.payTo}`)
    print(`fee payer  ${quote.feePayer}`)
    print(`time limit ${quote.maxTimeoutSeconds} s`)
    return
  }
  const maxAmount = parseUsdc(values['max-usdc'] ?? '')
  const account = await loadPayerAccount(context.env, { fetch: context.fetch })
  const result = await paidCall(provider, request, singleKeyPaymentSigner(account), {
    maxAmount,
    fetch: context.fetch,
    recordsDir: context.env[RECORDS_DIR_ENV] || undefined,
  })
  print(result.answer)
  print('')
  print(`paid        ${formatUsdc(result.amount)} USDC to ${result.payTo}`)
  print(`transaction ${result.transactionId}`)
  print(`hashscan    ${result.hashscanUrl}`)
  if (result.recordPath) print(`record      ${result.recordPath}`)
  if (result.warning) {
    context.stderr(`warning ${result.warning.reason}: ${result.warning.detail}`)
    context.stderr(`transaction ${result.transactionId}`)
  }
}

function isParseError(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && /^ERR_PARSE_ARGS/.test(String(error.code))
}

type Run = (context: OwnerContext & ConnectContext) => Promise<void>

function parse(args: string[]): Run {
  const command = args[0] ?? ''
  if (labCommands.has(command)) {
    const values = parseLabArgs(args)
    return (context) => runLabCommand(command, values, context)
  }
  if (donorCommands.has(command)) {
    const values = parseDonorArgs(args)
    return (context) => runDonorCommand(command, values, context)
  }
  if (ownerCommands.has(command)) {
    const values = parseOwnerArgs(args)
    return (context) => runOwnerCommand(command, values, context)
  }
  if (applyCommands.has(command)) {
    const values = parseApplyArgs(args)
    return (context) => runApplyCommand(command, values, context)
  }
  if (connectCommands.has(command)) {
    const values = parseConnectArgs(args)
    return (context) => runConnectCommand(values, context)
  }
  if (treasuryCommands.has(command)) {
    const values = parseTreasuryArgs(args)
    return (context) => runTreasuryCommand(command, values, context)
  }
  if (providerCommands.has(command)) {
    const values = parseProviderArgs(args)
    return (context) => runProviderCommand(command, values, context)
  }
  const parsed = parseCommand(args)
  return (context) => execute(parsed, context)
}

function asUsageError(error: unknown): UsageError {
  if (error instanceof UsageError) return error
  return new UsageError(isParseError(error) ? error.message : String(error))
}

export async function runCli(
  args: string[],
  context: OwnerContext & ConnectContext,
): Promise<number> {
  let run: Run
  try {
    run = parse(args)
  } catch (error) {
    return reportFailure(asUsageError(error), context, usage)
  }
  try {
    await run(context)
    return 0
  } catch (error) {
    return reportFailure(error, context, usage)
  }
}

export async function runConnectedCli(
  args: string[],
  context: OwnerContext & ConnectContext,
  place: ConnectionPlace = {},
): Promise<number> {
  if (connectCommands.has(args[0] ?? '')) return runCli(args, context)
  let env: OwnerContext['env']
  try {
    env = connectedEnv(context.env, place)
    if (ownerCommands.has(args[0] ?? '')) env = withConnectionOwner(env, place)
  } catch (error) {
    return reportFailure(error, context, usage)
  }
  return runCli(args, { ...context, env })
}
