import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { config } from '@probono/shared'
import { type NameSource, nameSourceFrom, parsePolicyKeyHex, ToolsError } from '@probono/tools'
import { SettingsError } from './errors.ts'
import { KEY_ENCRYPTION_KEY_ENV, parseKeyEncryptionKey } from './key-cipher.ts'

export { SettingsError } from './errors.ts'

export type Settings = {
  host: string
  port: number
  allowedOrigins: string[]
  allowedDomains: string[]
  names: NameSource
  mirrorNodeUrl: string
  signerUrl: string
  signerToken: string
  policyKeyHex: string
  receiptTopicId: string
  databaseUrl: string
  keyEncryptionKey: Buffer
  recordsDir: string
}

export type Env = Record<string, string | undefined>

const DEFAULT_LISTEN_URL = 'http://localhost:8088'
const DEFAULT_SIGNER_URL = 'http://localhost:8081'
const MIN_TOKEN_LENGTH = 32
export const DATABASE_URL_ENV = 'WEB_RUNNER_DB_URL'

export function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value && !value.includes('xxxxx') ? value : undefined
}

export function required(env: Env, name: string): string {
  const value = optional(env, name)
  if (!value) throw new SettingsError(`environment variable ${name} is not set`)
  return value
}

function checkTestnet(env: Env): void {
  const network = optional(env, 'HEDERA_NETWORK')
  if (network !== undefined && network !== 'testnet') {
    throw new SettingsError(`HEDERA_NETWORK is ${network}, but the web runner only runs on testnet`)
  }
  if (config.network !== 'testnet') throw new SettingsError('the shared config is not testnet')
}

function listenAddress(env: Env): { host: string; port: number } {
  const text = optional(env, 'WEB_RUNNER_URL') ?? DEFAULT_LISTEN_URL
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(`WEB_RUNNER_URL ${text} is not a URL`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (url.port) return { host, port: Number(url.port) }
  if (url.protocol === 'http:') return { host, port: 80 }
  throw new SettingsError(`WEB_RUNNER_URL ${text} has no port to listen on`)
}

function origins(env: Env): string[] {
  const text = required(env, 'WEB_RUNNER_ALLOWED_ORIGINS')
  return text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      let url: URL
      try {
        url = new URL(entry)
      } catch {
        throw new SettingsError(`WEB_RUNNER_ALLOWED_ORIGINS has ${entry}, which is not an origin`)
      }
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== entry) {
        throw new SettingsError(
          `WEB_RUNNER_ALLOWED_ORIGINS has ${entry}; write origins like https://platform.example`,
        )
      }
      return entry
    })
}

function names(env: Env): NameSource {
  try {
    return nameSourceFrom(env)
  } catch (error) {
    if (error instanceof ToolsError) throw new SettingsError(error.detail)
    throw error
  }
}

function signerUrl(env: Env): string {
  const text = optional(env, 'POLICY_SIGNER_URL') ?? DEFAULT_SIGNER_URL
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(`POLICY_SIGNER_URL ${text} is not a URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SettingsError('POLICY_SIGNER_URL must be an http or https URL')
  }
  return text
}

function signerToken(env: Env): string {
  const token = required(env, 'POLICY_SIGNER_TOKEN')
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new SettingsError(`POLICY_SIGNER_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`)
  }
  return token
}

function policyKeyHex(env: Env): string {
  try {
    return parsePolicyKeyHex(required(env, 'PROBONO_POLICY_KEY'))
  } catch (error) {
    if (error instanceof ToolsError) throw new SettingsError(error.detail)
    throw error
  }
}

function receiptTopic(env: Env): string {
  const value = optional(env, 'RECEIPT_LOG_TOPIC_ID') ?? config.topics.receipts.id
  if (!/^0\.0\.[1-9][0-9]*$/.test(value)) {
    throw new SettingsError(`RECEIPT_LOG_TOPIC_ID ${value} is not a topic ID like 0.0.1234`)
  }
  return value
}

function databaseUrl(env: Env): string {
  const text = required(env, DATABASE_URL_ENV)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(
      `${DATABASE_URL_ENV} is not a URL; write it like postgres://user:password@host:5432/database`,
    )
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new SettingsError(
      `${DATABASE_URL_ENV} must be a postgres:// or postgresql:// URL, like postgres://user:password@host:5432/database`,
    )
  }
  return text
}

export function loadSettings(env: Env): Settings {
  checkTestnet(env)
  const allowedOrigins = origins(env)
  return {
    ...listenAddress(env),
    allowedOrigins,
    allowedDomains: allowedOrigins.map((origin) => new URL(origin).host),
    names: names(env),
    mirrorNodeUrl: config.mirrorNodeUrl,
    signerUrl: signerUrl(env),
    signerToken: signerToken(env),
    policyKeyHex: policyKeyHex(env),
    receiptTopicId: receiptTopic(env),
    databaseUrl: databaseUrl(env),
    keyEncryptionKey: parseKeyEncryptionKey(env[KEY_ENCRYPTION_KEY_ENV]),
    recordsDir: resolve(
      optional(env, 'WEB_RUNNER_RECORDS_DIR') ?? join(tmpdir(), 'web-runner-records'),
    ),
  }
}
