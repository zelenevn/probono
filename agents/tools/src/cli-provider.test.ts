import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  newWorld,
  type ProviderWorld,
  paidReceipts,
  worldFetch,
} from '../test/support/provider-world.ts'
import { type CliContext, runCli } from './cli.ts'
import { proposeServingFor } from './operations.ts'
import type { ComposeRunner } from './provider-apply.ts'

const OWN_ACCOUNT = '0.0.100'

let dir: string
let out: string[]
let err: string[]
let world: ProviderWorld

const providerPolicy = {
  costPerHourUsdc: '0.001',
  feePerCallUsdc: '0',
  minUnitPriceUsdc: '0.0005',
  maxUnitPriceUsdc: '0.01',
  defaultUnitPriceUsdc: '0.001',
  maxModelGb: 8,
}

function context(): CliContext {
  return {
    env: {
      HEDERA_NETWORK: 'testnet',
      AGENT_ACCOUNT_ID: OWN_ACCOUNT,
      AGENT_ENS_NAME: 'me.providers.probono.eth',
      PROBONO_PROVIDER_POLICY: join(dir, 'policy.json'),
      PROBONO_PROVIDER_DIR: join(dir, 'provider'),
      PROBONO_OLLAMA_URL: 'http://ollama.test',
      PROBONO_INDEXER_URL: 'http://indexer.test',
      PROBONO_NAME_SOURCE: 'file',
      PROBONO_NAME_DIRECTORY: join(dir, 'names.json'),
      REQUEST_FEED_TOPIC_ID: '0.0.5005',
      RECEIPT_LOG_TOPIC_ID: '0.0.5006',
    },
    fetch: worldFetch(world),
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probono-cli-provider-'))
  out = []
  err = []
  world = newWorld({
    installed: ['llama3.2:3b'],
    receipts: paidReceipts('llama3.2:3b', 48, Date.now()),
    gateways: {
      'other.test': {
        models: ['llama3.2:3b'],
        prices: [{ max_output_tokens: 512, amount: '2000' }],
        payTo: '0.0.300',
      },
    },
  })
  await writeFile(join(dir, 'policy.json'), JSON.stringify(providerPolicy))
  await writeFile(
    join(dir, 'names.json'),
    JSON.stringify({
      providers: {
        'me.providers.probono.eth': {
          account: OWN_ACCOUNT,
          status: 'active',
          endpoints: { openai: 'http://me.test/v1' },
        },
        'other.providers.probono.eth': {
          account: '0.0.300',
          status: 'active',
          endpoints: { openai: 'http://other.test/v1' },
        },
        'lab.labs.probono.eth': { account: '0.0.400', status: 'active' },
      },
    }),
  )
})

describe('probono provider-plan', () => {
  it('prints the ranking and the verdict from live readings', async () => {
    expect(await runCli(['provider-plan'], context())).toBe(0)
    expect(err).toEqual([])
    const row = out.find((line) => line.startsWith('llama3.2:3b '))
    expect(row).toMatch(/measured/)
    expect(row).toMatch(/0\.0019/)
    const coder = out.find((line) => line.startsWith('qwen2.5-coder:7b '))
    expect(coder).toMatch(/estimated/)
    expect(out).toContain('verdict     serve llama3.2:3b')
    expect(out.some((line) => /^decision {4}serve-[0-9a-f]{16}$/.test(line))).toBe(true)
    expect(world.asked).not.toContain('me.test/v1/models')
  })

  it('gives the same decision ID for the same readings, and writes no decision', async () => {
    await runCli(['provider-plan'], context())
    const first = out.find((line) => line.startsWith('decision'))
    out = []
    await runCli(['provider-plan'], context())
    expect(out.find((line) => line.startsWith('decision'))).toBe(first)
    expect(await readdir(join(dir, 'provider'))).not.toContain('decisions')
  })

  it('says idle, and why, when nothing would pay', async () => {
    world.receipts = []
    expect(await runCli(['provider-plan'], context())).toBe(0)
    expect(out).toContain('verdict     idle (no_demand)')
  })

  it('prints JSON with --json', async () => {
    expect(await runCli(['provider-plan', '--json'], context())).toBe(0)
    const parsed = JSON.parse(out.join('\n'))
    expect(parsed.decision).toMatchObject({ verdict: 'serve', model: 'llama3.2:3b' })
    expect(parsed.snapshot.models).toEqual(
      expect.arrayContaining([expect.objectContaining({ model: 'llama3.2:3b', paid: 48 })]),
    )
    expect(parsed.capacity.installedCatalog).toEqual(['llama3.2:3b'])
  })

  it('refuses names from a file with the indexer left at its public default', async () => {
    const ctx = context()
    delete ctx.env.PROBONO_INDEXER_URL
    expect(await runCli(['provider-plan'], ctx)).toBe(1)
    expect(err.join('\n')).toMatch(/config_invalid.*PROBONO_INDEXER_URL/)
    expect(world.asked).toEqual([])
  })

  it('refuses without a policy file', async () => {
    const ctx = context()
    delete ctx.env.PROBONO_PROVIDER_POLICY
    expect(await runCli(['provider-plan'], ctx)).toBe(1)
    expect(err.join('\n')).toMatch(/config_invalid.*PROBONO_PROVIDER_POLICY/)
  })
})

