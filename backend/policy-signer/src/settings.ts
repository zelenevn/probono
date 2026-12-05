import { resolve } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import { config, entityIdPattern } from '@probono/shared'
import { isDerHex, withoutHexPrefix } from './hex.ts'
import { fetchAccount, type MirrorOptions } from './mirror.ts'
import type { NameSource } from './name-source.ts'
import { isRecord } from './records.ts'
import { LAPSE_SECONDS_ROUNDED_UP } from './reservations.ts'

export type Settings = {
  operatorAccountId: string
  operatorKey: PrivateKey
  policyKey: PrivateKey
  refundKey: PrivateKey
  registryPath: string
  databaseUrl: string
  maxOpenGrants: number
  maxOpenGrantsPerLab: number
  maxGrantsPerLabPerDay: number
  host: string
  port: number
  mirrorNodeUrl: string
  usdcTokenId: string
  requestTopicId: string
  receiptTopicId: string
  names: NameSource
  perCallCap: bigint | null
  facilitatorFeePayer: string
  grantsToken: string
  closingIntervalSeconds: number
  closingStartupDelaySeconds: number
}

export type Operator = Pick<Settings, 'operatorAccountId' | 'operatorKey'>

type Env = Record<string, string | undefined>

export class SettingsError extends Error {
  override name = 'SettingsError'
}

const DEFAULT_SIGNER_URL = 'http://localhost:8081'
const DEFAULT_MAX_OPEN_GRANTS = 50
const DEFAULT_MAX_OPEN_GRANTS_PER_LAB = 3
const DEFAULT_MAX_GRANTS_PER_LAB_PER_DAY = 10
const MIN_TOKEN_LENGTH = 32
const RAW_KEY_HEX_LENGTH = 64
const DEFAULT_CLOSING_INTERVAL_SECONDS = 30
const MAX_CLOSING_INTERVAL_SECONDS = 3_600
export const MIN_CLOSING_STARTUP_DELAY_SECONDS = LAPSE_SECONDS_ROUNDED_UP
const defaultRegistryPath = resolve(import.meta.dirname, '..', '.data', 'grants.json')

function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value && !value.includes('xxxxx') ? value : undefined
}

function required(env: Env, name: string): string {
  const value = optional(env, name)
  if (!value) throw new SettingsError(`environment variable ${name} is not set`)
  return value
}

function mustMatch(env: Env, name: string, expected: string): void {
  const value = optional(env, name)
  if (value !== undefined && value.replace(/\/+$/, '') !== expected) {
    throw new SettingsError(`${name} is ${value}, but the signer only runs against ${expected}`)
  }
}

function checkTestnet(env: Env): void {
  mustMatch(env, 'HEDERA_NETWORK', 'testnet')
  if (config.network !== 'testnet') throw new SettingsError('the shared config is not testnet')
  mustMatch(env, 'HEDERA_MIRROR_URL', config.mirrorNodeUrl.replace(/\/+$/, ''))
  mustMatch(env, 'HEDERA_USDC_TOKEN_ID', config.usdc.tokenId)
}

function topicId(env: Env, name: string, fallback: string): string {
  const value = optional(env, name)
  if (value === undefined) return fallback
  if (!entityIdPattern.test(value)) {
    throw new SettingsError(`${name} ${value} is not a topic ID like 0.0.1234`)
  }
  return value
}

export const NAME_SOURCE_ENV = 'PROBONO_NAME_SOURCE'
export const PROVIDER_DIRECTORY_ENV = 'PROVIDER_DIRECTORY_PATH'
export const SEPOLIA_RPC_ENV = 'SEPOLIA_RPC_URL'

type Topics = { requestTopicId: string; receiptTopicId: string }

const sharedTopics: readonly string[] = [config.topics.requests.id, config.topics.receipts.id]

function sepoliaRpcUrl(env: Env): string | null {
  const text = optional(env, SEPOLIA_RPC_ENV)
  if (text === undefined) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(`${SEPOLIA_RPC_ENV} is not a URL`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SettingsError(`${SEPOLIA_RPC_ENV} must be an http or https URL`)
  }
  return text
}

