import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describeNames, hbarUnits, nameSourceFrom, ToolsError, usdcUnits } from '@probono/tools'

export const roles = ['lab', 'donor', 'provider', 'buyer'] as const

export type Role = (typeof roles)[number]

export type Env = Record<string, string | undefined>

export type ServerConfig = {
  role: Role
  dataDir: string
  pauseFile: string
  decisionLog: string
  sessionMaxUnits: bigint
  sessionMaxTinybar: bigint
  sessionMaxCalls: number
  waitMaxSeconds: number
  names: string
  secrets: string[]
  recordsDir: string
  reportsDir: string
  jobDir: string | null
  resultBaseUrl: string | null
  platformUrl: string | null
}

export const DEFAULT_SESSION_MAX_USDC = '0.10'
export const DEFAULT_SESSION_MAX_HBAR = '10'
export const DEFAULT_SESSION_MAX_CALLS = 10
export const DEFAULT_WAIT_MAX_SECONDS = 600

const secretNames = ['AGENT_ACCOUNT_KEY', 'POLICY_SIGNER_TOKEN', 'SEPOLIA_RPC_URL']

export class ConfigError extends Error {
  override name = 'ConfigError'
}

function value(env: Env, name: string): string | undefined {
  const text = env[name]?.trim()
  return text && !text.includes('xxxxx') ? text : undefined
}

function roleOf(env: Env): Role {
  const text = value(env, 'AGENT_ROLE')
  const role = roles.find((candidate) => candidate === text)
  if (!role) throw new ConfigError(`AGENT_ROLE must be one of ${roles.join(', ')}`)
  return role
}

export function wholeNumber(env: Env, name: string, fallback: number, least: number): number {
  const text = value(env, name)
  if (text === undefined) return fallback
  const number = Number(text)
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(number) || number < least) {
    throw new ConfigError(`${name} must be a whole number of at least ${least}`)
  }
  return number
}

function sessionMaxUnits(env: Env): bigint {
  const text = value(env, 'AGENT_SESSION_MAX_USDC') ?? DEFAULT_SESSION_MAX_USDC
  const units = usdcUnits(text)
  if (units === null)
    throw new ConfigError('AGENT_SESSION_MAX_USDC must be a USDC amount, like 0.10')
  return units
}

function sessionMaxTinybar(env: Env): bigint {
  const text = value(env, 'AGENT_SESSION_MAX_HBAR') ?? DEFAULT_SESSION_MAX_HBAR
  const tinybar = hbarUnits(text)
  if (tinybar === null)
    throw new ConfigError('AGENT_SESSION_MAX_HBAR must be an HBAR amount, like 10')
  return tinybar
}

function resultBaseUrl(env: Env): string | null {
  const text = value(env, 'PROBONO_RESULT_BASE_URL')
  if (text === undefined) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new ConfigError('PROBONO_RESULT_BASE_URL must be an http or https URL')
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.search || url.hash) {
    throw new ConfigError(
      'PROBONO_RESULT_BASE_URL must be an http or https URL with no query or fragment',
    )
  }
  if (url.username || url.password) {
    throw new ConfigError('PROBONO_RESULT_BASE_URL must not carry credentials')
  }
  return text.replace(/\/+$/, '')
}

function platformUrl(env: Env): string | null {
  const text = value(env, 'PROBONO_PLATFORM_API_URL')
  if (text === undefined) return null
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new ConfigError('PROBONO_PLATFORM_API_URL must be an http or https URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError('PROBONO_PLATFORM_API_URL must be an http or https URL')
  }
  if (url.username || url.password) {
    throw new ConfigError('PROBONO_PLATFORM_API_URL must not carry credentials')
  }
  return text.replace(/\/+$/, '')
}

function secretVariants(env: Env): string[] {
  return secretNames
    .map((name) => value(env, name))
    .filter((secret): secret is string => secret !== undefined && secret.length >= 16)
    .flatMap((secret) => [secret, secret.replace(/^0x/i, '')])
}

function namesOf(env: Env): string {
  try {
    return describeNames(nameSourceFrom(env))
  } catch (error) {
    if (error instanceof ToolsError) throw new ConfigError(error.detail)
    throw error
  }
}

export function loadConfig(env: Env): ServerConfig {
  const role = roleOf(env)
  const dataDir = resolve(value(env, 'AGENT_DATA_DIR') ?? join(homedir(), '.probono', role))
  return {
    role,
    dataDir,
    pauseFile: resolve(value(env, 'AGENT_PAUSE_FILE') ?? join(dataDir, 'PAUSED')),
    decisionLog: resolve(value(env, 'AGENT_DECISION_LOG') ?? join(dataDir, 'decisions.jsonl')),
    sessionMaxUnits: sessionMaxUnits(env),
    sessionMaxTinybar: sessionMaxTinybar(env),
    sessionMaxCalls: wholeNumber(env, 'AGENT_SESSION_MAX_CALLS', DEFAULT_SESSION_MAX_CALLS, 0),
    waitMaxSeconds: wholeNumber(env, 'AGENT_WAIT_MAX_SECONDS', DEFAULT_WAIT_MAX_SECONDS, 1),
    names: namesOf(env),
    secrets: secretVariants(env),
    recordsDir: resolve(value(env, 'PROBONO_RECORDS_DIR') ?? join(dataDir, 'records')),
    reportsDir: resolve(value(env, 'PROBONO_REPORTS_DIR') ?? join(dataDir, 'reports')),
    jobDir: value(env, 'PROBONO_JOB_DIR') ? resolve(value(env, 'PROBONO_JOB_DIR') as string) : null,
    resultBaseUrl: resultBaseUrl(env),
    platformUrl: platformUrl(env),
  }
}

export function toolsEnv(env: Env, config: ServerConfig): Env {
  const inData = (name: string, path: string) => value(env, name) ?? join(config.dataDir, path)
  return {
    ...env,
    PROBONO_GRANT_KEYS_DIR: inData('PROBONO_GRANT_KEYS_DIR', 'grant-keys'),
    PROBONO_DONATIONS_PATH: inData('PROBONO_DONATIONS_PATH', 'donations.json'),
    PROBONO_RECORDS_DIR: inData('PROBONO_RECORDS_DIR', 'records'),
    PROBONO_SWAPS_PATH: inData('PROBONO_SWAPS_PATH', 'swaps.json'),
    PROBONO_PROVIDER_DIR: inData('PROBONO_PROVIDER_DIR', 'provider'),
  }
}

export function presentOrUnreadable(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}
