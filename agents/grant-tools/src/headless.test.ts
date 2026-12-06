import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SECRET, testConfig } from '../test/fakes.ts'
import { allowedToolNames, claudeArgs, mcpConfig, roleInstructions } from './headless.ts'

const script = resolve(import.meta.dirname, 'run-donor.ts')

type Behaviour = {
  connected?: boolean
  decisions?: { tool: string; ok: boolean }[]
  subtype?: string
  result?: string
  sleepMs?: number
  ignoreTerm?: boolean
  lockLogFolder?: boolean
}

const locked: string[] = []

afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o700)
})

function fakeClaude(dir: string, behaviour: Behaviour): string {
  const path = join(dir, 'claude')
  writeFileSync(join(dir, 'behaviour.json'), JSON.stringify(behaviour))
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require('node:fs')
const { dirname, join } = require('node:path')
const behaviour = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'behaviour.json'))}, 'utf8'))
fs.writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)))
const log = process.env.AGENT_DECISION_LOG || join(process.env.AGENT_DATA_DIR, 'decisions.jsonl')
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
if (behaviour.ignoreTerm) process.on('SIGTERM', () => {})
say({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'probono', status: behaviour.connected === false ? 'failed' : 'connected' }] })
for (const d of behaviour.decisions || []) {
  fs.mkdirSync(dirname(log), { recursive: true })
  fs.appendFileSync(log, JSON.stringify({ time: '', role: 'donor', tool: d.tool, stage: 'after', inputs: {}, ok: d.ok, reason: null, transactions: [] }) + '\\n')
}
if (behaviour.lockLogFolder) fs.chmodSync(dirname(log), 0o500)
setTimeout(() => {
  say({ type: 'result', subtype: behaviour.subtype || 'success', is_error: false, num_turns: 3, total_cost_usd: 0.01, result: behaviour.result || 'done' })
  process.exit(0)
}, behaviour.sleepMs || 0)
`,
  )
  chmodSync(path, 0o755)
  return path
}

function donorEnv(dir: string, claude: string, extra: Record<string, string> = {}) {
  return {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    AGENT_DATA_DIR: join(dir, 'data'),
    AGENT_ACCOUNT_ID: '0.0.7001',
    AGENT_ACCOUNT_KEY: SECRET,
    CLAUDE_BIN: claude,
    ...extra,
  }
}

function runDonor(dir: string, behaviour: Behaviour, extra: Record<string, string> = {}) {
  const claude = fakeClaude(dir, behaviour)
  return spawnSync(process.execPath, [script], {
    env: donorEnv(dir, claude, extra),
    encoding: 'utf8',
  })
}

function fresh(): string {
  return mkdtempSync(join(tmpdir(), 'run-donor-'))
}

const gave = [
  { tool: 'list_requests', ok: true },
  { tool: 'fund_grant', ok: true },
]
const lookedOnly = [{ tool: 'list_requests', ok: true }]

describe('the headless run', () => {
  it('allows only the role’s tools', () => {
    expect(allowedToolNames('donor')).toEqual([
      'mcp__probono__list_requests',
      'mcp__probono__verify_request',
      'mcp__probono__quote_swap',
      'mcp__probono__propose_swap',
      'mcp__probono__execute_swap',
      'mcp__probono__fund_grant',
      'mcp__probono__grant_status',
      'mcp__probono__donor_standing',
      'mcp__probono__apply_for_name',
      'mcp__probono__application_status',
    ])
  })

  it('passes settings to the tools server by name, never by value', () => {
    const config = mcpConfig({
      AGENT_ACCOUNT_KEY: SECRET,
      AGENT_ACCOUNT_ID: '0.0.7001',
      OTHER: 'x',
    })
    expect(config).not.toContain(SECRET)
    const reference = (name: string) => `\${${name}}`
    expect(JSON.parse(config).mcpServers.probono.env).toEqual({
      AGENT_ACCOUNT_KEY: reference('AGENT_ACCOUNT_KEY'),
      AGENT_ACCOUNT_ID: reference('AGENT_ACCOUNT_ID'),
    })
  })

  it('passes the name source and the Sepolia RPC address through to the tools server', () => {
    const config = mcpConfig({
      PROBONO_NAME_SOURCE: 'ens',
      SEPOLIA_RPC_URL: 'https://eth-sepolia.g.alchemy.com/v2/secret-api-key',
    })
    expect(config).not.toContain('secret-api-key')
    const reference = (name: string) => `\${${name}}`
    expect(JSON.parse(config).mcpServers.probono.env).toEqual({
      PROBONO_NAME_SOURCE: reference('PROBONO_NAME_SOURCE'),
      SEPOLIA_RPC_URL: reference('SEPOLIA_RPC_URL'),
    })
  })

  it('passes the provider’s settings through to the tools server', () => {
    const names = [
      'PROBONO_PROVIDER_POLICY',
      'PROBONO_PROVIDER_NODE_DIR',
      'PROBONO_PROVIDER_DIR',
      'PROBONO_OLLAMA_URL',
      'PROBONO_PROVIDER_GATEWAY_URL',
      'PROBONO_INDEXER_URL',
    ]
    const config = mcpConfig(Object.fromEntries(names.map((name) => [name, '/somewhere'])))
    const reference = (name: string) => `\${${name}}`
    expect(JSON.parse(config).mcpServers.probono.env).toEqual(
      Object.fromEntries(names.map((name) => [name, reference(name)])),
    )
  })

  it('reads the provider’s instruction file and allows its tools', async () => {
    expect((await roleInstructions('provider')).startsWith('You act for a provider')).toBe(true)
    expect(allowedToolNames('provider')).toEqual(
      expect.arrayContaining(['mcp__probono__propose_serving', 'mcp__probono__apply_serving']),
    )
  })

  it('reads the role’s instruction file without its front matter', async () => {
    const text = await roleInstructions('donor')
    expect(text.startsWith('You act for a donor')).toBe(true)
    expect(text).not.toContain('tools:')
  })

  it('removes built-in tools, denies anything not allowed and asks nobody', async () => {
    const config = testConfig()
    const args = await claudeArgs({ role: 'donor', prompt: 'go', env: {}, config })
    expect(args).toEqual(
      expect.arrayContaining(['--strict-mcp-config', '--permission-mode', 'dontAsk']),
    )
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(allowedToolNames('donor').join(','))
  })
})

describe('run-donor', () => {
  it('exits 0 when the run completed and gave, and writes the report next to the decision log', () => {
    const dir = fresh()
    const run = runDonor(dir, { decisions: gave, result: `Gave 0.02 USDC. ${SECRET}` })
    expect(run.status).toBe(0)
    const summary = JSON.parse(run.stdout)
    expect(summary).toMatchObject({ completed: true, gifts: 1, toolCalls: 2, turns: 3 })
    expect(summary.report.startsWith(join(dir, 'data', 'donor-'))).toBe(true)
    const report = readFileSync(summary.report, 'utf8')
    expect(report).toContain('Gave 0.02 USDC.')
    expect(report).not.toContain(SECRET)
    expect(readFileSync(join(dir, 'args.json'), 'utf8')).not.toContain(SECRET)
    expect(existsSync(join(dir, 'data', 'donor-run.lock'))).toBe(false)
  })

  it('exits 4 when the run completed with nothing to fund', () => {
    const run = runDonor(fresh(), { decisions: lookedOnly })
    expect(run.status).toBe(4)
    expect(JSON.parse(run.stdout)).toMatchObject({ completed: true, gifts: 0 })
  })

  it('exits 1 when the tools server did not connect', () => {
    const run = runDonor(fresh(), { connected: false, decisions: lookedOnly })
    expect(run.status).toBe(1)
    expect(JSON.parse(run.stdout)).toMatchObject({ completed: false, serverConnected: false })
  })

  it('exits 1 when no tool call was logged', () => {
    const run = runDonor(fresh(), { decisions: [] })
    expect(run.status).toBe(1)
    expect(JSON.parse(run.stdout)).toMatchObject({ completed: false, toolCalls: 0 })
  })

  it('exits 1 when the agent run itself did not succeed', () => {
    expect(runDonor(fresh(), { decisions: lookedOnly, subtype: 'error_max_turns' }).status).toBe(1)
  })

  it('exits 1 when the report cannot be written', () => {
    const dir = fresh()
    const logs = join(dir, 'logs')
    mkdirSync(logs)
    locked.push(logs)
    const run = runDonor(
      dir,
      { decisions: lookedOnly, lockLogFolder: true },
      { AGENT_DECISION_LOG: join(logs, 'decisions.jsonl') },
    )
    expect(run.status).toBe(1)
    expect(JSON.parse(run.stdout)).toMatchObject({ completed: false, report: null })
  })

  it('records a timeout as a timeout and kills a child that ignores SIGTERM', () => {
    const started = Date.now()
    const dir = fresh()
    const run = runDonor(
      dir,
      { decisions: lookedOnly, sleepMs: 60_000, ignoreTerm: true },
      { AGENT_RUN_TIMEOUT_SECONDS: '1', AGENT_KILL_GRACE_SECONDS: '1' },
    )
    expect(run.status).toBe(5)
    expect(JSON.parse(run.stdout)).toMatchObject({ completed: false, timedOut: true })
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(existsSync(join(dir, 'data', 'donor-run.lock'))).toBe(false)
  }, 20_000)

  it.each([
    ['AGENT_MAX_TURNS', 'many'],
    ['AGENT_MAX_TURNS', '0'],
    ['AGENT_RUN_TIMEOUT_SECONDS', '1.5'],
    ['AGENT_RUN_TIMEOUT_SECONDS', '0'],
    ['AGENT_SESSION_MAX_USDC', 'lots'],
  ])('exits 2 without starting the agent when %s is %s', (name, value) => {
    const dir = fresh()
    const run = runDonor(dir, { decisions: lookedOnly }, { [name]: value })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain(name)
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('fails fast with exit 3, without starting the agent, while the funding lock is held', () => {
    const dir = fresh()
    mkdirSync(join(dir, 'data'))
    writeFileSync(join(dir, 'data', 'donations.json.lock'), '1\n')
    const run = runDonor(dir, { decisions: lookedOnly })
    expect(run.status).toBe(3)
    expect(run.stderr).toContain('funding lock')
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('treats a funding lock it cannot check as held', () => {
    const dir = fresh()
    const hidden = join(dir, 'hidden')
    mkdirSync(hidden)
    chmodSync(hidden, 0o000)
    locked.push(hidden)
    const run = runDonor(
      dir,
      { decisions: lookedOnly },
      {
        PROBONO_DONATIONS_PATH: join(hidden, 'donations.json'),
      },
    )
    expect(run.status).toBe(3)
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('fails fast with exit 3 while a running donor holds the run lock', () => {
    const dir = fresh()
    mkdirSync(join(dir, 'data'))
    writeFileSync(join(dir, 'data', 'donor-run.lock'), `${process.pid}\n`)
    const run = runDonor(dir, { decisions: lookedOnly })
    expect(run.status).toBe(3)
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('takes over a run lock whose process is no longer running', () => {
    const dir = fresh()
    const ended = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    })
    mkdirSync(join(dir, 'data'))
    writeFileSync(join(dir, 'data', 'donor-run.lock'), `${ended.stdout}\n`)
    const run = runDonor(dir, { decisions: lookedOnly })
    expect(run.status).toBe(4)
    expect(existsSync(join(dir, 'data', 'donor-run.lock'))).toBe(false)
  })

  it('removes the run lock and stops the agent on SIGTERM', async () => {
    const dir = fresh()
    const claude = fakeClaude(dir, { decisions: lookedOnly, sleepMs: 60_000 })
    const child = spawn(process.execPath, [script], { env: donorEnv(dir, claude), stdio: 'ignore' })
    const lock = join(dir, 'data', 'donor-run.lock')
    const deadline = Date.now() + 10_000
    while (!existsSync(join(dir, 'args.json')) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 50))
    }
    expect(existsSync(lock)).toBe(true)
    const code = await new Promise<number | null>((done) => {
      child.on('close', (status) => done(status))
      child.kill('SIGTERM')
    })
    expect(code).toBe(143)
    expect(existsSync(lock)).toBe(false)
  }, 20_000)
})

const labScript = resolve(import.meta.dirname, 'run-lab.ts')

function runLab(
  dir: string,
  behaviour: Behaviour,
  args: string[] = [],
  extra: Record<string, string> = {},
) {
  const claude = fakeClaude(dir, behaviour)
  return spawnSync(process.execPath, [labScript, ...args], {
    env: donorEnv(dir, claude, extra),
    encoding: 'utf8',
  })
}

function taskFile(dir: string, text = 'Run the literature summary job.'): string {
  const path = join(dir, 'task.md')
  writeFileSync(path, text)
  return path
}

const finished = [
  { tool: 'job_items', ok: true },
  { tool: 'paid_call', ok: true },
  { tool: 'paid_call', ok: false },
  { tool: 'build_report', ok: true },
  { tool: 'post_result', ok: true },
]

describe('run-lab', () => {
  it('exits 0 when the run completed and posted its result, with the task file as the prompt', () => {
    const dir = fresh()
    const run = runLab(dir, { decisions: finished }, ['--task', taskFile(dir)])
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toMatchObject({
      completed: true,
      paidCalls: 1,
      reportBuilt: true,
      resultPosted: true,
    })
    const args: string[] = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'))
    expect(args[1]?.startsWith('Run the literature summary job.')).toBe(true)
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(allowedToolNames('lab').join(','))
    expect(existsSync(join(dir, 'data', 'lab-run.lock'))).toBe(false)
  })

  it('takes the task file from AGENT_TASK_FILE too', () => {
    const dir = fresh()
    const run = runLab(dir, { decisions: finished }, [], { AGENT_TASK_FILE: taskFile(dir) })
    expect(run.status).toBe(0)
  })

  it('exits 4 when the run completed without posting a result', () => {
    const dir = fresh()
    const run = runLab(dir, { decisions: [{ tool: 'job_items', ok: true }] }, [
      '--task',
      taskFile(dir),
    ])
    expect(run.status).toBe(4)
    expect(JSON.parse(run.stdout)).toMatchObject({ completed: true, resultPosted: false })
  })

  it.each([
    ['not named', () => []],
    ['missing', (dir: string) => ['--task', join(dir, 'none.md')]],
    ['empty', (dir: string) => ['--task', taskFile(dir, '  \n')]],
  ])('exits 2 without starting the agent when the task file is %s', (_name, args) => {
    const dir = fresh()
    expect(runLab(dir, { decisions: finished }, args(dir)).status).toBe(2)
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('fails fast with exit 3 while a running lab holds the run lock', () => {
    const dir = fresh()
    mkdirSync(join(dir, 'data'))
    writeFileSync(join(dir, 'data', 'lab-run.lock'), `${process.pid}\n`)
    const run = runLab(dir, { decisions: finished }, ['--task', taskFile(dir)])
    expect(run.status).toBe(3)
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('records a timeout as exit 5', () => {
    const dir = fresh()
    const run = runLab(
      dir,
      { decisions: finished, sleepMs: 60_000, ignoreTerm: true },
      ['--task', taskFile(dir)],
      { AGENT_RUN_TIMEOUT_SECONDS: '1', AGENT_KILL_GRACE_SECONDS: '1' },
    )
    expect(run.status).toBe(5)
  }, 20_000)
})
