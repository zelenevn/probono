import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { link, rename, rm, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { proto } from '@hiero-ledger/proto'
import { PrivateKey } from '@hiero-ledger/sdk'
import { entityIdPattern } from '@probono/shared'
import { configured } from './cli-support.ts'
import {
  appendPairingLog,
  type Connection,
  type ConnectionPlace,
  type ConnectionRole,
  connectionPath,
  datedPathOf,
  decisionLogPath,
  type PairingLogLine,
  type PendingPairing,
  pendingPathOf,
  readConnection,
  readPending,
  writeConnection,
  writePrivateJson,
} from './connection.ts'
import { ToolsError } from './errors.ts'
import { readAccountKey } from './grant-account.ts'
import type { MirrorOptions } from './mirror.ts'
import { defaultAgentKeysDir, simpleMirrorKey, writeAgentKey } from './owner.ts'
import { isRecord } from './patterns.ts'
import { PLATFORM_URL_ENV, type PlatformClientOptions, platformCaller } from './platform.ts'

export const DEFAULT_PLATFORM_API_URL = 'https://probono-platform-api.zlnck.dev'
export const PAIRING_POLL_MS = 3_000

export type PairingStatus = 'waiting' | 'account_created' | 'applied' | 'name_issued' | 'expired'

export type PairingView = {
  code: string
  role: ConnectionRole
  agentPublicKey: string
  fingerprint: string
  status: PairingStatus
  accountId: string | null
  ownerAccount: string | null
  applicationId: string | null
  ensName: string | null
  createdAt: string
  expiresAt: string
  url?: string
}

export type ApplicationState = { status: string; ensName: string; rejectionReason: string | null }

export type PairingClient = {
  create(role: ConnectionRole, agentPublicKey: string): Promise<PairingView & { url: string }>
  read(code: string): Promise<PairingView>
  application(id: string): Promise<ApplicationState>
  signer(): Promise<{ url: string | null; policyKey: string | null }>
}

type Env = Record<string, string | undefined>

export type PairingDeps = MirrorOptions & {
  client?: (platformApiUrl: string) => PairingClient
  readKey?: (accountId: string) => Promise<unknown>
  place?: ConnectionPlace
  now?: () => number
  log?: (line: PairingLogLine) => Promise<void>
}

export type PairingState =
  | { state: 'not_connected'; path: string }
  | { state: 'waiting'; path: string; pending: PendingPairing; pairing: PairingView }
  | { state: 'expired'; path: string; pending: PendingPairing }
  | {
      state: 'connected'
      path: string
      connection: Connection
      pairing: PairingView | null
      application: ApplicationState | null
      saved: boolean
      named: boolean
    }

const statuses: readonly PairingStatus[] = [
  'waiting',
  'account_created',
  'applied',
  'name_issued',
  'expired',
]

export function fingerprintOf(publicKeyHex: string): string {
  const hex = createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex')
  return (hex.slice(0, 16).match(/.{4}/g) ?? []).join('-')
}

function platformError(detail: string): never {
  throw new ToolsError('platform_error', detail)
}

function textOrNull(body: Record<string, unknown>, field: string): string | null {
  const value = body[field]
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') platformError(`the pairing's ${field} is not a string`)
  return value
}

function viewFrom(body: Record<string, unknown>): PairingView {
  const text = (field: string) => {
    const value = body[field]
    if (typeof value !== 'string' || value.length === 0) {
      platformError(`the platform's pairing has no ${field}`)
    }
    return value
  }
  const status = text('status') as PairingStatus
  if (!statuses.includes(status)) platformError(`the pairing has an unknown status ${status}`)
  const accountId = textOrNull(body, 'accountId')
  if (accountId !== null && !entityIdPattern.test(accountId)) {
    platformError(`the pairing names a malformed account ${accountId}`)
  }
  return {
    code: text('code'),
    role: text('role') as ConnectionRole,
    agentPublicKey: text('agentPublicKey'),
    fingerprint: text('fingerprint'),
    status,
    accountId,
    ownerAccount: textOrNull(body, 'ownerAccount'),
    applicationId: textOrNull(body, 'applicationId'),
    ensName: textOrNull(body, 'ensName'),
    createdAt: text('createdAt'),
    expiresAt: text('expiresAt'),
    ...(typeof body.url === 'string' ? { url: body.url } : {}),
  }
}

