import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { config, type InferenceRequest } from '@probono/shared'
import { loadPayerAccount } from './account.ts'
import { ToolsError } from './errors.ts'
import { paidCall } from './paid-call.ts'
import { singleKeyPaymentSigner } from './payer.ts'
import { quoteProvider } from './quote.ts'
import { RECORDS_DIR_ENV } from './records.ts'

export type CliContext = {
  env: Record<string, string | undefined>
  fetch?: typeof fetch
  stdout: (line: string) => void
  stderr: (line: string) => void
}

class UsageError extends Error {
  override name = 'UsageError'
}

const usage = `usage:
  probono quote --provider <url> (--prompt <text> --model <id> --template <id> | --request <file>)
  probono call  --provider <url> (--prompt <text> --model <id> --template <id> | --request <file>) --max-usdc <amount>

options for --prompt: --seed <int> (default 0), --max-tokens <int> (default 256)`

const usdcText = /^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/

export function parseUsdc(text: string): bigint {
  if (!usdcText.test(text)) throw new UsageError(`not a USDC amount: ${JSON.stringify(text)}`)
  const [whole = '0', fraction = ''] = text.split('.')
  const scale = 10n ** BigInt(config.usdc.decimals)
  return BigInt(whole) * scale + BigInt(fraction.padEnd(config.usdc.decimals, '0'))
}

export function formatUsdc(units: bigint): string {
  const scale = 10n ** BigInt(config.usdc.decimals)
  const fraction = (units % scale).toString().padStart(config.usdc.decimals, '0').replace(/0+$/, '')
  const whole = (units / scale).toString()
  return fraction ? `${whole}.${fraction}` : whole
}

function integerOption(text: string | undefined, name: string, fallback: number): number {
  if (text === undefined) return fallback
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new UsageError(`--${name} must be an integer`)
  return Number(text)
}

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
  if ((values.prompt === undefined) === (values.request === undefined)) {
    throw new UsageError('give exactly one of --prompt and --request')
  }
  if (command === 'call' && values['max-usdc'] === undefined) {
    throw new UsageError('--max-usdc is required: the most this call may pay')
  }
  return { command, values }
}

async function buildRequest(values: Parsed['values']): Promise<InferenceRequest> {
  if (values.request !== undefined) {
    return JSON.parse(await readFile(values.request, 'utf8')) as InferenceRequest
  }
  if (!values.model) throw new UsageError('--model is required with --prompt')
  if (!values.template) throw new UsageError('--template is required with --prompt')
  return {
    model: values.model,
    template: values.template,
    messages: [{ role: 'user', content: values.prompt ?? '' }],
    seed: integerOption(values.seed, 'seed', 0),
    temperature: 0,
    maxTokens: integerOption(values['max-tokens'], 'max-tokens', 256),
  }
}

function assertTestnet(env: CliContext['env']): void {
  const network = env.HEDERA_NETWORK
  if (network !== undefined && network !== '' && network !== 'testnet') {
    throw new ToolsError('quote_invalid', `HEDERA_NETWORK is ${network}; only testnet is allowed`)
  }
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

export async function runCli(args: string[], context: CliContext): Promise<number> {
  let parsed: Parsed
  try {
    parsed = parseCommand(args)
  } catch (error) {
    context.stderr(`error: ${error instanceof Error ? error.message : String(error)}`)
    context.stderr(usage)
    return 2
  }
  try {
    await execute(parsed, context)
    return 0
  } catch (error) {
    if (error instanceof UsageError) {
      context.stderr(`error: ${error.message}`)
      context.stderr(usage)
      return 2
    }
    if (error instanceof ToolsError) {
      context.stderr(`error ${error.reason}: ${error.detail}`)
      if (error.transactionId) {
        context.stderr(`transaction ${error.transactionId}`)
        context.stderr(`hashscan    https://hashscan.io/testnet/transaction/${error.transactionId}`)
      }
      return 1
    }
    context.stderr(`error: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
