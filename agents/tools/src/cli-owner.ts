import { parseArgs } from 'node:util'
import { PAYER_ID_ENV, PAYER_KEY_ENV } from './account.ts'
import {
  assertTestnet,
  type CliContext,
  configured,
  formatUsdc,
  required,
  UsageError,
} from './cli-support.ts'
import { activeConnectionPath, type ConnectionPlace, readConnection } from './connection.ts'
import {
  checkAgentAccount,
  createAgentAccount,
  defaultAgentKeysDir,
  loadOwner,
  OWNER_ID_ENV,
  type OwnerDeps,
  OwnerStepError,
  ownerPublicKeyHex,
  revokeAgentKey,
  type Step,
  withdrawAgentAccount,
} from './owner.ts'
import { hashscanUrl } from './paid-call.ts'
import { formatHbar, hbarUnits } from './treasury-policy.ts'

export const ownerUsage = `  probono owner-create-agent --hbar <amount> [--usdc] [--key-dir <folder>]
  probono owner-check-agent  --account <id>
  probono owner-withdraw     --account <id>
  probono owner-revoke       --account <id>`

const options = {
  hbar: { type: 'string' },
  usdc: { type: 'boolean' },
  'key-dir': { type: 'string' },
  account: { type: 'string' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof options; allowPositionals: true }>
>['values']

export const ownerCommands = new Set([
  'owner-create-agent',
  'owner-check-agent',
  'owner-withdraw',
  'owner-revoke',
])

export type OwnerContext = CliContext & { owner?: OwnerDeps }

export function parseOwnerArgs(args: string[]): Values {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true })
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`)
  const command = positionals[0]
  if (command === 'owner-create-agent') {
    if (values.account !== undefined) throw new UsageError('--account is not used here')
    if (values.hbar === undefined) throw new UsageError('--hbar is required')
  } else {
    required(values.account, 'account')
    if (values.hbar !== undefined || values.usdc || values['key-dir'] !== undefined) {
      throw new UsageError(`${command} takes only --account`)
    }
  }
  return values
}

function parseHbar(text: string): bigint {
  const units = hbarUnits(text)
  if (units === null) throw new UsageError(`not an HBAR amount: ${JSON.stringify(text)}`)
  return units
}

function printStep(step: Step, print: (line: string) => void): void {
  const parts = [`step        ${step.name}: ${step.outcome}`]
  if (step.detail) parts.push(`(${step.detail})`)
  print(parts.join(' '))
  if (step.transactionId) {
    print(`transaction ${step.transactionId}`)
    print(`hashscan    ${hashscanUrl(step.transactionId)}`)
  }
}

function deps(context: OwnerContext): OwnerDeps {
  return { fetch: context.fetch, ...context.owner }
}

async function runCreate(values: Values, context: OwnerContext): Promise<void> {
  const owner = await loadOwner(context.env, { fetch: context.fetch })
  const created = await createAgentAccount(
    {
      hbar: parseHbar(values.hbar ?? ''),
      usdc: values.usdc === true,
      keysDir: values['key-dir'] ?? defaultAgentKeysDir(context.env),
    },
    owner,
    deps(context),
  )
  const print = context.stdout
  print(`account     ${created.accountId}`)
  print(`key         1 of 2: agent ${created.agentPublicKey}, owner ${created.ownerPublicKey}`)
  print(`funded      ${formatHbar(created.hbar)} HBAR from ${owner.accountId}`)
  print(`key file    ${created.keyFile} (mode 0600)`)
  for (const step of created.steps.slice(1)) printStep(step, print)
  print(`settings    ${PAYER_ID_ENV}=${created.accountId}`)
  print(`            ${PAYER_KEY_ENV}=<the contents of ${created.keyFile}>`)
}

async function runCheck(values: Values, context: OwnerContext): Promise<void> {
  const accountId = required(values.account, 'account')
  const ownerHex = await ownerPublicKeyHex(context.env, { fetch: context.fetch, ...context.owner })
  const check = await checkAgentAccount(accountId, ownerHex, {
    fetch: context.fetch,
    ...context.owner,
  })
  const print = context.stdout
  print(`account     ${accountId}`)
  if (!check.ok) {
    print(`key         not 1 of 2 over the owner's key: ${check.detail}`)
    throw new Error(`${accountId} does not have a 1-of-2 key over the owner's key`)
  }
  print(
    `key         1 of 2: owner ${check.owner.hex}, other ${check.other.hex} (${check.other.type})`,
  )
  print(`verdict     the owner's key alone can empty this account or change its key`)
}

async function runWithdraw(values: Values, context: OwnerContext): Promise<void> {
  const accountId = required(values.account, 'account')
  const owner = await loadOwner(context.env, { fetch: context.fetch })
  const withdrawn = await withdrawAgentAccount(accountId, owner, deps(context))
  const print = context.stdout
  print(`account     ${accountId}`)
  print(`usdc        ${formatUsdc(withdrawn.usdc)} USDC to ${owner.accountId}`)
  print(`hbar        ${formatHbar(withdrawn.hbar)} HBAR to ${owner.accountId}`)
  for (const step of withdrawn.steps) printStep(step, print)
  if (withdrawn.steps.length === 0) print('nothing     the account holds no USDC and no HBAR')
}

async function runRevoke(values: Values, context: OwnerContext): Promise<void> {
  const accountId = required(values.account, 'account')
  const owner = await loadOwner(context.env, { fetch: context.fetch })
  const revoked = await revokeAgentKey(accountId, owner, deps(context))
  const print = context.stdout
  print(`account     ${accountId}`)
  print(`key         owner ${revoked.ownerPublicKey} alone`)
  printStep(revoked.step, print)
}

export async function runOwnerCommand(
  command: string,
  values: Values,
  context: OwnerContext,
): Promise<void> {
  assertTestnet(context.env)
  try {
    if (command === 'owner-create-agent') return await runCreate(values, context)
    if (command === 'owner-check-agent') return await runCheck(values, context)
    if (command === 'owner-withdraw') return await runWithdraw(values, context)
    return await runRevoke(values, context)
  } catch (error) {
    if (error instanceof OwnerStepError) {
      for (const step of error.steps) printStep(step, context.stderr)
    }
    throw error
  }
}

export function withConnectionOwner(
  env: CliContext['env'],
  place: ConnectionPlace = {},
): CliContext['env'] {
  if (configured(env, OWNER_ID_ENV) !== undefined) return env
  const path = activeConnectionPath(env, place)
  const connection = path ? readConnection(path) : null
  return connection ? { ...env, [OWNER_ID_ENV]: connection.ownerAccount } : env
}