export function pairingClient(options: PlatformClientOptions): PairingClient {
  const call = platformCaller(options)
  return {
    async create(role, agentPublicKey) {
      const answer = await call('POST', 'pairings', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role, agentPublicKey }),
      })
      const view = viewFrom(answer)
      if (!view.url) platformError('the new pairing has no url')
      return { ...view, url: view.url }
    },
    async read(code) {
      return viewFrom(await call('GET', `pairings/${encodeURIComponent(code)}`))
    },
    async application(id) {
      const answer = await call('GET', `applications/${encodeURIComponent(id)}`)
      return {
        status: typeof answer.status === 'string' ? answer.status : 'unknown',
        ensName: typeof answer.ensName === 'string' ? answer.ensName : '',
        rejectionReason: typeof answer.rejectionReason === 'string' ? answer.rejectionReason : null,
      }
    },
    async signer() {
      const answer = await call('GET', 'config')
      const signer = isRecord(answer.policySigner) ? answer.policySigner : {}
      const text = (value: unknown) =>
        typeof value === 'string' && value.length > 0 ? value : null
      return { url: text(signer.url), policyKey: text(signer.policyKey) }
    },
  }
}

export function platformApiUrlOf(env: Env): string {
  return (configured(env, PLATFORM_URL_ENV) ?? DEFAULT_PLATFORM_API_URL).replace(/\/+$/, '')
}

function clientFor(deps: PairingDeps, url: string): PairingClient {
  return (deps.client ?? ((base) => pairingClient({ url: base, fetch: deps.fetch })))(url)
}

function decode(mirrorKey: unknown): proto.Key | null {
  if (!isRecord(mirrorKey) || mirrorKey._type !== 'ProtobufEncoded') return null
  if (typeof mirrorKey.key !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(mirrorKey.key)) return null
  try {
    return proto.Key.decode(Buffer.from(mirrorKey.key, 'hex'))
  } catch {
    return null
  }
}

export function keyHoldsAlone(mirrorKey: unknown, publicKeyHex: string): boolean {
  const own = publicKeyHex.toLowerCase()
  if (simpleMirrorKey(mirrorKey)?.hex === own) return true
  const key = decode(mirrorKey)
  const holds = (member: proto.IKey) =>
    member.ed25519?.length === 32 && Buffer.from(member.ed25519).toString('hex') === own
  if (key?.thresholdKey?.threshold === 1) return (key.thresholdKey.keys?.keys ?? []).some(holds)
  const list = key?.keyList?.keys ?? []
  return list.length === 1 && list[0] !== undefined && holds(list[0])
}

async function logLine(deps: PairingDeps, env: Env, line: Omit<PairingLogLine, 'time'>) {
  const entry = { ...line, time: new Date((deps.now ?? Date.now)()) }
  if (deps.log) return deps.log(entry)
  await appendPairingLog(decisionLogPath(env, line.role), entry)
}

export type StartOptions = { replace: boolean; reuse?: boolean; keysDir?: string }

export type Started = {
  pending: PendingPairing
  path: string
  replaced: string | null
  reused: boolean
}

async function reusable(pendingPath: string, deps: PairingDeps): Promise<PendingPairing | null> {
  const pending = readPending(pendingPath)
  if (!pending) return null
  if ((deps.now ?? Date.now)() >= Date.parse(pending.expiresAt)) return null
  const pairing = await clientFor(deps, pending.platformApiUrl).read(pending.code)
  return pairing.status === 'expired' ? null : pending
}

export async function startPairing(
  env: Env,
  role: ConnectionRole,
  options: StartOptions,
  deps: PairingDeps = {},
): Promise<Started> {
  const path = connectionPath(env, role, deps.place)
  const pendingPath = pendingPathOf(path)
  const exists = existsSync(path)
  if (exists && !options.replace) {
    throw new ToolsError(
      'already_connected',
      `the ${role} agent is already connected (${path}); run probono connect --role ${role} --new to pair it again`,
    )
  }
  if (options.reuse && !exists) {
    const pending = await reusable(pendingPath, deps)
    if (pending) return { pending, path, replaced: null, reused: true }
  }
  let replaced: string | null = null
  if (exists) {
    replaced = datedPathOf(path, new Date((deps.now ?? Date.now)()))
    await rename(path, replaced)
  }
  const key = PrivateKey.generateED25519()
  const keyFile = await writeAgentKey(options.keysDir ?? defaultAgentKeysDir(env), key)
  const agentPublicKey = key.publicKey.toStringRaw()
  const platformApiUrl = platformApiUrlOf(env)
  const created = await clientFor(deps, platformApiUrl).create(role, agentPublicKey)
  const fingerprint = fingerprintOf(agentPublicKey)
  if (created.agentPublicKey !== agentPublicKey || created.fingerprint !== fingerprint) {
    throw new ToolsError(
      'platform_error',
      'the platform answered with another key or fingerprint than the agent sent; nothing was saved',
    )
  }
  const pending: PendingPairing = {
    role,
    code: created.code,
    url: created.url,
    fingerprint,
    agentPublicKey,
    keyFile,
    platformApiUrl,
    createdAt: created.createdAt,
    expiresAt: created.expiresAt,
  }
  await writePrivateJson(pendingPath, pending)
  await logLine(deps, env, {
    role,
    step: 'pairing_started',
    ok: true,
    inputs: { code: pending.code, fingerprint },
  })
  return { pending, path, replaced, reused: false }
}

