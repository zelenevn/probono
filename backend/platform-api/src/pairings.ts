import { createHash, randomInt } from 'node:crypto'
import { PublicKey } from '@hiero-ledger/sdk'
import { defsSchema } from '@probono/shared'
import type { ApplicationStore } from './application-store.ts'
import type { CreationReader } from './creations.ts'
import { HttpError, isRecord } from './http.ts'
import type { AccountReader } from './mirror.ts'
import {
  type PairingRecord,
  type PairingRole,
  type PairingStore,
  WAITING_MS,
} from './pairing-store.ts'
import type { Route } from './server.ts'
import { decodeMirrorKey, sameKey, simpleKey, soloKeys } from './signatures.ts'

export type PairingDeps = {
  store: PairingStore
  applications: Pick<ApplicationStore, 'get'>
  accounts: AccountReader
  creations: CreationReader
  frontendUrl: string
  now?: () => number
  newCode?: () => string
  sleep?: (ms: number) => Promise<void>
}

export type PairingStatus = 'waiting' | 'account_created' | 'applied' | 'name_issued' | 'expired'

export type PairingView = {
  code: string
  role: PairingRole
  agentPublicKey: string
  fingerprint: string
  status: PairingStatus
  accountId: string | null
  ownerAccount: string | null
  applicationId: string | null
  ensName: string | null
  createdAt: string
  expiresAt: string
}

export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const HOUR_MS = 60 * 60 * 1000
const ALL_PER_HOUR = 60
const ACCOUNT_ATTEMPTS = 5
const ACCOUNT_RETRY_MS = 2_000
const roles: readonly PairingRole[] = ['lab', 'donor', 'provider', 'buyer']
const accountPattern = new RegExp(defsSchema.$defs.account.pattern)
const rawEd25519 = /^[0-9a-f]{64}$/
const codePattern = new RegExp(`^([${CODE_ALPHABET}]{4})-?([${CODE_ALPHABET}]{4})$`)
const applicationIdPattern = /^app-[0-9a-f]{16}$/

function payloadInvalid(detail: string): never {
  throw new HttpError(400, 'payload_invalid', detail)
}

function mismatch(detail: string): never {
  throw new HttpError(400, 'account_mismatch', detail)
}

export function newPairingCode(): string {
  const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)])
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}

export function normalizeCode(text: string): string | null {
  const match = codePattern.exec(text.trim().toUpperCase())
  return match ? `${match[1]}-${match[2]}` : null
}

export function fingerprintOf(publicKeyHex: string): string {
  const hex = createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex')
  return (hex.slice(0, 16).match(/.{4}/g) ?? []).join('-')
}

function readBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) payloadInvalid('the body must be a JSON object')
  return body
}

function readAgentKey(value: unknown): string {
  const hex = typeof value === 'string' ? value.trim().replace(/^0x/i, '').toLowerCase() : ''
  if (!rawEd25519.test(hex)) {
    payloadInvalid('agentPublicKey must be a raw ED25519 public key, 64 hex characters')
  }
  try {
    PublicKey.fromStringED25519(hex)
  } catch {
    payloadInvalid('agentPublicKey is not a valid ED25519 public key')
  }
  return hex
}

function readRole(value: unknown): PairingRole {
  if (typeof value !== 'string' || !roles.includes(value as PairingRole)) {
    payloadInvalid(`role must be one of ${roles.join(', ')}`)
  }
  return value as PairingRole
}

function isExpired(record: PairingRecord, now: number): boolean {
  return record.status === 'waiting' && now >= Date.parse(record.expiresAt)
}

async function view(record: PairingRecord, deps: PairingDeps, now: number): Promise<PairingView> {
  let status: PairingStatus = isExpired(record, now) ? 'expired' : record.status
  let ensName: string | null = null
  if (record.applicationId !== null) {
    const application = await deps.applications.get(record.applicationId)
    if (application?.status === 'name_issued') {
      status = 'name_issued'
      ensName = application.ensName
    }
  }
  return {
    code: record.code,
    role: record.role,
    agentPublicKey: record.agentPublicKey,
    fingerprint: record.fingerprint,
    status,
    accountId: record.accountId,
    ownerAccount: record.ownerAccount,
    applicationId: record.applicationId,
    ensName,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  }
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return ''
  }
}

