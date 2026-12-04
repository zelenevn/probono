import { parseArgs } from 'node:util'
import { config, readTopic as readMirrorTopic } from '@probono/shared'
import { loadPayerAccount, PAYER_ID_ENV } from './account.ts'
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
import { POLICY_KEY_ENV, parsePolicyKeyHex, parsePolicyPublicKey } from './grant-account.ts'
import { defaultGrantKeysDir, loadGrantKey } from './grant-keys.ts'
import { grantPaymentSigner } from './grant-payer.ts'
import { hederaPoster } from './hedera-post.ts'
import { nameResolverFrom } from './names.ts'
import { openGrant } from './open-grant.ts'
import { hashscanUrl, paidCall } from './paid-call.ts'
import { type PlanInput, postRequest } from './post-request.ts'
import { assertActive, type QuoteFn } from './price-probe.ts'
import type { PostMessage } from './publish.ts'
import { quoteProvider } from './quote.ts'
import { defaultRecordsDir, RECORDS_DIR_ENV } from './records.ts'
import { checkReceipt, postResult } from './results.ts'
import {
  SIGNER_TOKEN_ENV,
  SIGNER_URL_ENV,
  type SignerClient,
  signerClient,
} from './signer-client.ts'

export const LAB_NAME_ENV = 'AGENT_ENS_NAME'
export const REQUEST_TOPIC_ENV = 'REQUEST_FEED_TOPIC_ID'
export const RECEIPT_TOPIC_ENV = 'RECEIPT_LOG_TOPIC_ID'
const DEFAULT_SIGNER_URL = 'http://localhost:8081'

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

export function signerFrom(context: CliContext): SignerClient {
  if (context.signer) return context.signer
  return signerClient({
    url: configured(context.env, SIGNER_URL_ENV) ?? DEFAULT_SIGNER_URL,
    token: configured(context.env, SIGNER_TOKEN_ENV),
    fetch: context.fetch,
  })
}

export function requestTopic(env: CliContext['env']): string {
  return configured(env, REQUEST_TOPIC_ENV) ?? config.topics.requests.id
}

export function receiptTopic(env: CliContext['env']): string {
  return configured(env, RECEIPT_TOPIC_ENV) ?? config.topics.receipts.id
}

export async function posterFrom(context: CliContext, topicId: string): Promise<PostMessage> {
  if (context.post) return context.post
  return hederaPoster(await loadPayerAccount(context.env, { fetch: context.fetch }), topicId)
}

export function quoterFrom(context: CliContext): QuoteFn {
  return (endpoint, request) => quoteProvider(endpoint, request, { fetch: context.fetch })
}

export function setting(env: CliContext['env'], name: string): string {
  const value = configured(env, name)
  if (!value) throw new ToolsError('config_invalid', `environment variable ${name} is not set`)
  return value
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
    policyKeyHex: parsePolicyKeyHex(configured(context.env, POLICY_KEY_ENV)),
    fetch: context.fetch,
  })
  const print = context.stdout
  print(`grant       ${opened.grantId}`)
  print(`account     ${opened.accountId}`)
  print('key check   policy AND (lab OR refund), policy key and new lab key confirmed')
  print(`key file    ${opened.keyPath}`)
  print(`transaction ${opened.transactionId}`)
  print(`hashscan    ${opened.hashscanUrl}`)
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
    labName: setting(context.env, LAB_NAME_ENV),
    resolve: nameResolverFrom(context.env),
    quote: quoterFrom(context),
    post: await posterFrom(context, requestTopic(context.env)),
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
  print(`transaction ${published.txId}`)
  print(`hashscan    ${published.hashscanUrl}`)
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
    recordsDir: context.env[RECORDS_DIR_ENV] || undefined,
  })
  const print = context.stdout
  print(result.answer)
  print('')
  print(`grant       ${grantId} (${grant.accountId})`)
  print(`paid        ${formatUsdc(result.amount)} USDC to ${result.payTo}`)
  print(`transaction ${result.transactionId}`)
  print(`hashscan    ${result.hashscanUrl}`)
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
      post: await posterFrom(context, requestTopic(context.env)),
    },
  )
  context.stdout(`result      ${published.message.resultUri} (${published.message.resultHash})`)
  context.stdout(`sequence    ${published.sequenceNumber}`)
  context.stdout(`transaction ${published.txId}`)
  context.stdout(`hashscan    ${published.hashscanUrl}`)
}

async function runCheckReceipt(values: Values, context: CliContext): Promise<void> {
  const transactionId = required(values.transaction, 'transaction')
  const topicId = receiptTopic(context.env)
  const check = await checkReceipt(transactionId, {
    recordsDir: context.env[RECORDS_DIR_ENV] || defaultRecordsDir(),
    readReceipts: (fromSequence) =>
      context.readTopic
        ? context.readTopic(topicId, fromSequence)
        : readMirrorTopic({ topicId, fromSequence, fetch: context.fetch }),
    fromSequence: integerOption(values.after, 'after', 0) + 1,
  })
  context.stdout(
    `receipt     ${check.status}${check.mismatches.length ? ` (${check.mismatches.join(', ')})` : ''}`,
  )
  if (check.sequenceNumber !== null)
    context.stdout(`sequence    ${check.sequenceNumber} on ${topicId}`)
  context.stdout(`transaction ${transactionId}`)
  context.stdout(`hashscan    ${hashscanUrl(transactionId)}`)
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