async function moveKeyFile(keyFile: string, accountId: string): Promise<string> {
  const target = join(dirname(keyFile), `${accountId}.key`)
  if (keyFile === target) return target
  if (!existsSync(keyFile) && existsSync(target)) return target
  try {
    await link(keyFile, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
    throw new ToolsError(
      'key_store_failed',
      `could not rename the agent's key file to ${target} (${code})`,
    )
  }
  await unlink(keyFile)
  return target
}

async function complete(
  env: Env,
  path: string,
  pending: PendingPairing,
  pairing: PairingView,
  accountId: string,
  deps: PairingDeps,
): Promise<Connection> {
  const refuse = async (detail: string): Promise<never> => {
    await logLine(deps, env, {
      role: pending.role,
      step: 'account_refused',
      ok: false,
      reason: 'pairing_key_mismatch',
      inputs: { code: pending.code, accountId },
    })
    throw new ToolsError('pairing_key_mismatch', `${detail}; nothing was saved`)
  }
  if (pairing.agentPublicKey !== pending.agentPublicKey) {
    await refuse(`pairing ${pending.code} names another agent key than this agent's`)
  }
  const mirrorKey = await (deps.readKey ?? ((id) => readAccountKey(id, deps)))(accountId)
  if (!keyHoldsAlone(mirrorKey, pending.agentPublicKey)) {
    await refuse(
      `the key of ${accountId} on the Mirror Node does not let this agent's key ${pending.agentPublicKey} sign alone`,
    )
  }
  const ownerAccount = pairing.ownerAccount ?? ''
  if (!entityIdPattern.test(ownerAccount)) {
    throw new ToolsError('platform_error', `pairing ${pending.code} names no owner account`)
  }
  const signer = await clientFor(deps, pending.platformApiUrl).signer()
  const keyFile = await moveKeyFile(pending.keyFile, accountId)
  const connection: Connection = {
    role: pending.role,
    accountId,
    keyFile,
    ownerAccount,
    ensName: pairing.ensName,
    platformApiUrl: pending.platformApiUrl,
    policySignerUrl: signer.url,
    policyKey: signer.policyKey,
    code: pending.code,
    pairedAt: new Date((deps.now ?? Date.now)()).toISOString(),
  }
  await writeConnection(path, connection)
  await rm(pendingPathOf(path), { force: true })
  await logLine(deps, env, {
    role: pending.role,
    step: 'account_saved',
    ok: true,
    inputs: { code: pending.code, accountId, ownerAccount },
  })
  return connection
}

function isUnknownPairing(error: unknown): boolean {
  return error instanceof ToolsError && /\b404 pairing_unknown\b/.test(error.detail)
}

async function refresh(
  env: Env,
  path: string,
  connection: Connection,
  deps: PairingDeps,
  saved: boolean,
): Promise<PairingState> {
  const client = clientFor(deps, connection.platformApiUrl)
  let pairing: PairingView | null = null
  try {
    pairing = await client.read(connection.code)
  } catch (error) {
    if (!isUnknownPairing(error)) throw error
  }
  let current = connection
  let named = false
  if (pairing?.ensName && pairing.ensName !== connection.ensName) {
    current = { ...connection, ensName: pairing.ensName }
    await writeConnection(path, current)
    named = true
    await logLine(deps, env, {
      role: connection.role,
      step: 'name_saved',
      ok: true,
      inputs: { code: connection.code, ensName: pairing.ensName },
    })
  }
  const application =
    pairing?.applicationId && pairing.status !== 'name_issued'
      ? await client.application(pairing.applicationId)
      : null
  return { state: 'connected', path, connection: current, pairing, application, saved, named }
}

export async function advancePairing(
  env: Env,
  role: ConnectionRole,
  deps: PairingDeps = {},
): Promise<PairingState> {
  const path = connectionPath(env, role, deps.place)
  const connection = readConnection(path)
  if (connection) return refresh(env, path, connection, deps, false)
  const pending = readPending(pendingPathOf(path))
  if (!pending) return { state: 'not_connected', path }
  const pairing = await clientFor(deps, pending.platformApiUrl).read(pending.code)
  if (pairing.status === 'expired') return { state: 'expired', path, pending }
  if (pairing.accountId === null) return { state: 'waiting', path, pending, pairing }
  const saved = await complete(env, path, pending, pairing, pairing.accountId, deps)
  return refresh(env, path, saved, deps, true)
}