function standInDirectory(env: Env, topics: Topics): NameSource {
  const path = optional(env, PROVIDER_DIRECTORY_ENV)
  if (!path) {
    throw new SettingsError(`${NAME_SOURCE_ENV}=file needs ${PROVIDER_DIRECTORY_ENV}`)
  }
  const shared = [topics.requestTopicId, topics.receiptTopicId].filter((id) =>
    sharedTopics.includes(id),
  )
  if (shared.length > 0) {
    throw new SettingsError(
      `${NAME_SOURCE_ENV}=file is allowed on scratch topics only, but ${shared.join(' and ')} ` +
        `${shared.length > 1 ? 'are shared topics' : 'is a shared topic'}; set REQUEST_FEED_TOPIC_ID ` +
        `and RECEIPT_LOG_TOPIC_ID to your own topics, or read names from ENS`,
    )
  }
  return { source: 'file', path }
}

function nameSource(env: Env, topics: Topics): NameSource {
  const source = optional(env, NAME_SOURCE_ENV) ?? 'ens'
  if (source === 'file') return standInDirectory(env, topics)
  if (source !== 'ens') {
    throw new SettingsError(`${NAME_SOURCE_ENV} must be ens or file, got ${source}`)
  }
  if (optional(env, PROVIDER_DIRECTORY_ENV)) {
    throw new SettingsError(
      `${PROVIDER_DIRECTORY_ENV} is set but names are read from ENS; set ${NAME_SOURCE_ENV}=file to use the stand-in, or unset it`,
    )
  }
  return { source: 'ens', rpcUrl: sepoliaRpcUrl(env) }
}

function derPrivateKey(name: string, text: string): PrivateKey {
  if (!isDerHex(text)) throw new SettingsError(`${name} must be a DER-encoded private key in hex`)
  try {
    return PrivateKey.fromStringDer(text)
  } catch {
    throw new SettingsError(`${name} is not a valid DER-encoded private key`)
  }
}

function derPrivateKeyFromEnv(env: Env, name: string): PrivateKey {
  return derPrivateKey(name, withoutHexPrefix(required(env, name)))
}

async function operatorKey(
  env: Env,
  accountId: string,
  mirror: MirrorOptions,
): Promise<PrivateKey> {
  const text = withoutHexPrefix(required(env, 'HEDERA_OPERATOR_KEY'))
  if (isDerHex(text) && text.length > RAW_KEY_HEX_LENGTH) {
    return derPrivateKey('HEDERA_OPERATOR_KEY', text)
  }
  const { key } = await fetchAccount(accountId, mirror)
  const keyType = isRecord(key) ? key._type : undefined
  try {
    if (keyType === 'ED25519') return PrivateKey.fromStringED25519(text)
    if (keyType === 'ECDSA_SECP256K1') return PrivateKey.fromStringECDSA(text)
  } catch {
    throw new SettingsError('HEDERA_OPERATOR_KEY is not a valid private key')
  }
  throw new SettingsError(
    `operator ${accountId} has key type ${String(keyType)}; a raw HEDERA_OPERATOR_KEY needs ED25519 or ECDSA_SECP256K1`,
  )
}

function listenAddress(env: Env): { host: string; port: number } {
  const text = optional(env, 'POLICY_SIGNER_URL') ?? DEFAULT_SIGNER_URL
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(`POLICY_SIGNER_URL ${text} is not a URL`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (url.port) return { host, port: Number(url.port) }
  if (url.protocol === 'http:') return { host, port: 80 }
  throw new SettingsError(`POLICY_SIGNER_URL ${text} has no port to listen on`)
}

function positiveInteger(env: Env, name: string, fallback: number): number {
  const text = optional(env, name)
  if (text === undefined) return fallback
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new SettingsError(`${name} must be a positive integer, got ${text}`)
  }
  return value
}

const usdcAmount = /^([0-9]+)(?:\.([0-9]+))?$/

