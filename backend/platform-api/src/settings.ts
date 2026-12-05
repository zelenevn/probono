import { config, entityIdPattern } from '@probono/shared'

export type Env = Record<string, string | undefined>

export type Settings = {
  host: string
  port: number
  publicUrl: string
  signerUrl: string
  signerPublicUrl: string
  webRunnerUrl: string
  allowedOrigins: string[]
  adminToken: string
  requestTopicId: string
  receiptTopicId: string
  pluginVersion: string
  env: Env
}

export class SettingsError extends Error {
  override name = 'SettingsError'
}

const DEFAULT_API_URL = 'http://localhost:8087'
const DEFAULT_SIGNER_URL = 'http://localhost:8081'
const DEFAULT_WEB_RUNNER_URL = 'http://localhost:8088'
const DEFAULT_PLUGIN_VERSION = '0.5.0'
const MIN_TOKEN_LENGTH = 32

function optional(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value && !value.includes('xxxxx') ? value : undefined
}

function httpUrl(name: string, text: string): URL {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError(`${name} ${text} is not a URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SettingsError(`${name} must be an http or https URL, got ${text}`)
  }
  return url
}

function baseUrl(env: Env, name: string, fallback: string): string {
  const text = optional(env, name) ?? fallback
  httpUrl(name, text)
  return text.replace(/\/+$/, '')
}

function listenAddress(env: Env): { host: string; port: number } {
  const text = optional(env, 'PLATFORM_API_URL') ?? DEFAULT_API_URL
  const url = httpUrl('PLATFORM_API_URL', text)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (url.port) return { host, port: Number(url.port) }
  if (url.protocol === 'http:') return { host, port: 80 }
  throw new SettingsError(`PLATFORM_API_URL ${text} has no port to listen on`)
}

function origins(env: Env): string[] {
  const text = optional(env, 'PLATFORM_ALLOWED_ORIGINS') ?? ''
  const listed = text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const url = httpUrl('PLATFORM_ALLOWED_ORIGINS', entry)
      if (url.origin !== entry.replace(/\/$/, '')) {
        throw new SettingsError(`PLATFORM_ALLOWED_ORIGINS entry ${entry} is not an origin`)
      }
      return url.origin
    })
  if (listed.length === 0) {
    throw new SettingsError(
      'PLATFORM_ALLOWED_ORIGINS is not set: name the origins of the pages that may call the signed routes, comma-separated',
    )
  }
  return listed
}

function adminToken(env: Env): string {
  const token = optional(env, 'PLATFORM_ADMIN_TOKEN')
  if (!token) throw new SettingsError('environment variable PLATFORM_ADMIN_TOKEN is not set')
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new SettingsError(`PLATFORM_ADMIN_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`)
  }
  return token
}

function topicId(env: Env, name: string, fallback: string): string {
  const value = optional(env, name)
  if (value === undefined) return fallback
  if (!entityIdPattern.test(value)) {
    throw new SettingsError(`${name} ${value} is not a topic ID like 0.0.1234`)
  }
  return value
}

export function loadSettings(env: Env): Settings {
  const { host, port } = listenAddress(env)
  const signerUrl = baseUrl(env, 'POLICY_SIGNER_URL', DEFAULT_SIGNER_URL)
  return {
    host,
    port,
    publicUrl: baseUrl(env, 'PLATFORM_API_PUBLIC_URL', `http://${host}:${port}`),
    signerUrl,
    signerPublicUrl: baseUrl(env, 'POLICY_SIGNER_PUBLIC_URL', signerUrl),
    webRunnerUrl: baseUrl(env, 'WEB_RUNNER_URL', DEFAULT_WEB_RUNNER_URL),
    allowedOrigins: origins(env),
    adminToken: adminToken(env),
    requestTopicId: topicId(env, 'REQUEST_FEED_TOPIC_ID', config.topics.requests.id),
    receiptTopicId: topicId(env, 'RECEIPT_LOG_TOPIC_ID', config.topics.receipts.id),
    pluginVersion: optional(env, 'PROBONO_PLUGIN_VERSION') ?? DEFAULT_PLUGIN_VERSION,
    env,
  }
}

export function databaseUrl(env: Env): string {
  const text = optional(env, 'PLATFORM_DB_URL')
  if (!text) {
    throw new SettingsError(
      'environment variable PLATFORM_DB_URL is not set: name the Postgres database, like postgres://user:password@host:5432/platform',
    )
  }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new SettingsError('PLATFORM_DB_URL is not a URL')
  }
  if ((url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') || url.hostname === '') {
    throw new SettingsError('PLATFORM_DB_URL must be a postgres:// URL with a host')
  }
  return text
}
