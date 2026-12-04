import { parseArgs } from 'node:util'
import { readTopic as readMirrorTopic, type TopicRead } from '@probono/shared'
import { loadPayerAccount } from './account.ts'
import {
  LAB_NAME_ENV,
  posterFrom,
  quoterFrom,
  requestTopic,
  setting,
  signerFrom,
} from './cli-grants.ts'
import {
  assertTestnet,
  type CliContext,
  configured,
  formatUsdc,
  integerOption,
  parseUsdc,
  UsageError,
} from './cli-support.ts'
import { defaultDonationsPath, readDonations } from './donations.ts'
import { ToolsError } from './errors.ts'
import { fundGrant } from './fund-grant.ts'
import { POLICY_KEY_ENV, parsePolicyKeyHex } from './grant-account.ts'
import { hederaSubmitter } from './hedera-post.ts'
import {
  describeRequest,
  isGrantRequest,
  type ListedRequest,
  listRequests,
} from './list-requests.ts'
import { loadMandate, MANDATE_ENV } from './mandate.ts'
import { nameResolverFrom } from './names.ts'
import { checkNames, type Verification, verifyRequest } from './verify-request.ts'

export const donorUsage = `  probono list-requests  [--after <sequence>]
  probono verify-request --sequence <n>
  probono fund-grant     --sequence <n> [--amount <usdc>]`

const options = {
  after: { type: 'string' },
  sequence: { type: 'string' },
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

export function feedReaderFrom(context: CliContext, topicId: string) {
  return (fromSequence: number): Promise<TopicRead> =>
    context.readTopic
      ? context.readTopic(topicId, fromSequence)
      : readMirrorTopic({ topicId, fromSequence, fetch: context.fetch })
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

function grantReader(context: CliContext) {
  return { grant: (grantId: string) => signerFrom(context).grant(grantId) }
}

async function runList(values: Values, context: CliContext): Promise<void> {
  const listing = await listRequests(integerOption(values.after, 'after', 0), {
    readFeed: feedReaderFrom(context, requestTopic(context.env)),
    ...grantReader(context),
  })
  for (const item of listing.requests) {
    for (const line of describeListed(item)) context.stdout(line)
  }
  context.stdout(`requests    ${listing.requests.length}`)
  context.stdout(`next        ${listing.nextSequence}`)
}

async function requestAt(sequence: number, context: CliContext) {
  const feed = await feedReaderFrom(context, requestTopic(context.env))(sequence)
  const entry = feed.messages.find((message) => message.sequenceNumber === sequence)
  if (!entry || !isGrantRequest(entry)) {
    throw new ToolsError('request_invalid', `sequence ${sequence} holds no valid grant.request`)
  }
  return entry
}

async function verifyAt(values: Values, context: CliContext): Promise<Verification> {
  const entry = await requestAt(integerOption(values.sequence, 'sequence'), context)
  const verification = await verifyRequest(
    { sequenceNumber: entry.sequenceNumber, payer: entry.payer, request: entry.message },
    {
      resolve: nameResolverFrom(context.env),
      quote: quoterFrom(context),
      fetch: context.fetch,
      policyKeyHex: parsePolicyKeyHex(configured(context.env, POLICY_KEY_ENV)),
      mandate: await loadMandate(configured(context.env, MANDATE_ENV)),
      donations: await readDonations(defaultDonationsPath(context.env)),
    },
  )
  for (const line of describeListed(await describeRequest(entry, grantReader(context)))) {
    context.stdout(line)
  }
  for (const name of checkNames) {
    const check = verification.checks[name]
    context.stdout(`${name.padEnd(11)} ${check.ok ? 'pass' : 'FAIL'} ${check.reason}`)
  }
  context.stdout(`mandate     allows ${formatUsdc(verification.allowed)} USDC`)
  return verification
}

function failedChecks(verification: Verification): ToolsError {
  const failed = checkNames.filter((name) => !verification.checks[name].ok)
  return new ToolsError('verification_required', `checks failed: ${failed.join(', ')}`)
}

async function runVerify(values: Values, context: CliContext): Promise<void> {
  const verification = await verifyAt(values, context)
  if (!verification.passed) throw failedChecks(verification)
}

async function runFund(values: Values, context: CliContext): Promise<void> {
  const amount = values.amount === undefined ? undefined : parseUsdc(values.amount)
  const verification = await verifyAt(values, context)
  if (!verification.passed) throw failedChecks(verification)
  const donor = await loadPayerAccount(context.env, { fetch: context.fetch })
  const funded = await fundGrant(
    verification,
    {
      donor,
      donorName: setting(context.env, LAB_NAME_ENV),
      ...grantReader(context),
      submit: context.submit ?? hederaSubmitter(donor),
      post: await posterFrom(context, requestTopic(context.env)),
      donationsPath: defaultDonationsPath(context.env),
      mandate: await loadMandate(configured(context.env, MANDATE_ENV)),
      fetch: context.fetch,
    },
    amount === undefined ? {} : { amount },
  )
  const print = context.stdout
  print(`funded      ${formatUsdc(funded.amount)} USDC to ${verification.request.account}`)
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
