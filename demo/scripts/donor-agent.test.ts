import { readFile } from 'node:fs/promises'
import { loadTreasuryPolicy, policyHash } from '@probono/tools'
import { describe, expect, it } from 'vitest'
import { donorAgentEnv, sessionHbarCeiling, treasuryPolicyFile } from './donor-agent.ts'
import { parseEnvFile } from './stack.ts'
import { entryFromRecords, isoOf, mirrorTxIdOf, sortTimeline, timelineCheck } from './timeline.ts'

const env = parseEnvFile(
  [
    `PROBONO_POLICY_KEY=${'b'.repeat(64)}`,
    'REQUEST_FEED_TOPIC_ID=0.0.11',
    'RECEIPT_LOG_TOPIC_ID=0.0.12',
    'DONOR_ACCOUNT_ID=0.0.22',
    `DONOR_ACCOUNT_KEY=${'d'.repeat(64)}`,
    'DONOR_NAME=donor.donors.probono.eth',
  ].join('\n'),
)

describe('the treasury policy file', () => {
  it('holds the limits the brief sets, and parses', async () => {
    expect(JSON.parse(await readFile(treasuryPolicyFile, 'utf8'))).toEqual({
      maxSwapHbar: '3',
      maxDailyHbar: '10',
      maxSlippageBps: 100,
      maxDeviationBps: 800,
      maxQuoteAgeSeconds: 120,
      minReserveHbar: '3',
      verifiedGrantsOnly: true,
    })
    const policy = await loadTreasuryPolicy(treasuryPolicyFile)
    expect(policy.maxSwap).toBe(300_000_000n)
    expect(policyHash(policy)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('the donor agent’s configuration', () => {
  it('points the donor at the policy, the mandate and ceilings for one swap and one gift', () => {
    const donor = donorAgentEnv(env, {
      budget: 21_000n,
      maxHbar: 80_000_000n,
      maxTurns: 30,
      timeoutSeconds: 900,
      model: 'sonnet',
    })
    expect(donor).toMatchObject({
      AGENT_ROLE: 'donor',
      AGENT_ACCOUNT_ID: '0.0.22',
      AGENT_SESSION_MAX_USDC: '0.021',
      AGENT_SESSION_MAX_HBAR: '0.8',
      AGENT_SESSION_MAX_CALLS: '3',
      AGENT_MAX_TURNS: '30',
      HEDERA_NETWORK: 'testnet',
    })
    expect(donor.PROBONO_TREASURY_POLICY).toBe(treasuryPolicyFile)
    expect(donor.PROBONO_DONOR_MANDATE?.endsWith('mandate.json')).toBe(true)
    expect(donor.PROBONO_DONATIONS_PATH?.endsWith('donor/donations.json')).toBe(true)
  })

  it('sets the HBAR ceiling at one and a half times the swap, in tenths, capped by maxSwapHbar', () => {
    expect(sessionHbarCeiling(49_435_417n, 300_000_000n)).toBe(80_000_000n)
    expect(sessionHbarCeiling(742_402_471n, 300_000_000n)).toBe(300_000_000n)
    expect(sessionHbarCeiling(null, 300_000_000n)).toBe(300_000_000n)
  })
})

describe('the timeline', () => {
  it('writes a topic message’s first transaction as a Mirror Node transaction ID', () => {
    expect(mirrorTxIdOf('0.0.11744728', '1796471077.986443178')).toBe(
      '0.0.11744728-1796471077-986443178',
    )
    expect(mirrorTxIdOf('0.0.7', '1796471077.5')).toBe('0.0.7-1796471077-500000000')
  })

  it('reads a consensus time as ISO and orders entries by it, to the nanosecond', () => {
    expect(isoOf('1796471083.077291636')).toBe('2026-12-05T11:44:43.077Z')
    const entry = (consensusTimestamp: string) => ({
      event: consensusTimestamp,
      consensusTimestamp,
      at: '',
      transactionId: '',
    })
    expect(
      sortTimeline([entry('10.000000002'), entry('9.9'), entry('10.000000001')]).map(
        (item) => item.event,
      ),
    ).toEqual(['9.9', '10.000000001', '10.000000002'])
  })

  it('marks a transaction the Mirror Node does not show as missing, keeps it out of the order, and fails the check', () => {
    const missing = entryFromRecords('gift of 21000 micro-USDC', '0.0.22-1796471090-000000001', [])
    expect(missing).toEqual({
      event: 'gift of 21000 micro-USDC',
      consensusTimestamp: null,
      at: null,
      transactionId: '0.0.22-1796471090-000000001',
      missing: true,
    })
    const shown = entryFromRecords('swap', '0.0.22-1796471080-000000001', [
      {
        transaction_id: '0.0.22-1796471080-000000001',
        consensus_timestamp: '1796471083.077291636',
        result: 'SUCCESS',
        nonce: 0,
        scheduled: false,
        charged_tx_fee: 0,
      },
    ])
    expect(shown).toMatchObject({ consensusTimestamp: '1796471083.077291636', missing: false })
    expect(sortTimeline([missing, shown]).map((entry) => entry.event)).toEqual([
      'swap',
      'gift of 21000 micro-USDC',
    ])
    const check = timelineCheck([shown, missing])
    expect(check.ok).toBe(false)
    expect(check.detail).toContain('0.0.22-1796471090-000000001')
    expect(timelineCheck([shown]).ok).toBe(true)
  })
})
