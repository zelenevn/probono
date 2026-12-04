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
  'AGENT_SESSION_MAX_CALLS',
  'AGENT_WAIT_MAX_SECONDS',
  'AGENT_ACCOUNT_ID',
  'AGENT_ACCOUNT_KEY',
  'AGENT_ENS_NAME',
  'POLICY_SIGNER_URL',
  'POLICY_SIGNER_TOKEN',
  'PROBONO_POLICY_KEY',
  'PROBONO_NAME_DIRECTORY',
  'PROBONO_DONOR_MANDATE',
  'PROBONO_DONATIONS_PATH',
  'PROBONO_RECORDS_DIR',
  'PROBONO_GRANT_KEYS_DIR',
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
  cwd?: string
}

export type HeadlessRun = {
  startedAt: string
  finishedAt: string
  exitCode: number | null
  completed: boolean
  turns: number | null
  costUsd: number | null
  usage: unknown
  report: string
  reportPath: string
  metaPath: string
}

export function allowedToolNames(role: Role): string[] {
  return toolsByRole[role].map((tool) => `mcp__${SERVER_NAME}__${tool.name}`)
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
    'json',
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

type ClaudeAnswer = {
  result?: unknown
  is_error?: unknown
  subtype?: unknown
  num_turns?: unknown
  total_cost_usd?: unknown
  usage?: unknown
}

function parseAnswer(stdout: string): ClaudeAnswer {
  try {
    return JSON.parse(stdout) as ClaudeAnswer
  } catch {
    return { result: stdout.trim(), is_error: true, subtype: 'unparsed_output' }
  }
}

function runClaude(bin: string, args: string[], env: Env, timeoutMs: number, cwd?: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(bin, args, {
      env: env as NodeJS.ProcessEnv,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ code: null, stdout, stderr: `${stderr}${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stdout, stderr })
    })
  })
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

export async function runHeadless(options: HeadlessOptions): Promise<HeadlessRun> {
  const started = new Date()
  const env = { ...options.env, AGENT_ROLE: options.role }
  const { code, stdout, stderr } = await runClaude(
    options.claudeBin ?? 'claude',
    await claudeArgs({ ...options, env }),
    env,
    options.timeoutMs ?? 30 * 60_000,
    options.cwd,
  )
  const answer = parseAnswer(stdout)
  const secrets = options.config.secrets
  const report = redactText(
    typeof answer.result === 'string' && answer.result ? answer.result : stderr.trim(),
    secrets,
  )
  const completed = code === 0 && answer.is_error !== true && answer.subtype === 'success'
  const directory = dirname(options.config.decisionLog)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const name = `${options.role}-${stamp(started)}`
  const reportPath = join(directory, `${name}-report.md`)
  const metaPath = join(directory, `${name}-run.json`)
  const run: HeadlessRun = {
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    exitCode: code,
    completed,
    turns: typeof answer.num_turns === 'number' ? answer.num_turns : null,
    costUsd: typeof answer.total_cost_usd === 'number' ? answer.total_cost_usd : null,
    usage: answer.usage ?? null,
    report,
    reportPath,
    metaPath,
  }
  await writeFile(reportPath, `${report}\n`, { mode: 0o600 })
  await writeFile(metaPath, `${redactText(JSON.stringify(run, null, 2), secrets)}\n`, {
    mode: 0o600,
  })
  return run
}
