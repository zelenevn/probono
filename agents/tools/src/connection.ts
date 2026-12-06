import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, open, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { entityIdPattern } from '@probono/shared'
import { PAYER_ID_ENV, PAYER_KEY_ENV } from './account.ts'
import { configured } from './cli-support.ts'
import { ToolsError } from './errors.ts'
import { POLICY_KEY_ENV } from './grant-account.ts'
import { isRecord } from './patterns.ts'
import { PLATFORM_URL_ENV } from './platform.ts'
import { SIGNER_URL_ENV } from './signer-client.ts'

export const CONNECTION_FILE_ENV = 'PROBONO_CONNECTION_FILE'
export const ROLE_ENV = 'AGENT_ROLE'
export const NAME_ENV = 'AGENT_ENS_NAME'

export const connectionRoles = ['lab', 'donor', 'provider', 'buyer'] as const

export type ConnectionRole = (typeof connectionRoles)[number]

export type Connection = {
  role: ConnectionRole
  accountId: string
  keyFile: string
  ownerAccount: string
  ensName: string | null
  platformApiUrl: string
  policySignerUrl: string | null
  policyKey: string | null
  code: string
  pairedAt: string
}

export type PendingPairing = {
  role: ConnectionRole
  code: string
  url: string
  fingerprint: string
  agentPublicKey: string
  keyFile: string
  platformApiUrl: string
  createdAt: string
  expiresAt: string
}

type Env = Record<string, string | undefined>

export type ConnectionPlace = { dir?: string }

export function isConnectionRole(value: unknown): value is ConnectionRole {
  return typeof value === 'string' && (connectionRoles as readonly string[]).includes(value)
}

export function defaultConnectionsDir(): string {
  return join(homedir(), '.probono', 'connections')
}

export function connectionPath(
  env: Env,
  role: ConnectionRole,
  place: ConnectionPlace = {},
): string {
  return (
    configured(env, CONNECTION_FILE_ENV) ??
    join(place.dir ?? defaultConnectionsDir(), `${role}.json`)
  )
}

export function pendingPathOf(path: string): string {
  return path.endsWith('.json') ? `${path.slice(0, -5)}.pending.json` : `${path}.pending.json`
}

export function datedPathOf(path: string, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-')
  return path.endsWith('.json') ? `${path.slice(0, -5)}.${stamp}.json` : `${path}.${stamp}`
}

function readJsonIfPresent(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ToolsError('config_invalid', `the file ${path} cannot be read`, { cause: error })
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ToolsError('config_invalid', `the file ${path} is not JSON`, { cause: error })
  }
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function fieldText(body: Record<string, unknown>, field: string, path: string): string {
  const value = body[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new ToolsError('config_invalid', `the file ${path} has no ${field}`)
  }
  return value
}

export function readConnection(path: string): Connection | null {
  const body = readJsonIfPresent(path)
  if (body === undefined) return null
  if (!isRecord(body) || !isConnectionRole(body.role)) {
    throw new ToolsError('config_invalid', `the connection file ${path} names no known role`)
  }
  const accountId = fieldText(body, 'accountId', path)
  const ownerAccount = fieldText(body, 'ownerAccount', path)
  if (!entityIdPattern.test(accountId) || !entityIdPattern.test(ownerAccount)) {
    throw new ToolsError(
      'config_invalid',
      `the connection file ${path} holds a malformed account ID`,
    )
  }
  return {
    role: body.role,
    accountId,
    keyFile: fieldText(body, 'keyFile', path),
    ownerAccount,
    ensName: textOrNull(body.ensName),
    platformApiUrl: fieldText(body, 'platformApiUrl', path),
    policySignerUrl: textOrNull(body.policySignerUrl),
    policyKey: textOrNull(body.policyKey),
    code: fieldText(body, 'code', path),
    pairedAt: fieldText(body, 'pairedAt', path),
  }
}

