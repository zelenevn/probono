import { setTimeout as sleep } from 'node:timers/promises'
import { type Key, PublicKey } from '@hiero-ledger/sdk'
import { entityIdPattern } from '@probono/shared'
import { errorMessage, OpeningBusyError } from './errors.ts'
import { newGrantId as defaultNewGrantId } from './grant-id.ts'
import { buildGrantKey, describeGrantKey, type GrantKeyDescription } from './grant-key.ts'
import { isDerHex, withoutHexPrefix } from './hex.ts'
import type { GrantRecord, GrantRegistry, OpeningTurn } from './registry.ts'
import { creationMemo, grantAccountMemo } from './registry-rebuild.ts'
import { oneAtATimeWithin } from './serialized.ts'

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
  openingWaitMs?: number
  wait?: (ms: number) => Promise<void>
}

export const OPENING_WAIT_MS = 60_000
export const REGISTRATION_ATTEMPTS = 3
const REGISTRATION_RETRY_MS = 200

type CreatedGrant = { grantId: string; accountId: string; transactionId: string }

export class GrantNotRegisteredError extends Error {
  override name = 'GrantNotRegisteredError'
  readonly grantId: string
  readonly accountId: string
  readonly transactionId: string

  constructor(created: CreatedGrant, cause: unknown) {
    super(
      `grant ${created.grantId} was created as account ${created.accountId} ` +
        `(transaction ${created.transactionId}) but could not be registered; the next startup registers it from the ledger`,
      { cause },
    )
    this.grantId = created.grantId
    this.accountId = created.accountId
    this.transactionId = created.transactionId
  }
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

async function nextUnusedGrantId(turn: OpeningTurn, deps: GrantOpenerDeps): Promise<string> {
  const generate = deps.newGrantId ?? defaultNewGrantId
  for (let attempt = 0; attempt < MAX_GRANT_ID_ATTEMPTS; attempt += 1) {
    const grantId = generate()
    if (!(await turn.find(grantId))) return grantId
  }
  throw new Error('could not generate an unused grant ID')
}

function sameRecord(left: GrantRecord | undefined, right: GrantRecord): boolean {
  return (
    left !== undefined &&
    left.grantId === right.grantId &&
    left.accountId === right.accountId &&
    left.labGrantKey === right.labGrantKey &&
    left.labAccountId === right.labAccountId
  )
}

async function alreadyRegistered(turn: OpeningTurn, record: GrantRecord): Promise<boolean> {
  try {
    return sameRecord(await turn.find(record.grantId), record)
  } catch {
    return false
  }
}

async function register(
  turn: OpeningTurn,
  record: GrantRecord,
  deps: GrantOpenerDeps,
): Promise<void> {
  const wait = deps.wait ?? ((ms: number) => sleep(ms))
  let failure: unknown
  for (let attempt = 0; attempt < REGISTRATION_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await wait(REGISTRATION_RETRY_MS * attempt)
    try {
      await turn.add(record)
      return
    } catch (error) {
      failure = error
      if (await alreadyRegistered(turn, record)) return
    }
  }
  throw failure
}

async function registerPending(turn: OpeningTurn, pending: GrantRecord[]): Promise<void> {
  for (const record of [...pending]) {
    try {
      await turn.add(record)
    } catch {
      if (!(await alreadyRegistered(turn, record))) continue
    }
    pending.splice(pending.indexOf(record), 1)
  }
}

async function recordsCounted(turn: OpeningTurn, pending: GrantRecord[]): Promise<GrantRecord[]> {
  await registerPending(turn, pending)
  const records = await turn.list()
  const known = new Set(records.map((record) => record.accountId))
  return [...records, ...pending.filter((record) => !known.has(record.accountId))]
}

async function openInTurn(
  turn: OpeningTurn,
  request: { lab: PublicKey; labAccountId: string },
  deps: GrantOpenerDeps,
  pending: GrantRecord[],
): Promise<OpenedGrant> {
  const { lab, labAccountId } = request
  const records = await recordsCounted(turn, pending)
  const open = await deps.countOpenGrants(records)
  if (open >= deps.maxOpenGrants) {
    throw new OpenGrantError(
      'too_many_open_grants',
      `${open} grants are still open; the limit is ${deps.maxOpenGrants}`,
    )
  }
  const ofLab = records.filter((record) => record.labAccountId === labAccountId)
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
  const grantId = await nextUnusedGrantId(turn, deps)
  const keys = { policy: deps.policyKey, lab, refund: deps.refundKey }
  const created = await deps.createAccount({
    key: buildGrantKey(keys),
    accountMemo: grantAccountMemo(grantId),
    transactionMemo: creationMemo(grantId, labAccountId),
  })
  const record = {
    grantId,
    accountId: created.accountId,
    labGrantKey: lab.toStringRaw(),
    labAccountId,
  }
  try {
    await register(turn, record, deps)
  } catch (error) {
    pending.push(record)
    const log = deps.log ?? ((line: string) => console.error(line))
    log(
      `registration failed after the account was created: grant ${grantId}, ` +
        `account ${created.accountId}, transaction ${created.transactionId}: ${errorMessage(error)}`,
    )
    throw new GrantNotRegisteredError({ grantId, ...created }, error)
  }
  return { grantId, ...created, key: describeGrantKey(keys) }
}

async function openOne(
  body: unknown,
  deps: GrantOpenerDeps,
  pending: GrantRecord[],
): Promise<OpenedGrant> {
  const request = validateOpenRequest(body, deps)
  return deps.registry.inOpeningTurn((turn) => openInTurn(turn, request, deps, pending))
}

export function grantOpener(deps: GrantOpenerDeps): (body: unknown) => Promise<OpenedGrant> {
  const pending: GrantRecord[] = []
  const waitMs = deps.openingWaitMs ?? OPENING_WAIT_MS
  return oneAtATimeWithin(
    (body: unknown) => openOne(body, deps, pending),
    waitMs,
    () => new OpeningBusyError(`another grant opening has held the turn for ${waitMs} ms`),
  )
}
