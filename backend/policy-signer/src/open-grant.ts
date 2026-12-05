import { type Key, PublicKey } from '@hiero-ledger/sdk'
import { entityIdPattern } from '@probono/shared'
import { errorMessage } from './errors.ts'
import { newGrantId as defaultNewGrantId } from './grant-id.ts'
import { buildGrantKey, describeGrantKey, type GrantKeyDescription } from './grant-key.ts'
import { isDerHex, withoutHexPrefix } from './hex.ts'
import type { GrantRecord, GrantRegistry } from './registry.ts'
import { creationMemo, grantAccountMemo } from './registry-rebuild.ts'
import { oneAtATime } from './serialized.ts'

export type OpenGrantRefusal =
  | 'invalid_request'
  | 'too_many_open_grants'
  | 'too_many_open_grants_for_lab'
  | 'too_many_grants_for_lab_today'
  | 'unauthorized'
  | 'names_not_from_ens'
  | 'lab_name_invalid'
  | 'lab_name_mismatch'
  | 'lab_delisted'
  | 'lab_key_not_on_account'
  | 'signature_invalid'
  | 'stale_request'
  | 'nonce_reused'

export class OpenGrantError extends Error {
  override name = 'OpenGrantError'
  readonly reason: OpenGrantRefusal

  constructor(reason: OpenGrantRefusal, detail: string, options: { cause?: unknown } = {}) {
    super(`${reason}: ${detail}`, options)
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
  maxOpenGrantsPerLab: number
  maxGrantsPerLabPerDay: number
  countCreatedToday: (records: GrantRecord[]) => Promise<number>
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
const rawEd25519Hex = /^[0-9a-fA-F]{64}$/
const compressedEcdsaHex = /^0[23][0-9a-fA-F]{64}$/
const MAX_GRANT_ID_ATTEMPTS = 5

function invalid(detail: string, cause?: unknown): never {
  throw new OpenGrantError('invalid_request', detail, { cause })
}

export function parsePublicKeyHex(value: unknown, field: string): PublicKey {
  if (typeof value !== 'string') invalid(`${field} must be a string`)
  const text = withoutHexPrefix(value)
  try {
    if (rawEd25519Hex.test(text)) return PublicKey.fromStringED25519(text)
    if (compressedEcdsaHex.test(text)) return PublicKey.fromStringECDSA(text)
    if (isDerHex(text)) return PublicKey.fromString(text)
  } catch (error) {
    invalid(`${field} is not a valid public key`, error)
  }
  return invalid(`${field} must be a raw ED25519, compressed ECDSA or DER public key in hex`)
}

export function parseLabGrantKey(value: unknown): PublicKey {
  return parsePublicKeyHex(value, 'labGrantKey')
}

function validateOpenRequest(body: unknown, deps: GrantOpenerDeps) {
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
  for (let attempt = 0; attempt < MAX_GRANT_ID_ATTEMPTS; attempt += 1) {
    const grantId = generate()
    if (!deps.registry.find(grantId)) return grantId
  }
  throw new Error('could not generate an unused grant ID')
}

async function openOne(body: unknown, deps: GrantOpenerDeps): Promise<OpenedGrant> {
  const { lab, labAccountId } = validateOpenRequest(body, deps)
  const open = await deps.countOpenGrants(deps.registry.list())
  if (open >= deps.maxOpenGrants) {
    throw new OpenGrantError(
      'too_many_open_grants',
      `${open} grants are still open; the limit is ${deps.maxOpenGrants}`,
    )
  }
  const ofLab = deps.registry.list().filter((record) => record.labAccountId === labAccountId)
  const openOfLab = await deps.countOpenGrants(ofLab)
  if (openOfLab >= deps.maxOpenGrantsPerLab) {
    throw new OpenGrantError(
      'too_many_open_grants_for_lab',
      `lab ${labAccountId} has ${openOfLab} grants still open; the limit per lab is ${deps.maxOpenGrantsPerLab}`,
    )
  }
  const today = await deps.countCreatedToday(ofLab)
  if (today >= deps.maxGrantsPerLabPerDay) {
    throw new OpenGrantError(
      'too_many_grants_for_lab_today',
      `lab ${labAccountId} opened ${today} grants in the last 24 hours; the limit per lab is ${deps.maxGrantsPerLabPerDay} a day`,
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
    await deps.registry.add({
      grantId,
      accountId: created.accountId,
      labGrantKey: lab.toStringRaw(),
      labAccountId,
    })
  } catch (error) {
    const log = deps.log ?? ((line: string) => console.error(line))
    log(
      `registration failed after the account was created: grant ${grantId}, ` +
        `account ${created.accountId}, transaction ${created.transactionId}: ${errorMessage(error)}`,
    )
    throw error
  }
  return { grantId, ...created, key: describeGrantKey(keys) }
}

export function grantOpener(deps: GrantOpenerDeps): (body: unknown) => Promise<OpenedGrant> {
  return oneAtATime((body: unknown) => openOne(body, deps))
}
