import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Env, Role, ServerConfig } from './config.ts'
import { redactText } from './redact.ts'
import { toolsByRole } from './server.ts'

const here = dirname(fileURLToPath(import.meta.url))
const bundled = import.meta.url.endsWith('.mjs')

export const serverEntry = bundled ? join(here, 'probono-mcp.mjs') : join(here, 'main.ts')
export const pluginRoot = bundled ? resolve(here, '..') : resolve(here, '../../plugins/claude-code')

export const SERVER_NAME = 'probono'

const passedThrough = [
  'AGENT_ROLE',
  'AGENT_DATA_DIR',
  'AGENT_PAUSE_FILE',
  'AGENT_DECISION_LOG',
  'AGENT_SESSION_MAX_USDC',
  'AGENT_SESSION_MAX_HBAR',
  'AGENT_SESSION_MAX_CALLS',
  'AGENT_WAIT_MAX_SECONDS',
  'AGENT_ACCOUNT_ID',
  'AGENT_ACCOUNT_KEY',
  'AGENT_ENS_NAME',
  'POLICY_SIGNER_URL',
  'POLICY_SIGNER_TOKEN',
  'PROBONO_POLICY_KEY',
  'PROBONO_NAME_SOURCE',
  'PROBONO_NAME_DIRECTORY',
  'SEPOLIA_RPC_URL',
  'PROBONO_DONOR_MANDATE',
  'PROBONO_DONATIONS_PATH',
  'PROBONO_TREASURY_POLICY',
  'PROBONO_SWAPS_PATH',
  'PROBONO_PROVIDER_POLICY',
  'PROBONO_PROVIDER_NODE_DIR',
  'PROBONO_PROVIDER_DIR',
  'PROBONO_OLLAMA_URL',
  'PROBONO_PROVIDER_GATEWAY_URL',
  'PROBONO_INDEXER_URL',
  'PROBONO_RECORDS_DIR',
  'PROBONO_GRANT_KEYS_DIR',
  'PROBONO_JOB_DIR',
  'PROBONO_REPORTS_DIR',
  'PROBONO_RESULT_BASE_URL',
  'PROBONO_PLATFORM_API_URL',
  'PROBONO_CONNECTION_FILE',
  'PROBONO_AGENT_KEYS_DIR',
  'REQUEST_FEED_TOPIC_ID',
  'RECEIPT_LOG_TOPIC_ID',
  'HEDERA_NETWORK',
]

export type HeadlessOptions = {
  role: Role
  prompt: string
  env: Env
  config: ServerConfig
  claudeBin?: string
  model?: string
  maxTurns?: number
  timeoutMs?: number
  killGraceMs?: number
  signal?: AbortSignal
  cwd?: string
}

export type LoggedCall = { tool: string; ok: boolean | null; reason: string | null }

export type HeadlessRun = {
  startedAt: string
  finishedAt: string
  exitCode: number | null
  completed: boolean
  serverConnected: boolean
  timedOut: boolean
  interrupted: boolean
  toolCalls: LoggedCall[]
  turns: number | null
  costUsd: number | null
  usage: unknown
  report: string
  reportPath: string | null
  metaPath: string | null
}

export function allowedToolNames(role: Role): string[] {
  return toolsByRole[role]
    .filter((tool) => !tool.beforeConnection)
    .map((tool) => `mcp__${SERVER_NAME}__${tool.name}`)
}

export function mcpConfig(env: Env): string {
  const references = Object.fromEntries(
    passedThrough.filter((name) => env[name]?.trim()).map((name) => [name, `\${${name}}`]),
  )
  return JSON.stringify({
    mcpServers: {
      [SERVER_NAME]: {
        type: 'stdio',
        command: process.execPath,
        args: [serverEntry],
        env: references,
      },
    },
  })
}

export async function roleInstructions(role: Role): Promise<string> {
  const text = await readFile(join(pluginRoot, 'agents', `${role}.md`), 'utf8')
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
}

export async function claudeArgs(options: HeadlessOptions): Promise<string[]> {
  return [
    '-p',
    options.prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--append-system-prompt',
    await roleInstructions(options.role),
    '--mcp-config',
    mcpConfig(options.env),
    '--strict-mcp-config',
    '--tools',
    '',
    '--allowedTools',
    allowedToolNames(options.role).join(','),
    '--permission-mode',
    'dontAsk',
    '--max-turns',
    String(options.maxTurns ?? 40),
    ...(options.model ? ['--model', options.model] : []),
  ]
}

