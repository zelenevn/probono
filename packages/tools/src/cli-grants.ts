import { parseArgs } from 'node:util'
import { PAYER_ID_ENV } from './account.ts'
import {
  AGENT_NAME_ENV,
  policyKeyHexFrom,
  printTransaction,
  quoterFrom,
  receiptTopic,
  recordsDirOf,
  requestFeedPoster,
  setting,
  signerFrom,
  topicReaderFrom,
} from './cli-context.ts'
import {
  assertTestnet,
  buildRequest,
  type CliContext,
  checkRequestSource,
  configured,
  formatUsdc,
  integerOption,
  parseUsdc,
  required,
  UsageError,
} from './cli-support.ts'
import { ToolsError } from './errors.ts'
import { POLICY_KEY_ENV, parsePolicyPublicKey } from './grant-account.ts'
import { defaultGrantKeysDir, loadGrantKey } from './grant-keys.ts'
import { grantPaymentSigner } from './grant-payer.ts'
import { nameResolverFrom } from './names.ts'
import { openGrant } from './open-grant.ts'
import { hashscanUrl, paidCall } from './paid-call.ts'
import { type PlanInput, postRequest } from './post-request.ts'
import { assertActive } from './price-probe.ts'
import { checkReceipt, postResult } from './results.ts'

export const grantUsage = `  probono open-grant
  probono post-request --grant <id> --title <text> --spec-uri <uri> --spec-hash <hex>
                       --fund-by <unix s> --spend-by <unix s> --line <provider>,<model>,<calls> [--line ...]
  probono grant-call   --grant <id> --provider-name <ens> [--provider <url>]
                       (--prompt <text> --model <id> --template <id> | --request <file>) --max-usdc <amount>
  probono post-result  --grant <id> --result-uri <uri> --result-hash <hex>
  probono check-receipt --transaction <id> [--after <sequence>]`

