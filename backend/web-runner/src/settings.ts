import { config } from '@probono/shared'
import { type NameSource, nameSourceFrom, ToolsError } from '@probono/tools'

export type Settings = {
  host: string
  port: number
  allowedOrigins: string[]
  allowedDomains: string[]
  names: NameSource
  mirrorNodeUrl: string
}

export type Env = Record<string, string | undefined>

export class SettingsError extends Error {
  override name = 'SettingsError'
}

const DEFAULT_LISTEN_URL = 'http://localhost:8088'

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

export function loadSettings(env: Env): Settings {
  checkTestnet(env)
  const allowedOrigins = origins(env)
  return {
    ...listenAddress(env),
    allowedOrigins,
    allowedDomains: allowedOrigins.map((origin) => new URL(origin).host),
    names: names(env),
    mirrorNodeUrl: config.mirrorNodeUrl,
  }
}