export function readPending(path: string): PendingPairing | null {
  const body = readJsonIfPresent(path)
  if (body === undefined) return null
  if (!isRecord(body) || !isConnectionRole(body.role)) {
    throw new ToolsError('config_invalid', `the pending pairing ${path} is malformed`)
  }
  const text = (field: string) => fieldText(body, field, path)
  return {
    role: body.role,
    code: text('code'),
    url: text('url'),
    fingerprint: text('fingerprint'),
    agentPublicKey: text('agentPublicKey'),
    keyFile: text('keyFile'),
    platformApiUrl: text('platformApiUrl'),
    createdAt: text('createdAt'),
    expiresAt: text('expiresAt'),
  }
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

export function writeConnection(path: string, connection: Connection): Promise<void> {
  return writePrivateJson(path, connection)
}

function singleConnection(dir: string): string | null {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  const found = names.filter((name) => connectionRoles.some((role) => name === `${role}.json`))
  return found.length === 1 && found[0] ? join(dir, found[0]) : null
}

export function activeConnectionPath(env: Env, place: ConnectionPlace = {}): string | null {
  const explicit = configured(env, CONNECTION_FILE_ENV)
  if (explicit) return explicit
  const role = configured(env, ROLE_ENV)
  if (isConnectionRole(role)) return connectionPath(env, role, place)
  if (role !== undefined) return null
  return singleConnection(place.dir ?? defaultConnectionsDir())
}

function readKeyFile(path: string): string {
  let text: string
  try {
    text = readFileSync(path, 'utf8').trim()
  } catch (error) {
    throw new ToolsError('config_invalid', `the agent's key file ${path} cannot be read`, {
      cause: error,
    })
  }
  if (text.length === 0) {
    throw new ToolsError('config_invalid', `the agent's key file ${path} is empty`)
  }
  return text
}

export function applicableConnection(env: Env, place: ConnectionPlace = {}): Connection | null {
  const path = activeConnectionPath(env, place)
  const connection = path ? readConnection(path) : null
  if (!connection) return null
  const role = configured(env, ROLE_ENV)
  if (role !== undefined && role !== connection.role) return null
  const account = configured(env, PAYER_ID_ENV)
  if (account !== undefined && account !== connection.accountId) return null
  return connection
}

export function connectedEnv(env: Env, place: ConnectionPlace = {}): Env {
  const connection = applicableConnection(env, place)
  if (!connection) return env
  const filled: Env = { ...env }
  const fill = (name: string, value: string | null | (() => string)) => {
    if (configured(env, name) !== undefined || value === null) return
    filled[name] = typeof value === 'function' ? value() : value
  }
  fill(ROLE_ENV, connection.role)
  fill(PAYER_ID_ENV, connection.accountId)
  fill(PAYER_KEY_ENV, () => readKeyFile(connection.keyFile))
  fill(NAME_ENV, connection.ensName)
  fill(SIGNER_URL_ENV, connection.policySignerUrl)
  fill(POLICY_KEY_ENV, connection.policyKey)
  fill(PLATFORM_URL_ENV, connection.platformApiUrl)
  return filled
}

export type PairingLogLine = {
  role: ConnectionRole
  step: string
  ok: boolean
  reason?: string | null
  inputs?: Record<string, unknown>
  time: Date
}

export function decisionLogPath(env: Env, role: ConnectionRole): string {
  const dataDir = configured(env, 'AGENT_DATA_DIR') ?? join(homedir(), '.probono', role)
  return configured(env, 'AGENT_DECISION_LOG') ?? join(dataDir, 'decisions.jsonl')
}

export async function appendPairingLog(path: string, line: PairingLogLine): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const entry = {
    time: line.time.toISOString(),
    role: line.role,
    tool: 'connect',
    stage: 'after',
    inputs: { step: line.step, ...line.inputs },
    ok: line.ok,
    reason: line.reason ?? null,
    transactions: [],
  }
  await appendFile(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
}