type StreamMessage = Record<string, unknown>

type Stream = { connected: boolean; result: StreamMessage | null }

function isRecord(value: unknown): value is StreamMessage {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parsedLines(text: string): StreamMessage[] {
  return text.split('\n').flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line)
      return isRecord(value) ? [value] : []
    } catch {
      return []
    }
  })
}

function readStream(stdout: string): Stream {
  const messages = parsedLines(stdout)
  const init = messages.find((message) => message.type === 'system' && message.subtype === 'init')
  const servers = Array.isArray(init?.mcp_servers) ? init.mcp_servers : []
  const connected = servers.some(
    (server) => isRecord(server) && server.name === SERVER_NAME && server.status === 'connected',
  )
  const result = messages.findLast((message) => message.type === 'result') ?? null
  return { connected, result }
}

async function logLines(path: string): Promise<StreamMessage[]> {
  try {
    return parsedLines(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function callsAfter(lines: StreamMessage[]): LoggedCall[] {
  return lines
    .filter((line) => line.stage === 'after' && typeof line.tool === 'string')
    .map((line) => ({
      tool: String(line.tool),
      ok: typeof line.ok === 'boolean' ? line.ok : null,
      reason: typeof line.reason === 'string' ? line.reason : null,
    }))
}

type Finished = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  interrupted: boolean
}

function runClaude(bin: string, args: string[], env: Env, options: HeadlessOptions) {
  const timeoutMs = options.timeoutMs ?? 30 * 60_000
  const graceMs = options.killGraceMs ?? 10_000
  return new Promise<Finished>((done) => {
    const child = spawn(bin, args, {
      env: env as NodeJS.ProcessEnv,
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let interrupted = false
    let killer: NodeJS.Timeout | undefined
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const stop = () => {
      child.kill('SIGTERM')
      killer = setTimeout(() => child.kill('SIGKILL'), graceMs)
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    const onAbort = () => {
      interrupted = true
      stop()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (code: number | null, extra = '') => {
      clearTimeout(timer)
      clearTimeout(killer)
      options.signal?.removeEventListener('abort', onAbort)
      done({ code, stdout, stderr: `${stderr}${extra}`, timedOut, interrupted })
    }
    child.on('error', (error) => finish(null, error.message))
    child.on('close', (code) => finish(code))
  })
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

async function written(path: string, text: string): Promise<string | null> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, text, { mode: 0o600 })
    return path
  } catch {
    return null
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null
}

export async function runHeadless(options: HeadlessOptions): Promise<HeadlessRun> {
  const started = new Date()
  const env = { ...options.env, AGENT_ROLE: options.role }
  const logPath = options.config.decisionLog
  const linesBefore = (await logLines(logPath)).length
  const finished = await runClaude(
    options.claudeBin ?? 'claude',
    await claudeArgs({ ...options, env }),
    env,
    options,
  )
  const stream = readStream(finished.stdout)
  const toolCalls = callsAfter((await logLines(logPath)).slice(linesBefore))
  const secrets = options.config.secrets
  const answer = stream.result
  const text =
    typeof answer?.result === 'string' && answer.result ? answer.result : finished.stderr.trim()
  const report = redactText(text, secrets)
  const name = `${options.role}-${stamp(started)}`
  const directory = dirname(logPath)
  const reportPath = await written(join(directory, `${name}-report.md`), `${report}\n`)
  const agentSucceeded =
    finished.code === 0 && answer?.subtype === 'success' && answer.is_error !== true
  const run: HeadlessRun = {
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    exitCode: finished.code,
    completed:
      agentSucceeded &&
      !finished.timedOut &&
      !finished.interrupted &&
      stream.connected &&
      toolCalls.length > 0 &&
      reportPath !== null,
    serverConnected: stream.connected,
    timedOut: finished.timedOut,
    interrupted: finished.interrupted,
    toolCalls,
    turns: numberOrNull(answer?.num_turns),
    costUsd: numberOrNull(answer?.total_cost_usd),
    usage: answer?.usage ?? null,
    report,
    reportPath,
    metaPath: null,
  }
  const metaPath = join(directory, `${name}-run.json`)
  run.metaPath = await written(
    metaPath,
    `${redactText(JSON.stringify({ ...run, metaPath }, null, 2), secrets)}\n`,
  )
  return run
}