function perCallCap(env: Env): bigint | null {
  const text = optional(env, 'PER_CALL_CAP_USDC')
  if (text === undefined) return null
  const { decimals } = config.usdc
  const [, whole = '', fraction = ''] = usdcAmount.exec(text) ?? []
  if (!whole || fraction.length > decimals) {
    throw new SettingsError(
      `PER_CALL_CAP_USDC must be a USDC amount with at most ${decimals} decimals, got ${text}`,
    )
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0'))
  if (units <= 0n) throw new SettingsError('PER_CALL_CAP_USDC must be above zero')
  return units
}

type SecondsRange = { fallback: number; least: number; most?: number }

function wholeSeconds(env: Env, name: string, range: SecondsRange): number {
  const text = optional(env, name)
  if (text === undefined) return range.fallback
  const value = Number(text)
  const most = range.most ?? Number.POSITIVE_INFINITY
  if (
    !/^[0-9]+$/.test(text) ||
    !Number.isSafeInteger(value) ||
    value < range.least ||
    value > most
  ) {
    const bounds =
      range.most === undefined ? `at least ${range.least}` : `from ${range.least} to ${range.most}`
    throw new SettingsError(`${name} must be a whole number of seconds ${bounds}, got ${text}`)
  }
  return value
}

export const DATABASE_URL_ENV = 'POLICY_SIGNER_DB_URL'

function databaseUrl(env: Env): string {
  const text = required(env, DATABASE_URL_ENV)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(`${DATABASE_URL_ENV} is not a URL`)
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new SettingsError(`${DATABASE_URL_ENV} must be a postgres:// or postgresql:// URL`)
  }
  return text
}

function grantsToken(env: Env): string {
  const token = required(env, 'POLICY_SIGNER_TOKEN')
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new SettingsError(`POLICY_SIGNER_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`)
  }
  return token
}

export async function loadOperator(env: Env, mirror: MirrorOptions = {}): Promise<Operator> {
  checkTestnet(env)
  const operatorAccountId = required(env, 'HEDERA_OPERATOR_ID')
  if (!entityIdPattern.test(operatorAccountId)) {
    throw new SettingsError(`HEDERA_OPERATOR_ID ${operatorAccountId} is not an account ID`)
  }
  return { operatorAccountId, operatorKey: await operatorKey(env, operatorAccountId, mirror) }
}

export async function loadSettings(env: Env, mirror: MirrorOptions = {}): Promise<Settings> {
  checkTestnet(env)
  const policyKey = derPrivateKeyFromEnv(env, 'POLICY_KEY')
  const refundKey = derPrivateKeyFromEnv(env, 'REFUND_KEY')
  if (policyKey.publicKey.toStringRaw() === refundKey.publicKey.toStringRaw()) {
    throw new SettingsError('POLICY_KEY and REFUND_KEY must differ')
  }
  const topics = {
    requestTopicId: topicId(env, 'REQUEST_FEED_TOPIC_ID', config.topics.requests.id),
    receiptTopicId: topicId(env, 'RECEIPT_LOG_TOPIC_ID', config.topics.receipts.id),
  }
  const settings = {
    policyKey,
    refundKey,
    grantsToken: grantsToken(env),
    registryPath: optional(env, 'GRANT_REGISTRY_PATH') ?? defaultRegistryPath,
    databaseUrl: databaseUrl(env),
    maxOpenGrants: positiveInteger(env, 'MAX_OPEN_GRANTS', DEFAULT_MAX_OPEN_GRANTS),
    maxOpenGrantsPerLab: positiveInteger(
      env,
      'MAX_OPEN_GRANTS_PER_LAB',
      DEFAULT_MAX_OPEN_GRANTS_PER_LAB,
    ),
    maxGrantsPerLabPerDay: positiveInteger(
      env,
      'MAX_GRANTS_PER_LAB_PER_DAY',
      DEFAULT_MAX_GRANTS_PER_LAB_PER_DAY,
    ),
    names: nameSource(env, topics),
    perCallCap: perCallCap(env),
    closingIntervalSeconds: wholeSeconds(env, 'CLOSING_INTERVAL_SECONDS', {
      fallback: DEFAULT_CLOSING_INTERVAL_SECONDS,
      least: 1,
      most: MAX_CLOSING_INTERVAL_SECONDS,
    }),
    closingStartupDelaySeconds: wholeSeconds(env, 'CLOSING_STARTUP_DELAY_SECONDS', {
      fallback: MIN_CLOSING_STARTUP_DELAY_SECONDS,
      least: MIN_CLOSING_STARTUP_DELAY_SECONDS,
    }),
    ...listenAddress(env),
    mirrorNodeUrl: config.mirrorNodeUrl,
    usdcTokenId: config.usdc.tokenId,
    ...topics,
    facilitatorFeePayer: config.facilitator.feePayer,
  }
  return { ...settings, ...(await loadOperator(env, mirror)) }
}