function codeOf(params: string[]): string {
  const code = normalizeCode(decoded(params[0] ?? ''))
  if (!code) throw new HttpError(404, 'pairing_unknown', 'no pairing has this code')
  return code
}

function known(record: PairingRecord | null, code: string): PairingRecord {
  if (!record) throw new HttpError(404, 'pairing_unknown', `no pairing ${code}`)
  return record
}

function refuseExpired(record: PairingRecord, now: number): void {
  if (isExpired(record, now)) {
    throw new HttpError(
      410,
      'pairing_expired',
      `pairing ${record.code} expired at ${record.expiresAt}`,
    )
  }
}

function sameAccountOrConflict(record: PairingRecord, accountId: string, now: number): boolean {
  refuseExpired(record, now)
  if (record.status === 'waiting') return false
  if (record.accountId === accountId) return true
  throw new HttpError(
    409,
    'pairing_state',
    `pairing ${record.code} already has account ${record.accountId}`,
  )
}

async function waitForCreation(accountId: string, deps: PairingDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
  for (let attempt = 1; ; attempt += 1) {
    const creation = await deps.creations(accountId)
    if (creation !== null || attempt >= ACCOUNT_ATTEMPTS) return creation
    await sleep(ACCOUNT_RETRY_MS)
  }
}

function oneOfTwo(mirrorKey: unknown, accountId: string): [PublicKey, PublicKey] {
  const key = decodeMirrorKey(mirrorKey)
  const threshold = key?.thresholdKey
  const members = threshold?.keys?.keys ?? []
  if (threshold?.threshold !== 1 || members.length !== 2) {
    mismatch(`the key of ${accountId} is not a list of two keys of which one alone may sign`)
  }
  const [first, second] = members.map((member) => simpleKey(member))
  if (!first || !second) mismatch(`a key in the list of ${accountId} is not a simple key`)
  return [first, second]
}

async function ownerOf(
  accountId: string,
  agentPublicKey: string,
  deps: PairingDeps,
): Promise<string> {
  const creation = await waitForCreation(accountId, deps)
  const account = creation === null ? null : await deps.accounts(accountId)
  if (creation === null || account === null) {
    mismatch(`the Mirror Node shows no account ${accountId}, or it is deleted`)
  }
  const [first, second] = oneOfTwo(account.key, accountId)
  const agent = PublicKey.fromStringED25519(agentPublicKey)
  const firstIsAgent = sameKey(first, agent)
  const secondIsAgent = sameKey(second, agent)
  if (firstIsAgent === secondIsAgent) {
    mismatch(
      firstIsAgent
        ? `both keys of ${accountId} are the agent's key`
        : `neither key of ${accountId} is the agent's key ${agentPublicKey}`,
    )
  }
  const other = firstIsAgent ? second : first
  if (creation.payer === null) {
    mismatch(`the Mirror Node shows no transaction that created ${accountId}`)
  }
  const payer = await deps.accounts(creation.payer)
  if (payer === null) {
    mismatch(`${creation.payer}, which paid for the creation of ${accountId}, no longer exists`)
  }
  if (!soloKeys(payer.key).some((key) => sameKey(key, other))) {
    mismatch(
      `the other key of ${accountId} is not the key of ${creation.payer}, which paid for its creation`,
    )
  }
  return creation.payer
}

async function create(body: unknown, deps: PairingDeps, now: number): Promise<PairingRecord> {
  const fields = readBody(body)
  const role = readRole(fields.role)
  const agentPublicKey = readAgentKey(fields.agentPublicKey)
  return deps.store.add((kept) => {
    const recent = kept.filter((record) => now - Date.parse(record.createdAt) < HOUR_MS)
    if (recent.length >= ALL_PER_HOUR) {
      throw new HttpError(
        429,
        'too_many_pairings',
        `at most ${ALL_PER_HOUR} new pairings an hour; try again later`,
      )
    }
    let code = (deps.newCode ?? newPairingCode)()
    while (kept.some((record) => record.code === code)) code = newPairingCode()
    return {
      code,
      role,
      agentPublicKey,
      fingerprint: fingerprintOf(agentPublicKey),
      status: 'waiting',
      accountId: null,
      ownerAccount: null,
      applicationId: null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + WAITING_MS).toISOString(),
      accountAt: null,
    }
  }, now)
}