const options = {
  grant: { type: 'string' },
  title: { type: 'string' },
  'spec-uri': { type: 'string' },
  'spec-hash': { type: 'string' },
  'fund-by': { type: 'string' },
  'spend-by': { type: 'string' },
  line: { type: 'string', multiple: true },
  'provider-name': { type: 'string' },
  provider: { type: 'string' },
  prompt: { type: 'string' },
  request: { type: 'string' },
  model: { type: 'string' },
  template: { type: 'string' },
  seed: { type: 'string' },
  'max-tokens': { type: 'string' },
  'max-usdc': { type: 'string' },
  'result-uri': { type: 'string' },
  'result-hash': { type: 'string' },
  transaction: { type: 'string' },
  after: { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const labCommands = new Set([
  'open-grant',
  'post-request',
  'grant-call',
  'post-result',
  'check-receipt',
])

export function parseLabArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  return values
}

function parsePlanLine(text: string): PlanInput {
  const first = text.indexOf(',')
  const last = text.lastIndexOf(',')
  if (first < 1 || last === first) {
    throw new UsageError(`--line must be <provider>,<model>,<calls>, got ${JSON.stringify(text)}`)
  }
  return {
    provider: text.slice(0, first),
    model: text.slice(first + 1, last),
    calls: integerOption(text.slice(last + 1), 'line calls'),
  }
}

async function runOpenGrant(context: CliContext): Promise<void> {
  const opened = await openGrant({
    signer: signerFrom(context),
    keysDir: defaultGrantKeysDir(context.env),
    labAccountId: setting(context.env, PAYER_ID_ENV),
    policyKeyHex: policyKeyHexFrom(context.env),
    fetch: context.fetch,
  })
  const print = context.stdout
  print(`grant       ${opened.grantId}`)
  print(`account     ${opened.accountId}`)
  print('key check   policy AND (lab OR refund), policy key and new lab key confirmed')
  print(`key file    ${opened.keyPath}`)
  printTransaction(context, opened.transactionId, opened.hashscanUrl)
}

async function runPostRequest(values: Values, context: CliContext): Promise<void> {
  const lines = values.line ?? []
  if (lines.length === 0) throw new UsageError('at least one --line is required')
  const input = {
    grantId: required(values.grant, 'grant'),
    title: required(values.title, 'title'),
    specUri: required(values['spec-uri'], 'spec-uri'),
    specHash: required(values['spec-hash'], 'spec-hash'),
    fundBy: integerOption(values['fund-by'], 'fund-by'),
    spendBy: integerOption(values['spend-by'], 'spend-by'),
    plan: lines.map(parsePlanLine),
  }
  const published = await postRequest(input, {
    keysDir: defaultGrantKeysDir(context.env),
    labName: setting(context.env, AGENT_NAME_ENV),
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
    post: await requestFeedPoster(context),
  })
  const print = context.stdout
  const { message } = published
  print(`grant       ${message.grantId} (${message.account})`)
  for (const line of message.plan) {
    const price = formatUsdc(BigInt(line.unitPrice))
    print(`plan        ${line.calls} x ${line.provider} ${line.model} at ${price} USDC`)
  }
  print(`budget      ${formatUsdc(BigInt(message.budget))} USDC`)
  print(`sequence    ${published.sequenceNumber}`)
  printTransaction(context, published.txId, published.hashscanUrl)
}

async function payableProvider(values: Values, context: CliContext, name: string) {
  const resolved = await nameResolverFrom(context.env)(name)
  if (!resolved) throw new ToolsError('name_unresolved', `${name} does not resolve`)
  assertActive(name, resolved)
  const endpoint = values.provider ?? resolved.endpoint
  if (!endpoint) {
    throw new ToolsError('name_unresolved', `${name} names no endpoint; pass --provider <url>`)
  }
  return { account: resolved.account, endpoint }
}

async function runGrantCall(values: Values, context: CliContext): Promise<void> {
  checkRequestSource(values)
  const maxAmount = parseUsdc(required(values['max-usdc'], 'max-usdc'))
  const providerName = required(values['provider-name'], 'provider-name')
  const grantId = required(values.grant, 'grant')
  const request = await buildRequest(values)
  const policyKey = parsePolicyPublicKey(configured(context.env, POLICY_KEY_ENV))
  const provider = await payableProvider(values, context, providerName)
  const grant = await loadGrantKey(defaultGrantKeysDir(context.env), grantId)
  const payer = grantPaymentSigner({
    signer: signerFrom(context),
    grant,
    provider: providerName,
    providerAccount: provider.account,
    model: request.model,
    policyKey,
  })
  const result = await paidCall(provider.endpoint, request, payer, {
    maxAmount,
    fetch: context.fetch,
    recordsDir: recordsDirOf(context.env),
  })
  const print = context.stdout
  print(result.answer)
  print('')
  print(`grant       ${grantId} (${grant.accountId})`)
  print(`paid        ${formatUsdc(result.amount)} USDC to ${result.payTo}`)
  printTransaction(context, result.transactionId, result.hashscanUrl)
  if (result.recordPath) print(`record      ${result.recordPath}`)
  if (result.warning) {
    context.stderr(`warning ${result.warning.reason}: ${result.warning.detail}`)
    context.stderr(`transaction ${result.transactionId}`)
  }
}

async function runPostResult(values: Values, context: CliContext): Promise<void> {
  const published = await postResult(
    {
      grantId: required(values.grant, 'grant'),
      resultUri: required(values['result-uri'], 'result-uri'),
      resultHash: required(values['result-hash'], 'result-hash'),
    },
    {
      keysDir: defaultGrantKeysDir(context.env),
      post: await requestFeedPoster(context),
    },
  )
  context.stdout(`result      ${published.message.resultUri} (${published.message.resultHash})`)
  context.stdout(`sequence    ${published.sequenceNumber}`)
  printTransaction(context, published.txId, published.hashscanUrl)
}

async function runCheckReceipt(values: Values, context: CliContext): Promise<void> {
  const transactionId = required(values.transaction, 'transaction')
  const topicId = receiptTopic(context.env)
  const check = await checkReceipt(transactionId, {
    recordsDir: recordsDirOf(context.env),
    readReceipts: topicReaderFrom(context, topicId),
    fromSequence: integerOption(values.after, 'after', 0) + 1,
  })
  context.stdout(
    `receipt     ${check.status}${check.mismatches.length ? ` (${check.mismatches.join(', ')})` : ''}`,
  )
  if (check.sequenceNumber !== null)
    context.stdout(`sequence    ${check.sequenceNumber} on ${topicId}`)
  printTransaction(context, transactionId, hashscanUrl(transactionId))
}

export async function runLabCommand(
  command: string,
  values: Values,
  context: CliContext,
): Promise<void> {
  assertTestnet(context.env)
  if (command === 'open-grant') return runOpenGrant(context)
  if (command === 'post-request') return runPostRequest(values, context)
  if (command === 'post-result') return runPostResult(values, context)
  if (command === 'check-receipt') return runCheckReceipt(values, context)
  return runGrantCall(values, context)
}