function composeInto(nodeDir: string, payTo = OWN_ACCOUNT): ComposeRunner {
  return {
    async up() {
      const prices = JSON.parse(await readFile(join(nodeDir, 'state', 'prices.json'), 'utf8'))
      const [model, tiers] = Object.entries(prices.models)[0] as [string, never]
      world.gateways['gateway.test'] = { models: [model], prices: tiers, payTo }
      return { code: 0, output: '' }
    },
    async stop() {
      return { code: 0, output: '' }
    },
  }
}

describe('probono provider-apply', () => {
  it('applies a saved decision and says what changed and what the owner must do', async () => {
    const nodeDir = join(dir, 'node')
    const ctx = {
      ...context(),
      compose: composeInto(nodeDir),
    }
    ctx.env.PROBONO_PROVIDER_NODE_DIR = nodeDir
    ctx.env.PROBONO_PROVIDER_GATEWAY_URL = 'http://gateway.test'
    const proposed = await proposeServingFor(ctx)
    expect(proposed.decision.verdict).toBe('serve')
    const code = await runCli(['provider-apply', '--decision', proposed.decision.decisionId], ctx)
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(out).toContain(`applied     ${proposed.decision.decisionId}`)
    expect(out).toContain('model       llama3.2:3b (was nothing)')
    expect(out.find((line) => line.startsWith('gateway'))).toMatch(/0\.0019 USDC to 0\.0\.100/)
    expect(out.find((line) => line.startsWith('owner todo'))).toMatch(/models record/)
  })

  it('needs --decision', async () => {
    expect(await runCli(['provider-apply'], context())).toBe(2)
  })

  it('refuses without a node folder', async () => {
    const ctx = context()
    const proposed = await proposeServingFor(ctx)
    expect(await runCli(['provider-apply', '--decision', proposed.decision.decisionId], ctx)).toBe(
      1,
    )
    expect(err.join('\n')).toMatch(/config_invalid.*PROBONO_PROVIDER_NODE_DIR/)
  })
})

describe('probono provider-earnings', () => {
  it('prints what came in before any decision apart from the profit', async () => {
    world.mirror.transactions = {
      transactions: [
        {
          transaction_id: '0.0.7162784-1796420000-000000001',
          consensus_timestamp: `${Math.floor(Date.now() / 1000) - 60}.000000001`,
          result: 'SUCCESS',
          charged_tx_fee: 1_000,
          token_transfers: [{ token_id: config.usdc.tokenId, account: OWN_ACCOUNT, amount: 1_900 }],
        },
        {
          transaction_id: `${OWN_ACCOUNT}-1796420001-000000002`,
          consensus_timestamp: `${Math.floor(Date.now() / 1000) - 30}.000000002`,
          result: 'SUCCESS',
          charged_tx_fee: 50_000,
          token_transfers: [],
        },
      ],
      links: { next: null },
    }
    expect(await runCli(['provider-earnings', '--hours', '6'], context())).toBe(0)
    expect(out.find((line) => line.startsWith('window'))).toMatch(/^window {6}6 h/)
    expect(out.find((line) => line.startsWith('profit'))).toMatch(/none: no decision/i)
    expect(out.find((line) => line.startsWith('before'))).toMatch(
      /0\.0019 USDC in 1 credit and 0\.0005 HBAR in 1 transaction.*not part of the profit/,
    )
  })
})
