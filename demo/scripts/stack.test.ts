import { describe, expect, it } from 'vitest'
import { donorEnv, labEnv, parseEnvFile, redact, secretsOf } from './stack.ts'
import { linkedTransactions } from './verify.ts'

const key = `302e020100300506032b6570042204${'a'.repeat(64)}`
const env = parseEnvFile(
  [
    `PROBONO_POLICY_KEY=${'b'.repeat(64)}`,
    `POLICY_SIGNER_TOKEN=${'c'.repeat(40)}`,
    'REQUEST_FEED_TOPIC_ID=0.0.11',
    'RECEIPT_LOG_TOPIC_ID=0.0.12',
    'LAB_ACCOUNT_ID=0.0.21',
    `LAB_ACCOUNT_KEY=${key}`,
    'LAB_NAME=lab.labs.probono.eth',
    'DONOR_ACCOUNT_ID=0.0.22',
    'DONOR_ACCOUNT_KEY="0xdddddddddddddddddddddddddddddddd"',
    'DONOR_NAME=donor.donors.probono.eth',
    '# a comment',
  ].join('\n'),
)

describe('the demo environment', () => {
  it('reads KEY=VALUE lines, dropping quotes and comments', () => {
    expect(env.LAB_NAME).toBe('lab.labs.probono.eth')
    expect(env.DONOR_ACCOUNT_KEY).toBe('0xdddddddddddddddddddddddddddddddd')
    expect(Object.keys(env)).toHaveLength(10)
  })

  it('sets the session ceilings in the run configuration and points the lab at the job', () => {
    const lab = labEnv(env, {
      maxCalls: 21,
      maxUsdc: '0.021',
      maxTurns: 80,
      timeoutSeconds: 2700,
      resultBaseUrl: 'http://127.0.0.1:8099/reports',
      model: 'sonnet',
    })
    expect(lab).toMatchObject({
      AGENT_ROLE: 'lab',
      AGENT_SESSION_MAX_CALLS: '21',
      AGENT_SESSION_MAX_USDC: '0.021',
      AGENT_MAX_TURNS: '80',
      PROBONO_NAME_SOURCE: 'file',
    })
    expect(lab.PROBONO_JOB_DIR?.endsWith('demo')).toBe(true)
    expect(donorEnv(env).PROBONO_DONOR_MANDATE?.endsWith('mandate.json')).toBe(true)
  })

  it('redacts every key and token but not the public policy key', () => {
    const secrets = secretsOf(env)
    const text = `${key} ${env.POLICY_SIGNER_TOKEN} dddddddddddddddddddddddddddddddd ${env.PROBONO_POLICY_KEY}`
    expect(redact(text, secrets)).toBe(`[redacted] [redacted] [redacted] ${env.PROBONO_POLICY_KEY}`)
  })
})

describe('linkedTransactions', () => {
  it('lists each HashScan transaction link once, sorted', () => {
    const html =
      '<a href="https://hashscan.io/testnet/transaction/0.0.7-200-000000002">x</a>' +
      '<a href="https://hashscan.io/testnet/transaction/0.0.7-100-000000001">y</a>' +
      '<a href="https://hashscan.io/testnet/transaction/0.0.7-200-000000002">z</a>'
    expect(linkedTransactions(html)).toEqual(['0.0.7-100-000000001', '0.0.7-200-000000002'])
  })
})
