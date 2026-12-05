import { describe, expect, it } from 'vitest'
import { loadSettings, SettingsError } from './settings.ts'

const base = {
  WEB_RUNNER_ALLOWED_ORIGINS: 'https://platform.example, http://localhost:5173',
  POLICY_SIGNER_TOKEN: 't'.repeat(32),
  PROBONO_POLICY_KEY: 'ab'.repeat(32),
}

function refusal(env: Record<string, string>): string {
  try {
    loadSettings(env)
  } catch (error) {
    if (error instanceof SettingsError) return error.message
    throw error
  }
  return 'accepted'
}

describe('loadSettings', () => {
  it('listens on 8088 by default and reads the allowed origins and their domains', () => {
    const settings = loadSettings(base)
    expect(settings.host).toBe('localhost')
    expect(settings.port).toBe(8088)
    expect(settings.allowedOrigins).toEqual(['https://platform.example', 'http://localhost:5173'])
    expect(settings.allowedDomains).toEqual(['platform.example', 'localhost:5173'])
  })

  it('takes the listen address from WEB_RUNNER_URL', () => {
    const settings = loadSettings({ ...base, WEB_RUNNER_URL: 'http://0.0.0.0:9000' })
    expect([settings.host, settings.port]).toEqual(['0.0.0.0', 9000])
  })

  it('refuses another network, a bad origin and a bad listen address', () => {
    expect(refusal({ ...base, HEDERA_NETWORK: 'mainnet' })).toContain('testnet')
    expect(refusal({ ...base, WEB_RUNNER_ALLOWED_ORIGINS: 'platform.example' })).toContain(
      'WEB_RUNNER_ALLOWED_ORIGINS',
    )
    expect(refusal({ ...base, WEB_RUNNER_ALLOWED_ORIGINS: 'https://a.example/path' })).toContain(
      'WEB_RUNNER_ALLOWED_ORIGINS',
    )
    expect(refusal({ ...base, WEB_RUNNER_URL: 'nope' })).toContain('WEB_RUNNER_URL')
  })

  it('needs at least one allowed origin', () => {
    expect(refusal({ ...base, WEB_RUNNER_ALLOWED_ORIGINS: '' })).toContain(
      'WEB_RUNNER_ALLOWED_ORIGINS',
    )
  })

  it('reads names from ENS unless told to use the stand-in on scratch topics', () => {
    expect(loadSettings(base).names).toEqual({ source: 'ens', rpcUrl: null })
    expect(
      refusal({ ...base, PROBONO_NAME_SOURCE: 'file', PROBONO_NAME_DIRECTORY: 'n.json' }),
    ).toContain('scratch topics')
  })

  it('reads the signer, its token, the policy key and the state folder', () => {
    const settings = loadSettings({ ...base, WEB_RUNNER_STATE_DIR: '/var/lib/web-runner' })
    expect(settings.signerUrl).toBe('http://localhost:8081')
    expect(settings.signerToken).toBe('t'.repeat(32))
    expect(settings.policyKeyHex).toBe('ab'.repeat(32))
    expect(settings.stateDir).toBe('/var/lib/web-runner')
    expect(loadSettings(base).stateDir).toMatch(/web-runner\/\.data$/)
    expect(loadSettings({ ...base, POLICY_SIGNER_URL: 'https://signer.example' }).signerUrl).toBe(
      'https://signer.example',
    )
  })

  it('refuses a short signer token, a malformed policy key and a bad signer address', () => {
    expect(refusal({ ...base, POLICY_SIGNER_TOKEN: 'short' })).toContain('POLICY_SIGNER_TOKEN')
    const { POLICY_SIGNER_TOKEN: _token, ...noToken } = base
    expect(refusal(noToken)).toContain('POLICY_SIGNER_TOKEN')
    expect(refusal({ ...base, PROBONO_POLICY_KEY: 'zz' })).toContain('PROBONO_POLICY_KEY')
    expect(refusal({ ...base, POLICY_SIGNER_URL: 'ftp://signer' })).toContain('POLICY_SIGNER_URL')
  })

  it('reads receipts from the shared receipt log unless told otherwise', () => {
    expect(loadSettings(base).receiptTopicId).toBe('0.0.11726414')
    expect(loadSettings({ ...base, RECEIPT_LOG_TOPIC_ID: '0.0.9002' }).receiptTopicId).toBe(
      '0.0.9002',
    )
    expect(refusal({ ...base, RECEIPT_LOG_TOPIC_ID: 'topic' })).toContain('RECEIPT_LOG_TOPIC_ID')
  })
})
