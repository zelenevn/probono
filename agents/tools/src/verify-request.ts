import type { GrantRequest } from '@probono/shared'
import { clockOf } from './clock.ts'
import { type Donation, givenSoFar } from './donations.ts'
import { ToolsError, type ToolsReasonCode } from './errors.ts'
import { assertGrantAccountKey, readAccountKeyIfShown } from './grant-account.ts'
import { type Mandate, mandateRoom } from './mandate.ts'
import type { MirrorOptions } from './mirror.ts'
import { type NameResolver, type Namespace, namespaceName } from './names.ts'
import { livePrice, type QuoteFn } from './price-probe.ts'

export const checkNames = ['labName', 'accountKey', 'providers', 'budget', 'mandate'] as const

export type CheckName = (typeof checkNames)[number]

export type CheckResult = { ok: boolean; reason: string }

export type RequestToVerify = { sequenceNumber: number; payer: string; request: GrantRequest }

export type Verification = RequestToVerify & {
  grantId: string
  checkedAt: number
  checks: Record<CheckName, CheckResult>
  passed: boolean
  allowed: bigint
}

export type VerifyDeps = MirrorOptions & {
  resolve: NameResolver
  quote?: QuoteFn
  policyKeyHex: string
  mandate: Mandate
  donations: Donation[]
  now?: () => number
}

class CheckFailed extends Error {
  override name = 'CheckFailed'
}

function fail(reason: string): never {
  throw new CheckFailed(reason)
}

const unreadable: ReadonlySet<ToolsReasonCode> = new Set(['mirror_error', 'resolver_failed'])

async function outcome(run: () => Promise<string>): Promise<CheckResult> {
  try {
    return { ok: true, reason: await run() }
  } catch (error) {
    if (error instanceof CheckFailed) return { ok: false, reason: error.message }
    if (error instanceof ToolsError && !unreadable.has(error.reason)) {
      return { ok: false, reason: `${error.reason}: ${error.detail}` }
    }
    throw error
  }
}

async function resolvedName(name: string, namespace: Namespace, deps: VerifyDeps) {
  const resolved = await deps.resolve(name, namespace)
  if (!resolved) fail(`${name} does not resolve under ${namespaceName(namespace)}`)
  return resolved
}

const atBlock = (block: number | undefined) =>
  block === undefined ? '' : ` (Sepolia block ${block})`

async function checkLabName({ request, payer }: RequestToVerify, deps: VerifyDeps) {
  const resolved = await resolvedName(request.lab, 'labs', deps)
  const block = atBlock(resolved.block)
  if (resolved.account !== payer) {
    fail(
      `${request.lab} resolves to ${resolved.account}, but ${payer} paid for the message${block}`,
    )
  }
  return `${request.lab} resolves to ${payer}, which paid for the message${block}`
}

async function checkAccountKey({ request }: RequestToVerify, deps: VerifyDeps) {
  const key = await readAccountKeyIfShown(request.account, deps)
  if (key === undefined) fail(`the Mirror Node does not show account ${request.account}`)
  assertGrantAccountKey(key, deps.policyKeyHex)
  return `${request.account} is policy AND (lab OR refund) with the configured policy key`
}

async function checkProviders({ request }: RequestToVerify, deps: VerifyDeps) {
  for (const line of request.plan) {
    const resolved = await resolvedName(line.provider, 'providers', deps)
    if (resolved.status !== 'active') fail(`${line.provider} has status ${resolved.status}`)
  }
  return 'every provider resolves and is active'
}

function planSum(request: GrantRequest): bigint {
  return request.plan.reduce((sum, line) => sum + BigInt(line.calls) * BigInt(line.unitPrice), 0n)
}

async function checkBudget({ request }: RequestToVerify, deps: VerifyDeps) {
  const sum = planSum(request)
  if (sum !== BigInt(request.budget)) {
    fail(`budget ${request.budget} is not the sum of the plan lines, ${sum}`)
  }
  for (const line of request.plan) {
    const { unitPrice } = await livePrice(line.provider, line.model, deps)
    if (unitPrice !== BigInt(line.unitPrice)) {
      fail(`${line.provider} ${line.model}: unit price ${line.unitPrice}, live quote ${unitPrice}`)
    }
  }
  return 'the budget is the sum of the plan and every unit price is the live quote'
}

function mandateCheck({ request }: RequestToVerify, deps: VerifyDeps) {
  const room = mandateRoom(
    deps.mandate,
    BigInt(request.budget),
    givenSoFar(deps.donations, request.grantId),
  )
  const check = async () => {
    if (room.allowed <= 0n) {
      fail(`the mandate allows nothing more for this grant: ${room.binding} is used up`)
    }
    return `the mandate allows up to ${room.allowed} (bound by ${room.binding})`
  }
  return { allowed: room.allowed, check }
}

export async function verifyRequest(
  subject: RequestToVerify,
  deps: VerifyDeps,
): Promise<Verification> {
  const mandate = mandateCheck(subject, deps)
  const checks: Record<CheckName, CheckResult> = {
    labName: await outcome(() => checkLabName(subject, deps)),
    accountKey: await outcome(() => checkAccountKey(subject, deps)),
    providers: await outcome(() => checkProviders(subject, deps)),
    budget: await outcome(() => checkBudget(subject, deps)),
    mandate: await outcome(mandate.check),
  }
  return {
    ...subject,
    grantId: subject.request.grantId,
    checkedAt: clockOf(deps).now(),
    checks,
    passed: checkNames.every((name) => checks[name].ok),
    allowed: mandate.allowed,
  }
}
