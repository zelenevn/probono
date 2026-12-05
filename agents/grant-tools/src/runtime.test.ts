import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GRANT_ID, successes } from '../test/fakes.ts'
import { ConfigError, loadConfig, presentOrUnreadable } from './config.ts'
import { createRuntime } from './runtime.ts'
import { callTool } from './tools.ts'

const locked: string[] = []

afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o700)
})

function dataDir(): string {
  return mkdtempSync(join(tmpdir(), 'probono-runtime-'))
}

function labRuntime(env: Record<string, string>) {
  return createRuntime({ AGENT_ROLE: 'lab', ...env }, successes())
}

const call = {
  grant_id: GRANT_ID,
  provider: 'node-1.probono.eth',
  model: 'stub-model',
  prompt: 'Summarise.',
  max_usdc: '0.01',
}

describe('the pause file', () => {
  it('defaults to PAUSED in the data folder', () => {
    const dir = dataDir()
    expect(loadConfig({ AGENT_ROLE: 'lab', AGENT_DATA_DIR: dir }).pauseFile).toBe(
      join(dir, 'PAUSED'),
    )
  })

  it('pauses money-moving tools when the default file exists, and only then', async () => {
    const dir = dataDir()
    const runtime = labRuntime({ AGENT_DATA_DIR: dir })
    expect((await callTool('paid_call', call, runtime)).ok).toBe(true)
    writeFileSync(join(dir, 'PAUSED'), '')
    expect(await callTool('paid_call', call, runtime)).toMatchObject({ reason: 'agent_paused' })
  })

  it('follows AGENT_PAUSE_FILE to another place', async () => {
    const dir = dataDir()
    const elsewhere = join(dataDir(), 'stop-now')
    const runtime = labRuntime({ AGENT_DATA_DIR: dir, AGENT_PAUSE_FILE: elsewhere })
    writeFileSync(join(dir, 'PAUSED'), '')
    expect((await callTool('paid_call', call, runtime)).ok).toBe(true)
    writeFileSync(elsewhere, '')
    expect(await callTool('paid_call', call, runtime)).toMatchObject({ reason: 'agent_paused' })
  })

  it('counts as paused when its folder cannot be read', async () => {
    const dir = dataDir()
    const hidden = join(dir, 'hidden')
    mkdirSync(hidden)
    const runtime = labRuntime({ AGENT_DATA_DIR: dir, AGENT_PAUSE_FILE: join(hidden, 'PAUSED') })
    chmodSync(hidden, 0o000)
    locked.push(hidden)
    expect(await callTool('paid_call', call, runtime)).toMatchObject({ reason: 'agent_paused' })
  })
})

describe('presentOrUnreadable', () => {
  it('is false only for a file that is certainly not there', () => {
    const dir = dataDir()
    expect(presentOrUnreadable(join(dir, 'missing'))).toBe(false)
    writeFileSync(join(dir, 'there'), '')
    expect(presentOrUnreadable(join(dir, 'there'))).toBe(true)
    const hidden = join(dir, 'hidden')
    mkdirSync(hidden)
    chmodSync(hidden, 0o000)
    locked.push(hidden)
    expect(presentOrUnreadable(join(hidden, 'anything'))).toBe(true)
  })
})

describe('the decision log file', () => {
  it('gets JSON lines, readable by the owner only', async () => {
    const dir = dataDir()
    const runtime = labRuntime({ AGENT_DATA_DIR: dir })
    await callTool('paid_call', call, runtime)
    const path = join(dir, 'decisions.jsonl')
    const lines = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(lines.map((line) => [line.tool, line.stage])).toEqual([
      ['paid_call', 'before'],
      ['paid_call', 'after'],
    ])
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('refuses money-moving calls when the log cannot be written', async () => {
    const dir = dataDir()
    const logs = join(dir, 'logs')
    mkdirSync(logs)
    chmodSync(logs, 0o500)
    locked.push(logs)
    const runtime = labRuntime({ AGENT_DATA_DIR: dir, AGENT_DECISION_LOG: join(logs, 'd.jsonl') })
    expect(await callTool('paid_call', call, runtime)).toMatchObject({
      reason: 'decision_log_failed',
    })
  })
})

describe('the name source', () => {
  const base = { AGENT_ROLE: 'donor' }

  it('reads names from ENS by default and says so', () => {
    expect(loadConfig(base).names).toBe(
      'ENS on Sepolia through the public default RPC at ethereum-sepolia-rpc.publicnode.com',
    )
  })

  it('names the configured RPC host only, and keeps the whole URL among the secrets', () => {
    const rpc = 'https://eth-sepolia.g.alchemy.com/v2/secret-api-key'
    const config = loadConfig({ ...base, SEPOLIA_RPC_URL: rpc })
    expect(config.names).toBe(
      'ENS on Sepolia through the configured RPC at eth-sepolia.g.alchemy.com',
    )
    expect(config.secrets).toContain(rpc)
  })

  it('names the stand-in file when it is chosen on scratch topics', () => {
    const config = loadConfig({
      ...base,
      PROBONO_NAME_SOURCE: 'file',
      PROBONO_NAME_DIRECTORY: '/tmp/names.json',
      REQUEST_FEED_TOPIC_ID: '0.0.9001',
      RECEIPT_LOG_TOPIC_ID: '0.0.9002',
    })
    expect(config.names).toBe(
      'the stand-in name directory /tmp/names.json (allowed on scratch topics only)',
    )
  })

  it('refuses to start on the stand-in file with the shared topics', () => {
    expect(() =>
      loadConfig({
        ...base,
        PROBONO_NAME_SOURCE: 'file',
        PROBONO_NAME_DIRECTORY: '/tmp/names.json',
      }),
    ).toThrow(ConfigError)
  })
})