async function attachAccount(
  code: string,
  body: unknown,
  deps: PairingDeps,
  now: () => number,
): Promise<PairingRecord> {
  const accountId = readBody(body).accountId
  if (typeof accountId !== 'string' || !accountPattern.test(accountId)) {
    payloadInvalid('accountId must be an account ID like 0.0.1234')
  }
  const record = known(await deps.store.get(code, now()), code)
  if (sameAccountOrConflict(record, accountId, now())) return record
  const owner = await ownerOf(accountId, record.agentPublicKey, deps)
  const at = now()
  return deps.store.change(code, at, (current) => {
    const found = known(current, code)
    if (sameAccountOrConflict(found, accountId, at)) return found
    return {
      ...found,
      status: 'account_created',
      accountId,
      ownerAccount: owner,
      accountAt: new Date(at).toISOString(),
    }
  })
}

async function attachApplication(
  code: string,
  body: unknown,
  deps: PairingDeps,
  now: number,
): Promise<PairingRecord> {
  const applicationId = readBody(body).applicationId
  if (typeof applicationId !== 'string' || !applicationIdPattern.test(applicationId)) {
    payloadInvalid('applicationId must be an application ID like app-0123456789abcdef')
  }
  const record = known(await deps.store.get(code, now), code)
  refuseExpired(record, now)
  if (record.accountId === null) {
    throw new HttpError(409, 'pairing_state', `pairing ${code} has no account yet`)
  }
  if (record.applicationId === applicationId) return record
  if ((await view(record, deps, now)).status === 'name_issued') {
    throw new HttpError(409, 'pairing_state', `pairing ${code} already has its name`)
  }
  const application = await deps.applications.get(applicationId)
  if (!application) {
    throw new HttpError(400, 'application_mismatch', `no application ${applicationId}`)
  }
  if (application.agentAccount !== record.accountId) {
    throw new HttpError(
      400,
      'application_mismatch',
      `application ${applicationId} is for agent account ${application.agentAccount}, not ${record.accountId}`,
    )
  }
  if (application.ownerAccount !== record.ownerAccount) {
    throw new HttpError(
      400,
      'application_mismatch',
      `application ${applicationId} was made by ${application.ownerAccount}, not the owner ${record.ownerAccount}`,
    )
  }
  return deps.store.change(code, now, (current) => {
    const found = known(current, code)
    if (found.accountId !== record.accountId) {
      throw new HttpError(409, 'pairing_state', `pairing ${code} changed; read it again`)
    }
    return { ...found, status: 'applied', applicationId }
  })
}

export function pairingRoutes(deps: PairingDeps): Route[] {
  const now = deps.now ?? Date.now
  return [
    {
      method: 'POST',
      pattern: /^\/pairings$/,
      access: 'public',
      handle: async ({ json }) => {
        const at = now()
        const record = await create(await json(), deps, at)
        const url = `${deps.frontendUrl}/connect/${record.code}`
        return { status: 201, body: { ...(await view(record, deps, at)), url } }
      },
    },
    {
      method: 'GET',
      pattern: /^\/pairings\/([^/]+)$/,
      access: 'public',
      handle: async ({ params }) => {
        const code = codeOf(params)
        const at = now()
        const record = known(await deps.store.get(code, at), code)
        return { status: 200, body: await view(record, deps, at) }
      },
    },
    {
      method: 'POST',
      pattern: /^\/pairings\/([^/]+)\/account$/,
      access: 'public',
      handle: async ({ params, json }) => {
        const code = codeOf(params)
        const record = await attachAccount(code, await json(), deps, now)
        return { status: 200, body: await view(record, deps, now()) }
      },
    },
    {
      method: 'POST',
      pattern: /^\/pairings\/([^/]+)\/application$/,
      access: 'public',
      handle: async ({ params, json }) => {
        const code = codeOf(params)
        const record = await attachApplication(code, await json(), deps, now())
        return { status: 200, body: await view(record, deps, now()) }
      },
    },
  ]
}
