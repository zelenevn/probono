import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrivateKey } from '@hiero-ledger/sdk'
import type { Message, TopicMessage } from '@probono/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import { type CliContext, runCli } from './cli.ts'
import type { TreasuryLedger } from './treasury.ts'

const HBAR = 100_000_000n
const DONOR_ACCOUNT = '0.0.8008'
const donorKey = PrivateKey.generateED25519()

let dir: string
let out: string[]
let err: string[]
let feed: TopicMessage[]

const ledger: TreasuryLedger = {
  quoteUsdcOut: async (tinybar) => (tinybar * 45_000n) / HBAR,
  quoteHbarIn: async (usdc) => (usdc * HBAR) / 45_000n + 1n,
  exchangeRate: async () => ({ centEquivalent: 141_533, hbarEquivalent: 30_000 }),
  account: async () => ({
    tinybar: 20n * HBAR,
    evmAddress: '0x0000000000000000000000000000000000001f48',
  }),
  usdcBalance: async () => 0n,
  swappedSince: async () => 0n,
  lookupSwap: async () => ({ found: false }),
}

function context(): CliContext {
  return {
    env: {
      HEDERA_NETWORK: 'testnet',
      AGENT_ACCOUNT_ID: DONOR_ACCOUNT,
      AGENT_ACCOUNT_KEY: donorKey.toStringDer(),
      AGENT_ENS_NAME: 'donor-a.probono.eth',
      PROBONO_TREASURY_POLICY: join(dir, 'policy.json'),
      PROBONO_DONOR_MANDATE: join(dir, 'mandate.json'),
      PROBONO_DONATIONS_PATH: join(dir, 'donations.json'),
      PROBONO_SWAPS_PATH: join(dir, 'swaps.json'),
      REQUEST_FEED_TOPIC_ID: '0.0.5005',
    },
    ledger,
    readTopic: async () => ({ messages: [...feed], rejected: [], nextSequence: feed.length + 1 }),
    post: async (message: Message) => {
      const sequenceNumber = feed.length + 1
      feed.push({
        sequenceNumber,
        consensusTimestamp: '1796375000.000000001',
        payer: DONOR_ACCOUNT,
        message,
      })
      return { txId: `${DONOR_ACCOUNT}-1796375000-00000000${sequenceNumber}`, sequenceNumber }
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'probono-cli-treasury-'))
  out = []
  err = []
  feed = []
  await writeFile(
    join(dir, 'policy.json'),
    JSON.stringify({
      maxSwapHbar: '25',
      maxDailyHbar: '50',
      maxSlippageBps: 100,
      maxDeviationBps: 500,
      maxQuoteAgeSeconds: 120,
      minReserveHbar: '2',
      verifiedGrantsOnly: true,
    }),
  )
  await writeFile(
    join(dir, 'mandate.json'),
    JSON.stringify({ maxPerGrantUsdc: '1.00', maxSharePercent: 100, totalBudgetUsdc: '2.00' }),
  )
})

describe('the swap commands', () => {
  it('swap-quote prints the balances, the need and a quote', async () => {
    expect(await runCli(['swap-quote'], context())).toBe(0)
    expect(out).toContain('hbar        20 HBAR')
    expect(out).toContain('needed      0 USDC')
    expect(out.some((line) => line.startsWith('quote       1 HBAR -> 0.045 USDC'))).toBe(true)
  })

  it('swap-propose publishes a proposal to wait and exits 0', async () => {
    const args = ['--action', 'wait', '--hbar', '0', '--reason', 'Nothing verified needs USDC.']
    expect(await runCli(['swap-propose', ...args], context())).toBe(0)
    expect(out).toContain('verdict     approved')
    expect(feed.map((entry) => entry.message)).toMatchObject([
      { type: 'treasury.decision', action: 'wait', verdict: 'approved' },
    ])
  })

  it('swap-propose publishes a rejected proposal and exits 1 with decision_rejected', async () => {
    const args = ['--action', 'full', '--hbar', '2', '--reason', 'Swap with no verified need.']
    expect(await runCli(['swap-propose', ...args], context())).toBe(1)
    expect(out.some((line) => line.startsWith('failed rule verified_grants'))).toBe(true)
    expect(err[0]).toMatch(/^error decision_rejected/)
    expect(feed.map((entry) => entry.message)).toMatchObject([
      { type: 'treasury.decision', verdict: 'rejected', failedRule: 'verified_grants' },
    ])
  })

  it('swap-execute refuses an unknown decision with its reason code', async () => {
    const code = await runCli(['swap-execute', '--decision', 'swap-0000000000000000'], context())
    expect(code).toBe(1)
    expect(err[0]).toMatch(/^error decision_unknown/)
  })

  it('rejects an unknown action as a usage error', async () => {
    const args = ['--action', 'trade', '--hbar', '1', '--reason', 'No.']
    expect(await runCli(['swap-propose', ...args], context())).toBe(2)
    expect(feed).toHaveLength(0)
  })
})
