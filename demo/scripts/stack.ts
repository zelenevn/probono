import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const demoRoot = resolve(import.meta.dirname, '..')
export const repoRoot = resolve(demoRoot, '..')
export const stackRoot = join(repoRoot, 'deploy', 'local')
export const stateDir = join(demoRoot, '.state')
export const labDataDir = join(stateDir, 'lab')
export const donorDataDir = join(stateDir, 'donor')
export const reportsDir = join(labDataDir, 'reports')
export const recordsDir = join(labDataDir, 'records')
export const mandateFile = join(stateDir, 'mandate.json')
export const transfersFile = join(stateDir, 'operator-transfers.json')
export const runsDir = join(stateDir, 'runs')
export const toolsBin = join(repoRoot, 'agents', 'tools', 'src', 'bin.ts')
export const runLabScript = join(repoRoot, 'agents', 'grant-tools', 'src', 'run-lab.ts')
export const taskFile = join(demoRoot, 'task.md')

export const signerUrl = 'http://127.0.0.1:8081'
export const indexerUrl = 'http://127.0.0.1:8084'
export const mirrorUrl = 'https://testnet.mirrornode.hedera.com'
export const REPORT_PORT = 8099
export const defaultResultBaseUrl = `http://127.0.0.1:${REPORT_PORT}/reports`
export const OPERATOR_LIMIT_UNITS = 100_000n
export const MANDATE_TOTAL_UNITS = 1_000_000n
export const OPERATOR_HBAR_LIMIT_TINYBAR = 4_000_000_000n

export type Env = Record<string, string>

export function parseEnvFile(text: string): Env {
  const env: Env = {}
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim())
    if (match?.[1]) env[match[1]] = (match[2] ?? '').replace(/^["']|["']$/g, '')
  }
  return env
}

export async function stackEnv(): Promise<Env> {
  return parseEnvFile(await readFile(join(stackRoot, '.env'), 'utf8'))
}

export function need(env: Env, name: string): string {
  const value = env[name]
  if (!value)
    throw new Error(`${name} is missing from deploy/local/.env; run deploy/local/setup.sh`)
  return value
}

function shared(env: Env): Env {
  return {
    HEDERA_NETWORK: 'testnet',
    POLICY_SIGNER_URL: signerUrl,
    PROBONO_POLICY_KEY: need(env, 'PROBONO_POLICY_KEY'),
    PROBONO_NAME_SOURCE: 'file',
    PROBONO_NAME_DIRECTORY: join(stackRoot, '.state', 'names.json'),
    REQUEST_FEED_TOPIC_ID: need(env, 'REQUEST_FEED_TOPIC_ID'),
    RECEIPT_LOG_TOPIC_ID: need(env, 'RECEIPT_LOG_TOPIC_ID'),
  }
}

export type LabRunSettings = {
  maxCalls: number
  maxUsdc: string
  maxTurns: number
  timeoutSeconds: number
  resultBaseUrl: string
  model: string
}

export function labEnv(env: Env, settings: LabRunSettings): Env {
  return {
    ...shared(env),
    AGENT_ROLE: 'lab',
    AGENT_DATA_DIR: labDataDir,
    AGENT_ACCOUNT_ID: need(env, 'LAB_ACCOUNT_ID'),
    AGENT_ACCOUNT_KEY: need(env, 'LAB_ACCOUNT_KEY'),
    AGENT_ENS_NAME: need(env, 'LAB_NAME'),
    POLICY_SIGNER_TOKEN: need(env, 'POLICY_SIGNER_TOKEN'),
    PROBONO_JOB_DIR: demoRoot,
    PROBONO_RESULT_BASE_URL: settings.resultBaseUrl,
    AGENT_SESSION_MAX_CALLS: String(settings.maxCalls),
    AGENT_SESSION_MAX_USDC: settings.maxUsdc,
    AGENT_MAX_TURNS: String(settings.maxTurns),
    AGENT_RUN_TIMEOUT_SECONDS: String(settings.timeoutSeconds),
    AGENT_WAIT_MAX_SECONDS: '600',
    AGENT_MODEL: settings.model,
  }
}

export function donorEnv(env: Env): Env {
  return {
    ...shared(env),
    AGENT_ACCOUNT_ID: need(env, 'DONOR_ACCOUNT_ID'),
    AGENT_ACCOUNT_KEY: need(env, 'DONOR_ACCOUNT_KEY'),
    AGENT_ENS_NAME: need(env, 'DONOR_NAME'),
    PROBONO_DONOR_MANDATE: mandateFile,
    PROBONO_DONATIONS_PATH: join(donorDataDir, 'donations.json'),
    PROBONO_RECORDS_DIR: join(donorDataDir, 'records'),
  }
}

export function secretsOf(env: Env): string[] {
  return Object.entries(env)
    .filter(([name]) => /KEY|TOKEN|PASSWORD/.test(name) && name !== 'PROBONO_POLICY_KEY')
    .map(([, value]) => value)
    .filter((value) => value.length >= 16)
    .flatMap((value) => [value, value.replace(/^0x/i, '')])
}

export function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((clean, secret) => clean.split(secret).join('[redacted]'), text)
}

export async function getJson<T>(url: string, timeoutMs = 15_000): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return (await response.json()) as T
}

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs: number,
  pollMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: string | null = null
  for (;;) {
    const value = await probe().catch((error: unknown) => {
      lastError = error instanceof Error ? error.message : String(error)
      return undefined
    })
    if (value !== undefined) return value
    if (Date.now() > deadline) {
      const cause = lastError === null ? '' : `; the last attempt failed: ${lastError}`
      throw new Error(`timed out waiting for ${what}${cause}`)
    }
    await sleep(pollMs)
  }
}
