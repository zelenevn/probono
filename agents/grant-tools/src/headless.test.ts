import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SECRET } from '../test/fakes.ts'
import { allowedToolNames, claudeArgs, mcpConfig, roleInstructions } from './headless.ts'

const script = resolve(import.meta.dirname, 'run-donor.ts')

function fakeClaude(dir: string, answer: object): string {
  const path = join(dir, 'claude')
  writeFileSync(
    path,
    `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)))
process.stdout.write(${JSON.stringify(JSON.stringify(answer))})
`,
  )
  chmodSync(path, 0o755)
  return path
}

function donorEnv(dir: string, claude: string) {
  return {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    AGENT_DATA_DIR: join(dir, 'data'),
    AGENT_ACCOUNT_ID: '0.0.7001',
    AGENT_ACCOUNT_KEY: SECRET,
    CLAUDE_BIN: claude,
  }
}

describe('the headless run', () => {
  it('allows only the role’s tools', () => {
    expect(allowedToolNames('donor')).toEqual([
      'mcp__probono__list_requests',
      'mcp__probono__verify_request',
      'mcp__probono__fund_grant',
      'mcp__probono__grant_status',
      'mcp__probono__donor_standing',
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

  it('reads the role’s instruction file without its front matter', async () => {
    const text = await roleInstructions('donor')
    expect(text.startsWith('You act for a donor')).toBe(true)
    expect(text).not.toContain('tools:')
  })

  it('removes built-in tools, denies anything not allowed and asks nobody', async () => {
    const config = { secrets: [], decisionLog: '/tmp/x/decisions.jsonl' } as never
    const args = await claudeArgs({ role: 'donor', prompt: 'go', env: {}, config })
    expect(args).toEqual(
      expect.arrayContaining(['--strict-mcp-config', '--permission-mode', 'dontAsk']),
    )
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(allowedToolNames('donor').join(','))
  })
})

describe('run-donor', () => {
  it('runs once, writes the report next to the decision log and exits 0 when the run completed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-donor-'))
    const claude = fakeClaude(dir, {
      subtype: 'success',
      is_error: false,
      result: `Gave 0.02 USDC. ${SECRET}`,
      num_turns: 9,
      total_cost_usd: 0.12,
    })
    const run = spawnSync(process.execPath, [script], {
      env: donorEnv(dir, claude),
      encoding: 'utf8',
    })
    expect(run.status).toBe(0)
    const summary = JSON.parse(run.stdout)
    expect(summary).toMatchObject({ completed: true, turns: 9, costUsd: 0.12 })
    expect(summary.report.startsWith(join(dir, 'data', 'donor-'))).toBe(true)
    const report = readFileSync(summary.report, 'utf8')
    expect(report).toContain('Gave 0.02 USDC.')
    expect(report).not.toContain(SECRET)
    expect(readFileSync(join(dir, 'args.json'), 'utf8')).not.toContain(SECRET)
    expect(existsSync(join(dir, 'data', 'donor-run.lock'))).toBe(false)
  })

  it('exits 1 when the agent run did not complete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-donor-'))
    const claude = fakeClaude(dir, { subtype: 'error_max_turns', is_error: true, result: '' })
    const run = spawnSync(process.execPath, [script], {
      env: donorEnv(dir, claude),
      encoding: 'utf8',
    })
    expect(run.status).toBe(1)
  })

  it('fails fast with exit 3, without starting the agent, while the funding lock is held', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-donor-'))
    const claude = fakeClaude(dir, { subtype: 'success', result: 'x' })
    spawnSync('mkdir', ['-p', join(dir, 'data')])
    writeFileSync(join(dir, 'data', 'donations.json.lock'), '1\n')
    const run = spawnSync(process.execPath, [script], {
      env: donorEnv(dir, claude),
      encoding: 'utf8',
    })
    expect(run.status).toBe(3)
    expect(run.stderr).toContain('funding lock')
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('fails fast with exit 3 while another donor run holds the run lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-donor-'))
    const claude = fakeClaude(dir, { subtype: 'success', result: 'x' })
    spawnSync('mkdir', ['-p', join(dir, 'data')])
    writeFileSync(join(dir, 'data', 'donor-run.lock'), '1\n')
    const run = spawnSync(process.execPath, [script], {
      env: donorEnv(dir, claude),
      encoding: 'utf8',
    })
    expect(run.status).toBe(3)
    expect(existsSync(join(dir, 'args.json'))).toBe(false)
  })

  it('exits 2 on a configuration error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-donor-'))
    const claude = fakeClaude(dir, { subtype: 'success', result: 'x' })
    const env = { ...donorEnv(dir, claude), AGENT_SESSION_MAX_USDC: 'lots' }
    const run = spawnSync(process.execPath, [script], { env, encoding: 'utf8' })
    expect(run.status).toBe(2)
  })
})
