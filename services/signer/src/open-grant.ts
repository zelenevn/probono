import { type Key, PublicKey } from '@hiero-ledger/sdk'
import { entityIdPattern } from '@probono/shared'
import { newGrantId as defaultNewGrantId } from './grant-id.ts'
import { buildGrantKey, describeGrantKey, type GrantKeyDescription } from './grant-key.ts'
import type { GrantRecord, GrantRegistry } from './registry.ts'
import { creationMemo, grantAccountMemo } from './registry-rebuild.ts'

export type OpenGrantRefusal = 'invalid_request' | 'too_many_open_grants'

export class OpenGrantError extends Error {
  override name = 'OpenGrantError'
  readonly reason: OpenGrantRefusal

  constructor(reason: OpenGrantRefusal, detail: string) {
    super(`${reason}: ${detail}`)
    this.reason = reason
  }
}

export type AccountCreation = { key: Key; accountMemo: string; transactionMemo: string }

export type CreatedGrantAccount = { accountId: string; transactionId: string }

export type GrantOpenerDeps = {
  registry: GrantRegistry
  policyKey: PublicKey
  refundKey: PublicKey
  maxOpenGrants: number
  countOpenGrants: (records: GrantRecord[]) => Promise<number>
  createAccount: (creation: AccountCreation) => Promise<CreatedGrantAccount>
  newGrantId?: () => string
  log?: (line: string) => void
}

export type OpenedGrant = {
  grantId: string
  accountId: string
  transactionId: string
  key: GrantKeyDescription
}

const requestFields = ['labGrantKey', 'labAccountId']

function invalid(detail: string): never {
  throw new OpenGrantError('invalid_request', detail)
}

export function parseLabGrantKey(value: unknown): PublicKey {
  if (typeof value !== 'string') invalid('labGrantKey must be a string')
  const text = value.trim().replace(/^0x/i, '')
  try {
    if (/^[0-9a-fA-F]{64}$/.test(text)) return PublicKey.fromStringED25519(text)
    if (/^0[23][0-9a-fA-F]{64}$/.test(text)) return PublicKey.fromStringECDSA(text)
    if (/^30[0-9a-fA-F]+$/.test(text)) return PublicKey.fromString(text)
  } catch {
    invalid('labGrantKey is not a valid public key')
  }
  return invalid('labGrantKey must be a raw ED25519, compressed ECDSA or DER public key in hex')
}

function parseRequest(body: unknown, deps: GrantOpenerDeps) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    invalid('the body must be a JSON object')
  }
  const unknown = Object.keys(body).filter((field) => !requestFields.includes(field))
  if (unknown.length > 0) invalid(`unknown fields: ${unknown.join(', ')}`)
  const { labGrantKey, labAccountId } = body as Record<string, unknown>
  if (typeof labAccountId !== 'string' || !entityIdPattern.test(labAccountId)) {
    invalid('labAccountId must be an account ID like 0.0.1234')
  }
  const lab = parseLabGrantKey(labGrantKey)
  const raw = lab.toStringRaw()
  if (raw === deps.policyKey.toStringRaw() || raw === deps.refundKey.toStringRaw()) {
    invalid('labGrantKey must be a fresh key, not the policy or refund key')
  }
  return { lab, labAccountId }
}

function nextUnusedGrantId(deps: GrantOpenerDeps): string {
  const generate = deps.newGrantId ?? defaultNewGrantId
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const grantId = generate()
    if (!deps.registry.find(grantId)) return grantId
  }
  throw new Error('could not generate an unused grant ID')
}

async function openOne(body: unknown, deps: GrantOpenerDeps): Promise<OpenedGrant> {
  const { lab, labAccountId } = parseRequest(body, deps)
  const open = await deps.countOpenGrants(deps.registry.list())
  if (open >= deps.maxOpenGrants) {
    throw new OpenGrantError(
      'too_many_open_grants',
      `${open} grants are still open; the limit is ${deps.maxOpenGrants}`,
    )
  }
  const grantId = nextUnusedGrantId(deps)
  const keys = { policy: deps.policyKey, lab, refund: deps.refundKey }
  const created = await deps.createAccount({
    key: buildGrantKey(keys),
    accountMemo: grantAccountMemo(grantId),
    transactionMemo: creationMemo(grantId, labAccountId),
  })
  try {
    deps.registry.add({
      grantId,
      accountId: created.accountId,
      labGrantKey: lab.toStringRaw(),
      labAccountId,
    })
  } catch (error) {
    const log = deps.log ?? ((line: string) => console.error(line))
    log(
      `registration failed after the account was created: grant ${grantId}, ` +
        `account ${created.accountId}, transaction ${created.transactionId}: ${String((error as Error)?.message ?? error)}`,
    )
    throw error
  }
  return { grantId, ...created, key: describeGrantKey(keys) }
}

export function grantOpener(deps: GrantOpenerDeps): (body: unknown) => Promise<OpenedGrant> {
  let queue: Promise<unknown> = Promise.resolve()
  return (body) => {
    const run = queue.then(() => openOne(body, deps))
    queue = run.catch(() => undefined)
    return run
  }
}
